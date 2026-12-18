/**
 * Key encryption for `profiles.json`: Electron `safeStorage` (the macOS
 * Keychain, libsecret or kwallet on Linux, DPAPI on Windows) behind a small
 * interface, so the store's tests run with a fake. Ciphertext is base64.
 * Plaintext keys exist only in Main, only while used: the `ClientBridge`'s
 * `Authorization` header and the node's 0600 token file.
 */
import type { KeyStore } from "../../shared/profiles";

export interface SecretBox {
  /** Where keys go, or `unavailable` (then keys are refused, never stored plain). */
  kind(): KeyStore;
  available?(): Promise<boolean>;
  encrypt(plain: string): string | Promise<string>;
  decrypt(cipher: string): string | Promise<string>;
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

type AsyncStorage = Pick<Electron.SafeStorage, "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync">;

// A hidden macOS consent dialog can outlive a profile switch. Bound the wait
// here, before any caller can commit a change or connect with a missing key.
async function keychain<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Keychain timed out. Check for a macOS access prompt and retry.")), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function macKeychainBox(ss: AsyncStorage): SecretBox {
  return {
    // Profile enumeration must never initialize Keychain, even on first run.
    kind: () => "keychain",
    available: () => keychain(ss.isAsyncEncryptionAvailable()),
    async encrypt(plain) {
      if (!(await keychain(ss.isAsyncEncryptionAvailable()))) throw new KeyStoreUnavailable();
      return (await keychain(ss.encryptStringAsync(plain))).toString("base64");
    },
    async decrypt(cipher) {
      return (await keychain(ss.decryptStringAsync(Buffer.from(cipher, "base64")))).result;
    },
  };
}

export function safeStorageBox(ss: SafeStorageLike, platform: Exclude<NodeJS.Platform, "darwin">): SecretBox {
  return {
    kind() {
      if (!ss.isEncryptionAvailable()) return "unavailable";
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
