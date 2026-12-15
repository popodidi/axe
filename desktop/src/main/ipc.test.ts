/**
 * The IPC seam with the real handlers (registerIpc), the real validators
 * and the real allow-list: only the app's own top frame may call, every
 * payload is checked before the bridge sees it, and only allowed URLs reach
 * `shell.openExternal`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CH } from "../shared/ipc";
import type { ClientBridge } from "./client/client-bridge";
import { DraftStore } from "./drafts";
import { registerIpc } from "./ipc";

const rendererFile = "/app/out/renderer/index.html";
const APP = { url: `file://${rendererFile}` };

function setup(serverUrl = "http://127.0.0.1:8790") {
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  const listeners = new Map<string, (e: never, ...a: unknown[]) => void>();
  const ok = { ok: true, value: "called" };
  const bridge = {
    serverUrl,
    state: { principal: "owner", maxBlobBytes: 100 },
    listChats: vi.fn(async () => ok),
    sendMessage: vi.fn(async () => ok),
    editMessage: vi.fn(async () => ok),
    pressButton: vi.fn(async () => ok),
    uploadBlob: vi.fn(async () => ok),
    listMessages: vi.fn(async () => ok),
  } as unknown as ClientBridge;
  const opened: string[] = [];
  const drafts = new DraftStore(join(mkdtempSync(join(tmpdir(), "axe-ipc-")), "drafts.json"));
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: (c, fn) => void listeners.set(c, fn) },
    { bridge, drafts, profileId: "p1", app: { rendererFile }, openExternal: async (u) => void opened.push(u) },
  );
  const call = (ch: string, frame: unknown, ...args: unknown[]) => handlers.get(ch)!({ senderFrame: frame } as never, ...args);
  return { call, listeners, bridge, opened, drafts };
}

describe("IPC boundary", () => {
  it("answers only the app's own top-level renderer frame", async () => {
    const { call, bridge } = setup();
    expect(await call(CH.listChats, APP)).toEqual({ ok: true, value: "called" });
    for (const frame of [
      { url: "https://evil.example/" },
      { url: "file:///tmp/other.html" },
      { url: APP.url, parent: {} },
      null,
    ])
      expect(await call(CH.listChats, frame)).toMatchObject({ ok: false, status: 403 });
    expect(bridge.listChats).toHaveBeenCalledTimes(1);
  });

  it("validates every payload before the bridge sees it", async () => {
    const { call, bridge } = setup();
    const sha = "a".repeat(64);
    const bad: [string, unknown[]][] = [
      [CH.sendMessage, [{ chatId: "1", text: "x", idempotencyKey: "k" }]],
      [CH.sendMessage, [{ chatId: 1, text: "", idempotencyKey: "k" }]],
      [CH.sendMessage, [{ chatId: 1, text: "x".repeat(32 * 1024 + 1), idempotencyKey: "k" }]],
      [CH.sendMessage, [{ chatId: 1, text: "x", idempotencyKey: "" }]],
      [CH.sendMessage, [{ chatId: 1, text: "x", idempotencyKey: "k", attachments: [{ sha256: "nope", name: "f" }] }]],
      [CH.editMessage, [1, 2, { text: "x", delete: true }]],
      [CH.editMessage, [1, 2, { delete: false }]],
      [CH.pressButton, [1, 2, "x".repeat(65), "k"]],
      [CH.listMessages, [1, { limit: 501 }]],
      [CH.uploadBlob, [{ name: "f", mime: "text/plain", bytes: new Uint8Array(101) }]],
      [CH.uploadBlob, [{ name: "f", mime: "text/plain", bytes: "not bytes" }]],
    ];
    for (const [ch, args] of bad) expect(await call(ch, APP, ...args), ch).toMatchObject({ ok: false, status: 400 });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(bridge.editMessage).not.toHaveBeenCalled();
    expect(bridge.uploadBlob).not.toHaveBeenCalled();
    await call(CH.sendMessage, APP, { chatId: 1, text: "hi", idempotencyKey: "k1", attachments: [{ sha256: sha, name: "f.png", mime: "image/png", size: 3 }] });
    expect(bridge.sendMessage).toHaveBeenCalledWith({ chatId: 1, text: "hi", attachments: [{ sha256: sha, name: "f.png", mime: "image/png", size: 3 }], idempotencyKey: "k1" });
    await call(CH.uploadBlob, APP, { name: "../../etc/passwd", mime: "text/plain", bytes: new Uint8Array(3) });
    expect(bridge.uploadBlob).toHaveBeenCalledWith({ name: ".._.._etc_passwd", mime: "text/plain", bytes: new Uint8Array(3) });
  });

  it("opens only allowed URLs outside the app", async () => {
    const { call, opened } = setup();
    const allowed = ["https://github.com/popodidi/axe/releases", "http://127.0.0.1:8790/tasks/1", "http://localhost:8790/"];
    const refused = ["javascript:alert(1)", "file:///etc/passwd", "http://example.com/", "http://127.0.0.1:9999/", "https://user:pw@example.com/", "axe-blob://blob/x", "not a url"];
    for (const u of allowed) expect(await call(CH.openExternal, APP, u), u).toEqual({ ok: true, value: null });
    for (const u of refused) expect(await call(CH.openExternal, APP, u), u).toMatchObject({ ok: false });
    expect(opened).toEqual(allowed);
  });

  it("maps typed refs to the active server's Portal; chat refs stay in the app", async () => {
    const { call, opened } = setup("http://axe.hlab");
    await call(CH.openPortal, APP, "task:42");
    await call(CH.openPortal, APP, "doc:harvis/docs/a.md");
    await call(CH.openPortal, APP, "bot:cos");
    expect(await call(CH.openPortal, APP, "chat:5")).toMatchObject({ ok: false, status: 400 });
    expect(opened).toEqual(["http://axe.hlab/tasks/42", "http://axe.hlab/d/harvis/docs/a.md", "http://axe.hlab/bots/cos"]);
    // A LAN server's own Portal over http opens; another http host does not.
    expect(await call(CH.openExternal, APP, "http://other.hlab/")).toMatchObject({ ok: false, status: 403 });
  });

  it("keeps drafts per profile, principal and chat, ignoring other senders", async () => {
    const { call, listeners, drafts } = setup();
    const set = (f: unknown, ...a: unknown[]) => listeners.get(CH.setDraft)!({ senderFrame: f } as never, ...a);
    set(APP, 7, "hello");
    set({ url: "https://evil.example/" }, 7, "pwned");
    set(APP, "7", "bad id");
    expect(await call(CH.getDraft, APP, 7)).toBe("hello");
    expect(drafts.get("p1\u0000owner\u00007")).toBe("hello");
    expect(await call(CH.getDraft, APP, 8)).toBe("");
  });
});
