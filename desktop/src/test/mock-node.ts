/**
 * A node's side of a sealed form, for tests and the browser lab: one P-256
 * key that signs form specs (ECDSA, r||s over the exact spec bytes) and opens
 * sealed replies (ECDH + HKDF-SHA256 + AES-256-GCM), as `axe-core`'s
 * `sealed.rs` does. A test can forge a signature or issue an expired spec
 * to see Desktop refuse it, and reads back what a sealed reply carried.
 */
import { b64urlDecode, b64urlEncode, PREFIX, type Field, type Spec } from "@axe/sealed-form";

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

export class MockNode {
  private constructor(
    private readonly signKey: CryptoKey,
    private readonly ecdhKey: CryptoKey,
    readonly rawKey: Uint8Array<ArrayBuffer>,
    readonly dispatcher: string,
  ) {}

  static async create(dispatcher = "node:mac"): Promise<MockNode> {
    const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await subtle.exportKey("jwk", pair.privateKey);
    const ecdh = await subtle.importKey("jwk", { ...jwk, key_ops: ["deriveBits"] }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    return new MockNode(pair.privateKey, ecdh, raw, dispatcher);
  }

  /** A form link (`<page>#f=<spec>.<sig>`) for `fields`; `forge` breaks the signature. */
  async link(form: string, fields: Field[], o: { expiresAt: number; purpose?: string; forge?: boolean; target?: Record<string, unknown> }): Promise<string> {
    const spec: Spec = {
      v: 1,
      form,
      pubkey: b64urlEncode(this.rawKey),
      dispatcher: this.dispatcher,
      expires: new Date(o.expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
      purpose: o.purpose ?? "Log in a runtime",
      from: "portal",
      ...(o.target ? { target: o.target } : {}),
      fields,
    };
    const bytes = enc.encode(JSON.stringify(spec));
    const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.signKey, bytes));
    if (o.forge) sig[5] ^= 0xff;
    return `https://forms.example.com/form/#f=${b64urlEncode(bytes)}.${b64urlEncode(sig)}`;
  }

  /** Opens a sealed reply to `spec`'s form; throws if it is not one. */
  async open(sealed: string, spec: { form: string; expires: string }): Promise<Record<string, unknown>> {
    const head = `${PREFIX}${spec.form}.`;
    if (!sealed.startsWith(head)) throw new Error("not a reply to this form");
    const data = b64urlDecode(sealed.slice(head.length));
    const eph = data.subarray(0, 65);
    const iv = data.subarray(65, 77);
    const ct = data.subarray(77);
    const pub = await subtle.importKey("raw", eph, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, this.ecdhKey, 256);
    const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    const key = await subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: concat(eph, this.rawKey), info: enc.encode("sealed-form v1") },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const aad = enc.encode(`${spec.form}|${this.dispatcher}|${spec.expires}`);
    const plain = await subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ct);
    return JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
  }
}
