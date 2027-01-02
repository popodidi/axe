/** Only the WebCrypto calls in sealed.js. Never expose this as global crypto. */
import type { SealCrypto } from "@axe-os/client-core/sealing";
import { gcm } from "@noble/ciphers/aes.js";
import { p256 } from "@noble/curves/nist.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

type Params = Record<string, unknown>;
type Key = { kind: string; bytes: Uint8Array };
function requireParam(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported sealed form parameter");
}
function exact(a: Params, expected: Params) {
  requireParam(Object.keys(a).length === Object.keys(expected).length && Object.keys(expected).every((k) => a[k] === expected[k]));
}
function key(k: Key, kind: string) {
  requireParam(k.kind === kind);
  return k.bytes;
}
const curve = { name: "ECDH", namedCurve: "P-256" };

export function sealCrypto(random: (out: Uint8Array) => Uint8Array): SealCrypto {
  function getRandomValues(out: Uint8Array) {
    requireParam(out instanceof Uint8Array && out.length <= 65536 && random(out) === out);
    requireParam(out.length < 16 || out.some((byte) => byte !== 0));
    return out;
  }
  const subtle = {
    async digest(hash: string, data: Uint8Array) {
      requireParam(hash === "SHA-256");
      return sha256(data).buffer;
    },
    async importKey(format: string, data: ArrayBuffer | Uint8Array, a: Params | string, extract: boolean, uses: string[]) {
      requireParam(format === "raw" && extract === false);
      const bytes = new Uint8Array(data);
      if (a === "HKDF") {
        requireParam(bytes.length === 32 && uses.length === 1 && uses[0] === "deriveKey");
        return { kind: a, bytes };
      }
      requireParam(typeof a === "object");
      const verify = a.name === "ECDSA";
      exact(a, verify ? { ...curve, name: "ECDSA" } : curve);
      requireParam(verify ? uses.length === 1 && uses[0] === "verify" : uses.length === 0);
      requireParam(bytes.length === 65 && bytes[0] === 4 && p256.utils.isValidPublicKey(bytes));
      return { kind: a.name, bytes };
    },
    async verify(a: Params, k: Key, sig: Uint8Array, data: Uint8Array) {
      exact(a, { name: "ECDSA", hash: "SHA-256" });
      return sig.length === 64 && p256.verify(sig, data, key(k, "ECDSA"), { format: "compact", lowS: false, prehash: true });
    },
    async generateKey(a: Params, extract: boolean, uses: string[]) {
      exact(a, curve);
      requireParam(extract === false && uses.length === 1 && uses[0] === "deriveBits");
      const seed = getRandomValues(new Uint8Array(p256.lengths.seed!));
      const bytes = p256.utils.randomSecretKey(seed);
      seed.fill(0);
      return { privateKey: { kind: "private", bytes }, publicKey: { kind: "ECDH", bytes: p256.getPublicKey(bytes, false) } };
    },
    async exportKey(format: string, k: Key) {
      requireParam(format === "raw");
      return key(k, "ECDH").slice().buffer;
    },
    async deriveBits(a: Params, k: Key, length: number) {
      exact(a, { name: "ECDH", public: a.public });
      requireParam(length === 256);
      return p256.getSharedSecret(key(k, "private"), key(a.public as Key, "ECDH"), false).slice(1, 33).buffer;
    },
    async deriveKey(a: Params, k: Key, target: Params, extract: boolean, uses: string[]) {
      exact(a, { name: "HKDF", hash: "SHA-256", salt: a.salt, info: a.info });
      exact(target, { name: "AES-GCM", length: 256 });
      requireParam(extract === false && uses.length === 1 && uses[0] === "encrypt" && a.salt instanceof Uint8Array && a.info instanceof Uint8Array);
      return { kind: "AES-GCM", bytes: hkdf(sha256, key(k, "HKDF"), a.salt, a.info, 32) };
    },
    async encrypt(a: Params, k: Key, data: Uint8Array) {
      exact(a, { name: "AES-GCM", iv: a.iv, additionalData: a.additionalData });
      requireParam(a.iv instanceof Uint8Array && a.iv.length === 12 && a.additionalData instanceof Uint8Array);
      return gcm(key(k, "AES-GCM"), a.iv, a.additionalData).encrypt(data).buffer;
    },
  };
  return { subtle, getRandomValues } as unknown as SealCrypto;
}
