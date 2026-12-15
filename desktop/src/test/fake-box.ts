import { KeyStoreUnavailable, type SecretBox } from "../main/profile/secrets";

/** A reversible fake cipher that never contains the plaintext. */
export function fakeBox(opts: { fail?: () => boolean } = {}): SecretBox {
  return {
    kind: () => "keychain",
    encrypt: (p) => {
      if (opts.fail?.()) throw new KeyStoreUnavailable();
      return Buffer.from([...Buffer.from(p)].map((b) => b ^ 0x5a)).toString("base64");
    },
    decrypt: (c) => Buffer.from([...Buffer.from(c, "base64")].map((b) => b ^ 0x5a)).toString(),
  };
}
