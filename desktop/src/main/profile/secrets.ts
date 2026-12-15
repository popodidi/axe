/**
 * Key encryption for `profiles.json`: Electron `safeStorage` (the macOS
 * Keychain, libsecret or kwallet on Linux, DPAPI on Windows) behind a small
 * interface, so the store's tests run with a fake. Ciphertext is base64.
 * Plaintext keys exist only in Main, only while used: the `ClientBridge`'s
 * `Authorization` header and (PR 4) the node's 0600 token file.
 */
import type { KeyStore } from "../../shared/profiles";

export interface SecretBox {
  /** Where keys go, or `unavailable` (then keys are refused, never stored plain). */
  kind(): KeyStore;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

/** The part of Electron's `safeStorage` used here. */
export type SafeStorageLike = {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(cipher: Buffer): string;
  getSelectedStorageBackend?(): string;
};

export class KeyStoreUnavailable extends Error {
  constructor() {
    super("Secure key storage is unavailable on this system, so the key was not saved");
  }
}

export function safeStorageBox(ss: SafeStorageLike, platform: NodeJS.Platform = process.platform): SecretBox {
  return {
    kind() {
      if (!ss.isEncryptionAvailable()) return "unavailable";
      if (platform === "darwin") return "keychain";
      if (platform === "linux") {
        const b = ss.getSelectedStorageBackend?.() ?? "unknown";
        return b === "basic_text" || b === "unknown" ? "basic" : "keyring";
      }
      return "keyring";
    },
    encrypt(plain) {
      if (!ss.isEncryptionAvailable()) throw new KeyStoreUnavailable();
      return ss.encryptString(plain).toString("base64");
    },
    decrypt(cipher) {
      return ss.decryptString(Buffer.from(cipher, "base64"));
    },
  };
}

/** Keys kept in memory only: the `AXE_SERVER` development profile, which
 * is never written to disk. */
export function memoryBox(): SecretBox {
  return { kind: () => "keyring", encrypt: (p) => Buffer.from(p).toString("base64"), decrypt: (c) => Buffer.from(c, "base64").toString() };
}
