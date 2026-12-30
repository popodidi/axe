import { b64urlDecode, b64urlEncode, type Field, type Spec } from "@axe/sealed-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { complete, createSealing, typedProblem, type SealingPlatform } from "./sealing";

const FORM = "a".repeat(32);
const SECRET = "sk-ant-" + "k".repeat(40);
const fields: Field[] = [
  { name: "secret", label: "API key", type: "secret", required: true, check: { prefix: "sk-ant-", min: 40, chars: "nospace" } },
  { name: "cert", type: "file", max: 64 },
];
const enc = new TextEncoder();
const web = globalThis.crypto;

/** A node: signs a form's spec, and opens a reply sealed to its key. */
async function nodeOf() {
  const pair = await web.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await web.subtle.exportKey("raw", pair.publicKey));
  const jwk = await web.subtle.exportKey("jwk", pair.privateKey);
  const dh = await web.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return {
    async link(left = 60_000) {
      const spec = { v: 1, form: FORM, dispatcher: "node:mac", pubkey: b64urlEncode(raw), expires: new Date(Date.now() + left).toISOString(), fields };
      const bytes = enc.encode(JSON.stringify(spec));
      const sig = new Uint8Array(await web.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, bytes));
      return `https://axe.example.com/form/#f=${b64urlEncode(bytes)}.${b64urlEncode(sig)}`;
    },
    async open(sealed: string, spec: Spec) {
      const all = b64urlDecode(sealed.slice(`sealed.v1.${FORM}.`.length));
      const eph = all.slice(0, 65);
      const pub = await web.subtle.importKey("raw", eph, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const ikm = await web.subtle.importKey("raw", await web.subtle.deriveBits({ name: "ECDH", public: pub }, dh, 256), "HKDF", false, ["deriveKey"]);
      const key = await web.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array([...eph, ...raw]), info: enc.encode("sealed-form v1") },
        ikm,
        { name: "AES-GCM", length: 256 },
        false,
        ["decrypt"],
      );
      const additionalData = enc.encode(`${spec.form}|${spec.dispatcher}|${spec.expires}`);
      const plain = await web.subtle.decrypt({ name: "AES-GCM", iv: all.slice(65, 77), additionalData }, key, all.slice(77));
      return JSON.parse(new TextDecoder().decode(plain)) as unknown;
    },
  };
}

function platform(over: Partial<SealingPlatform> = {}) {
  const kept = new Map<string, string>();
  const p: SealingPlatform = {
    crypto: web,
    parseUrl: (u) => new URL(u),
    store: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) },
    ...over,
  };
  return { kept, ...createSealing(p) };
}

afterEach(() => void vi.unstubAllGlobals());

describe("sealing", () => {
  it("needs the platform's crypto: it never falls back to the global one", () => {
    expect(() => platform({ crypto: undefined as unknown as SealingPlatform["crypto"] })).toThrow("sealing needs the platform's crypto");
  });

  it("runs on the crypto it is given, in an engine with none of its own", async () => {
    const node = await nodeOf();
    const link = await node.link();
    vi.stubGlobal("crypto", undefined);
    const s = platform();
    const form = await s.openLoginForm(link, FORM);
    const file = { name: "id.p12", size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    const sealed = await s.sealForm(form, { secret: SECRET, cert: file });
    expect(sealed.startsWith(`sealed.v1.${FORM}.`)).toBe(true);
    expect(await node.open(sealed, form.spec)).toEqual({ secret: SECRET, cert: { name: "id.p12", data: "AQID" } });
  });

  it("never says a value in a refusal, and keeps none", async () => {
    const node = await nodeOf();
    const s = platform();
    const form = await s.openFormLink(await node.link(), FORM);
    const bad = `${SECRET} x`;
    expect(typedProblem(fields[0], bad)).toBe("API key contains 1 space: likely a wrapped line");
    expect(complete(fields, { secret: bad })).toBe(false);
    const e = await s.sealForm(form, { secret: bad }).catch((x: Error) => x);
    expect(String(e)).toBe("Error: API key contains 1 space: likely a wrapped line");
    await expect(s.sealForm(form, { secret: SECRET }, form.expires + 1)).rejects.toThrow(/expired/);
    await s.sealForm(form, { secret: SECRET });
    expect(s.kept.size).toBe(0);
  });

  it("words a refused link for a form and for a sign-in", async () => {
    const s = platform();
    const link = await (await nodeOf()).link();
    await expect(s.openFormLink("not a url", FORM)).rejects.toThrow("the form link is malformed");
    await expect(s.openLoginForm("https://axe.example.com/form/", FORM)).rejects.toThrow("the sign-in form link carries no form");
    await expect(s.openFormLink(link, "b".repeat(32))).rejects.toThrow("the signed form is not the one the server posted");
    await expect(s.openLoginForm(link, "b".repeat(32))).rejects.toThrow("the signed form is not the one the server started");
  });

  it("trusts a node key on first use and reports a changed one", () => {
    const s = platform();
    expect(s.keyTrust("node:mac", "SHA256:aaaa")).toBe("new");
    expect(s.keyTrust("node:mac", "SHA256:aaaa")).toBe("same");
    expect(s.keyTrust("node:mac", "SHA256:bbbb")).toBe("SHA256:aaaa");
    expect(s.keyTrust("node:pc", "SHA256:bbbb")).toBe("new");
    s.trustKey("node:mac", "SHA256:bbbb");
    expect(s.keyTrust("node:mac", "SHA256:bbbb")).toBe("same");
    expect([...s.kept.keys()]).toEqual(["sealed-form:key:node:mac", "sealed-form:key:node:pc"]);
  });
});
