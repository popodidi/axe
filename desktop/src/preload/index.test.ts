/** The preload exposes `window.axe` and nothing else: no ipcRenderer, no
 * Node, no way to name an arbitrary channel. */
import { describe, expect, it, vi } from "vitest";
import { PRELOAD_API_KEYS } from "../test/preload-api-keys";

const exposed: Record<string, unknown> = {};
const invoke = vi.fn(async () => ({ ok: true, value: null }));
const send = vi.fn();
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (k: string, v: unknown) => void (exposed[k] = v) },
  ipcRenderer: { invoke, send, on: vi.fn(), removeListener: vi.fn() },
}));

describe("preload", () => {
  it("exposes only the typed API", async () => {
    await import("./index");
    expect(Object.keys(exposed)).toEqual(["axe"]);
    const api = exposed.axe as Record<string, (...a: unknown[]) => unknown>;
    expect(Object.keys(api).sort()).toEqual([...PRELOAD_API_KEYS].sort());
    for (const [k, v] of Object.entries(api)) expect(typeof v).toBe(k === "privacy" ? "object" : "function");
    await api.sendMessage({ chatId: 1, text: "x", attachments: [], idempotencyKey: "k" });
    expect(invoke).toHaveBeenCalledWith("axe:send-message", { chatId: 1, text: "x", attachments: [], idempotencyKey: "k" });
    expect(api.blobUrl("a".repeat(64))).toBe(`axe-blob://blob/${"a".repeat(64)}`);
  });
});
