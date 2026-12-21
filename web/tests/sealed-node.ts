// A stand-in node for sealing tests (task 4269): signs a form spec as the
// node does (the link the server hands the portal) and opens a sealed reply
// with its private key, so a test proves what the page or Desktop sealed is
// readable by the node and by nothing else. Test-only; the sealing under
// test is `@axe/sealed-form`'s.
import { b64urlDecode, b64urlEncode, PREFIX, type Field } from "@axe/sealed-form";

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const cat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

export type TestNode = {
  fingerprint: string;
  expires: string;
  link(form: string, fields: Field[], page?: string): Promise<string>;
  open(sealed: string, form: string): Promise<Record<string, unknown>>;
};

export async function testNode(dispatcher = "node:test", ttlMs = 600_000): Promise<TestNode> {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await subtle.exportKey("jwk", pair.privateKey);
  const ecdh = await subtle.importKey("jwk", { ...jwk, key_ops: ["deriveBits"] }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const d = new Uint8Array(await subtle.digest("SHA-256", raw)).slice(0, 16);
  const groups = Array.from({ length: 8 }, (_, i) => ((d[2 * i] << 8) | d[2 * i + 1]).toString(16).padStart(4, "0"));
  const expires = new Date(Date.now() + ttlMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  return {
    fingerprint: `SHA256:${groups.join(" ")}`,
    expires,
    async link(form, fields, page = "https://forms.example.com/form/") {
      const spec = { v: 1, form, pubkey: b64urlEncode(raw), dispatcher, expires, purpose: "Log in a runtime", from: "portal", fields };
      const bytes = enc.encode(JSON.stringify(spec));
      const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, bytes));
      return `${page}#f=${b64urlEncode(bytes)}.${b64urlEncode(sig)}`;
    },
    async open(sealed, form) {
      const head = `${PREFIX}${form}.`;
      if (!sealed.startsWith(head)) throw new Error("not a reply to this form");
      const data = b64urlDecode(sealed.slice(head.length));
      const eph = data.subarray(0, 65);
      const pub = await subtle.importKey("raw", eph, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, ecdh, 256);
      const ikm = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const key = await subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: cat(eph, raw), info: enc.encode("sealed-form v1") },
        ikm,
        { name: "AES-GCM", length: 256 },
        false,
        ["decrypt"],
      );
      const aad = enc.encode(`${form}|${dispatcher}|${expires}`);
      const plain = await subtle.decrypt({ name: "AES-GCM", iv: data.subarray(65, 77), additionalData: aad }, key, data.subarray(77));
      return JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
    },
  };
}
