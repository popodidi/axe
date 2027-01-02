import { webcrypto } from "node:crypto";
import { b64urlDecode, b64urlEncode, type Field, type Spec } from "@axe/sealed-form";
import { FormBook, sealing } from "./forms";
import type { Session } from "./session";
import { sealCrypto } from "./seal-crypto";
const FORM = "a".repeat(32);
const SECRET = "sk-ant-" + "k".repeat(40);
const fields: Field[] = [
  { name: "secret", label: "API key", type: "secret", required: true, check: { prefix: "sk-ant-", min: 40, chars: "nospace" } },
  { name: "cert", type: "file", max: 64 },
];
const enc = new TextEncoder();
const web = webcrypto as unknown as Crypto;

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

test("Node signs, the phone verifies and seals, Node authenticates every byte", async () => {
  const node = await nodeOf();
  const api = sealing("https://one.example");
  const link = await node.link();
  const form = await api.openFormLink(link, FORM);
  const file = { name: "圖.bin", size: 3, arrayBuffer: async () => new Uint8Array([0, 255, 7]).buffer };
  const sealed = await api.sealForm(form, { secret: SECRET, cert: file });
  expect(await node.open(sealed, form.spec)).toEqual({ secret: SECRET, cert: { name: file.name, data: "AP8H" } });
  const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
  const [head, sig] = link.split("#f=")[1].split(".");
  await expect(api.openFormLink(link.replace(sig, flip(sig)), FORM)).rejects.toThrow();
  for (const patch of [{ dispatcher: "other" }, { pubkey: b64urlEncode(new Uint8Array(65)) }]) {
    const changed = b64urlEncode(enc.encode(JSON.stringify({ ...form.spec, ...patch })));
    await expect(api.openFormLink(link.replace(head, changed), FORM)).rejects.toThrow();
  }
  const bytes = b64urlDecode(sealed.split(".").at(-1)!);
  bytes[77] ^= 1;
  await expect(node.open("sealed.v1." + FORM + "." + b64urlEncode(bytes), form.spec)).rejects.toThrow();
  expect(api.keyTrust("node", "old")).toBe("new");
  expect(api.keyTrust("node", "changed")).toBe("old");
  expect(sealing("https://two.example").keyTrust("node", "changed")).toBe("new");
});

test("SHA-256 known answer, missing OS randomness and unsupported parameters", async () => {
  const c = sealCrypto(() => {
    throw new Error("no entropy");
  });
  expect(Buffer.from(await c.subtle.digest("SHA-256", enc.encode("abc"))).toString("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  await expect(c.subtle.digest("SHA-1", enc.encode("abc"))).rejects.toThrow();
  await expect(c.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])).rejects.toThrow("no entropy");
  await expect(c.subtle.generateKey({ name: "ECDH", namedCurve: "P-384" }, false, ["deriveBits"])).rejects.toThrow("Unsupported");
  const point = new Uint8Array(65);
  point[0] = 4;
  await expect(c.subtle.importKey("raw", point, { name: "ECDH", namedCurve: "P-256" }, false, [])).rejects.toThrow();
});

test("a closed sheet keeps values only in the session, sends once, and reconciles an unknown result", async () => {
  const link = await (await nodeOf()).link();
  const url = "https://three.example";
  const opened = await sealing(url).openFormLink(link, FORM);
  const action = jest
    .fn()
    .mockResolvedValueOnce({ ok: false, status: 403, error: SECRET })
    .mockRejectedValueOnce(new Error(SECRET))
    .mockResolvedValue({ ok: true, value: { state: "delivered" } });
  const readForm = jest
    .fn()
    .mockResolvedValueOnce({ ok: true, value: { state: "open" } })
    .mockResolvedValueOnce({ ok: true, value: { state: "open" } })
    .mockRejectedValueOnce(new Error(SECRET))
    .mockResolvedValue({ ok: true, value: { state: "open" } });
  const conn = { status: "offline" };
  const unsubscribe = jest.fn();
  const session = { getState: () => ({ server: { url }, conn }), hub: { action, subscribe: () => ({ snapshot: {}, unsubscribe }) }, readForm } as unknown as Session;
  const forms = new FormBook();
  const answer = forms.open(session, link, opened)!;
  expect(answer.ready).toBe(false);
  answer.set("secret", SECRET);
  expect(forms.open(session, link, opened)).toBe(answer);
  await answer.send();
  expect(action).not.toHaveBeenCalled();
  conn.status = "connected";
  await Promise.all([answer.send(), answer.send()]);
  expect(action).toHaveBeenCalledTimes(1);
  expect(action.mock.calls[0][0]).toEqual({ type: "submitForm", formId: FORM, sealed: expect.stringMatching(/^sealed\.v1\./) });
  expect(JSON.stringify(action.mock.calls)).not.toContain(SECRET);
  expect(answer.error).not.toContain(SECRET);
  await answer.send();
  expect(answer.uncertain).toBe(true);
  expect(answer.error).not.toContain(SECRET);
  await answer.send();
  expect(readForm).toHaveBeenCalledTimes(4);
  expect(action).toHaveBeenCalledTimes(2);
  expect(answer.values.secret).toBe(SECRET);
  await answer.send();
  expect(answer.state).toBe("delivered");
  expect(answer.values).toEqual({});
  expect(unsubscribe).toHaveBeenCalled();
  const changed = forms.open(session, link, { ...opened, fingerprint: "another" })!;
  changed.set("secret", SECRET);
  expect(changed.ready).toBe(false);
  changed.accept();
  expect(changed.ready).toBe(true);
  forms.clear();
  expect(changed.values).toEqual({});
  expect(forms.current).toBeUndefined();
});

