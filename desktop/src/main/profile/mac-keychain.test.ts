import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ProfileActivator } from "./profile-activator";
import { ProfileStore } from "./profile-store";
import { KeyStoreUnavailable, macKeychainBox } from "./secrets";

const remote = { server: { mode: "remote", url: "https://example.test", apiKey: "test-key" }, node: { enabled: false } } as const;

function keychain() {
  return {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async () => Buffer.from("sealed")),
    decryptStringAsync: vi.fn(async () => ({ result: "test-key", shouldReEncrypt: false })),
  };
}

it("opens setup without touching Keychain and refuses a write when unavailable", async () => {
  const ss = keychain();
  const store = new ProfileStore({ root: "", file: null, box: macKeychainBox(ss) });
  expect(store.keyStore()).toBe("keychain");
  expect(store.views()).toEqual([]);
  expect(ss.isAsyncEncryptionAvailable).not.toHaveBeenCalled();
  ss.isAsyncEncryptionAvailable.mockResolvedValue(false);
  await expect(store.create(remote)).rejects.toThrow(KeyStoreUnavailable);
  expect(store.list()).toEqual([]);
  expect(ss.encryptStringAsync).not.toHaveBeenCalled();
});

it("keeps an upgraded profile usable when macOS never answers, then retries without losing its key", async () => {
  const root = mkdtempSync(join(tmpdir(), "axe-keychain-"));
  const file = join(root, "profiles.json");
  vi.useFakeTimers();
  try {
    const previous = new ProfileStore({ root, file, box: macKeychainBox(keychain()) });
    const p = await previous.create(remote);
    previous.setActive(p.id);
    const before = readFileSync(file, "utf8");
    const ss = keychain();
    ss.decryptStringAsync.mockImplementationOnce(() => new Promise(() => {}));
    const store = new ProfileStore({ root, file, box: macKeychainBox(ss) });
    const connect = vi.fn(async () => {});
    const part = { start: async () => "off" as const, stop: async () => {}, stale: async () => false, status: async () => "off" as const };
    const activator = new ProfileActivator({
      store, server: part, node: { ...part, activeRuns: async () => 0 }, client: { connect, disconnect() {} }, pointers() {},
    });
    const opening = activator.switchTo(store.activeId!);
    await vi.advanceTimersByTimeAsync(1);
    expect(ss.decryptStringAsync).toHaveBeenCalledWith(Buffer.from("sealed"));
    expect(store.views()[0]?.name).toBe(p.name);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await opening).toMatchObject({ phase: "failed", error: expect.stringContaining("Keychain timed out") });
    expect(connect).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(await activator.switchTo(p.id)).toMatchObject({ phase: "ready" });
    expect(connect).toHaveBeenCalledWith({ serverUrl: remote.server.url, bearerToken: "test-key" });
  } finally {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});