test("zero entropy is refused for long requests, including key generation", async () => {
  const crypto = sealCrypto((out) => out.fill(0));
  expect(() => crypto.getRandomValues(new Uint8Array(16))).toThrow();
  expect(() => crypto.getRandomValues(new Uint8Array(12))).not.toThrow();
  await expect(crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])).rejects.toThrow();
});

test("opening never pins a key, a failed write blocks sending and a competing pin needs approval", async () => {
  const url = "https://first.example";
  const api = sealing(url);
  const link = await (await nodeOf()).link();
  const opened = await api.openFormLink(link, FORM);
  const action = jest.fn().mockResolvedValue({ ok: true, value: { state: "delivered" } });
  const session = {
    getState: () => ({ server: { url }, conn: { status: "connected" } }),
    readForm: async () => ({ ok: true, value: { state: "open" } }),
    hub: { action, subscribe: () => ({ snapshot: {}, unsubscribe() {} }) },
  } as unknown as Session;
  const forms = new FormBook();
  const write = jest.spyOn(require("expo-secure-store").kept, "set");
  try {
    const answer = forms.open(session, link, opened)!;
    expect(write).not.toHaveBeenCalled();
    expect(answer.first).toBe(true);
    answer.set("secret", SECRET);
    write.mockImplementationOnce(() => {
      throw Error("locked");
    });
    await answer.send();
    expect(answer.error).toMatch(/saved node key/);
    expect(action).not.toHaveBeenCalled();
    api.trustKey(opened.spec.dispatcher, "other");
    await answer.send();
    expect(answer.changed).toBe("other");
    expect(action).not.toHaveBeenCalled();
    api.trustKey(opened.spec.dispatcher, "third");
    answer.accept();
    expect(answer.changed).toBe("third");
    answer.accept();
    await answer.send();
    expect(action).toHaveBeenCalledTimes(1);
  } finally {
    write.mockRestore();
    forms.clear();
  }
});

test("a cached open snapshot cannot authorize a reply after reconnect", async () => {
  const url = "https://cached.example";
  const link = await (await nodeOf()).link();
  const opened = await sealing(url).openFormLink(link, FORM);
  const action = jest.fn();
  const readForm = jest.fn();
  const session = {
    getState: () => ({ server: { url }, conn: { status: "connected" } }),
    hub: { action, subscribe: () => ({ snapshot: { form: { state: "open" } }, unsubscribe() {} }) },
    readForm,
  } as unknown as Session;
  for (const state of ["expired", "submitted", "delivered", null]) {
    const forms = new FormBook();
    try {
      const answer = forms.open(session, link, opened)!;
      answer.set("secret", SECRET);
      readForm.mockResolvedValueOnce({ ok: false, status: 0 });
      await answer.send();
      expect(answer.error).toMatch(/check the form/);
      readForm.mockResolvedValueOnce({ ok: true, value: state && { state } });
      await answer.send();
      expect(answer.state).toBe(state ?? "expired");
      expect(answer.values).toEqual({});
      expect(action).not.toHaveBeenCalled();
    } finally {
      forms.clear();
    }
  }
});
