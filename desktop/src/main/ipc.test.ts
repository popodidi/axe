/**
 * The IPC seam with the real handlers (registerIpc), the real validators
 * and the real allow-list: only the app's own top frame may call, every
 * payload is checked before the bridge sees it, and only allowed URLs reach
 * `shell.openExternal`.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CH, MAX_COPY, validate, type Result } from "../shared/ipc";
import { LINK_HAS_LOGIN, LINK_TOO_LONG, MAX_WEB_URL } from "../shared/browser";
import { PageClicks, type MenuChoice } from "./context-menu";
import type { Original } from "./originals";
import { DEFAULT_NOTIFICATIONS, DEFAULT_RC } from "../shared/profiles";
import type { ClientBridge } from "./client/client-bridge";
import { DraftStore } from "./drafts";
import { fakeBox } from "../test/fake-box";
import { registerIpc, type ProfileDeps } from "./ipc";
import { AppSettingsStore } from "./settings";
import { ProfileActivator } from "./profile/profile-activator";
import { ProfileStore } from "./profile/profile-store";

const rendererFile = "/app/out/renderer/index.html";
const APP = { url: `file://${rendererFile}` };

function setup(serverUrl = "http://127.0.0.1:8790") {
  const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
  const listeners = new Map<string, (e: never, ...a: unknown[]) => void>();
  const ok = { ok: true, value: "called" };
  const bridge = {
    serverUrl,
    state: { principal: "owner", maxBlobBytes: 100 },
    docComment: vi.fn(async () => ({ ok: true, value: { id: 1, path: "guide.md" } })),
    listChats: vi.fn(async () => ok),
    pageChats: vi.fn(async () => ok),
    sendMessage: vi.fn(async () => ok),
    editMessage: vi.fn(async () => ok),
    pressButton: vi.fn(async () => ok),
    uploadBlob: vi.fn(async () => ok),
    blobText: vi.fn(async () => ok),
    listMessages: vi.fn(async () => ok),
    listNodes: vi.fn(async () => ok),
    getRuntimes: vi.fn(async () => ok),
    addRuntime: vi.fn(async () => ok),
    installRuntime: vi.fn(async () => ok),
    loginRuntime: vi.fn(async () => ok),
    submitForm: vi.fn(async () => ok),
    getForm: vi.fn(async () => ok),
    createBot: vi.fn(async () => ok),
    blobLink: vi.fn(async (sha: string) => ({ ok: true, value: `/b/${sha}?exp=9&sig=ab` })),
    resolveRefs: vi.fn(async (refs: string[]) => ({ ok: true, value: refs.map((ref) => ({ ref, found: false })) })),
  } as unknown as ClientBridge;
  const opened: string[] = [];
  const copied: string[] = [];
  const drafts = new DraftStore(join(mkdtempSync(join(tmpdir(), "axe-ipc-")), "drafts.json"));
  const menus: string[][] = [];
  const pick: { id: MenuChoice | null } = { id: null };
  const taken: { how: string; from: Original }[] = [];
  const took = { value: { ok: true, value: null } as Result<null> };
  const clicks = new PageClicks(20);
  registerIpc(
    { handle: (c, fn) => void handlers.set(c, fn), on: (c, fn) => void listeners.set(c, fn) },
    { mainSender: () => 1, bridge, drafts, profiles: { activator: { state: { activeId: "p1" } } } as unknown as ProfileDeps, app: { rendererFile }, openExternal: async (u) => void opened.push(u), copy: (t) => void copied.push(t), clicks, fetchShown: async () => new Response("shown"), originals: { copyImage: async (from) => (taken.push({ how: "copy", from }), took.value), save: async (from, kind) => (taken.push({ how: `save ${kind}`, from }), took.value) }, menu: async (entries) => (menus.push(entries.map((e) => e?.label ?? "-")), pick.id) },
  );
  const call = (ch: string, frame: unknown, ...args: unknown[]) => handlers.get(ch)!({ sender: { id: 1 }, senderFrame: frame } as never, ...args);
  return { call, handlers, listeners, bridge, opened, copied, drafts, menus, pick, taken, took, clicks };
}

describe("IPC boundary", () => {
  it("reads a blob as text only by its sha256", async () => {
    const { call, bridge } = setup();
    expect(await call(CH.blobText, APP, "a".repeat(64))).toEqual({ ok: true, value: "called" });
    for (const bad of ["../api/tasks", "A".repeat(64), "a".repeat(63), 5]) expect(await call(CH.blobText, APP, bad)).toMatchObject({ ok: false, status: 400 });
    expect(bridge.blobText).toHaveBeenCalledTimes(1);
  });

  it("rejects the right frame URL from an unregistered window", async () => {
    const { handlers, bridge } = setup();
    const reply = await handlers.get(CH.listChats)!({ sender: { id: 2 }, senderFrame: APP } as never);
    expect(reply).toMatchObject({ ok: false, status: 403 });
    expect(bridge.listChats).not.toHaveBeenCalled();
  });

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

  it("passes on which panes an rc action touched, for their flash", () => {
    const [, reply] = validate.rcReply(1, { ok: true, value: { paneId: "pane_2" }, touchedPaneIds: ["pane_2"] });
    expect(reply).toEqual({ ok: true, value: { paneId: "pane_2" }, touchedPaneIds: ["pane_2"] });
    expect(validate.rcReply(1, { ok: true, value: null })[1]).toEqual({ ok: true, value: null });
    for (const touchedPaneIds of ["pane_2", [7], Array(257).fill("p")]) expect(() => validate.rcReply(1, { ok: true, value: null, touchedPaneIds })).toThrow();
  });

  it("passes on the canvas as it was, for Undo, however large next to the answer", () => {
    const at = (n: number) => ({ schemaVersion: 1, activeTabId: "t", tabs: [{ id: "t", title: "x".repeat(n), panes: [] }] });
    const [, reply] = validate.rcReply(1, { ok: true, value: null, undoWorkspace: at(300 * 1024) });
    expect(reply).toEqual({ ok: true, value: null, undoWorkspace: at(300 * 1024) });
    expect(() => validate.rcReply(1, { ok: true, value: "x".repeat(257 * 1024), undoWorkspace: at(1) })).toThrow();
    expect(() => validate.rcReply(1, { ok: true, value: null, undoWorkspace: at(513 * 1024) })).toThrow();
    expect(() => validate.rcReply(1, { ok: true, value: null, undoWorkspace: "all" })).toThrow();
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
      [CH.sendMessage, [{ chatId: 1, text: "x", idempotencyKey: "k", replyTo: "7" }]],
      [CH.sendMessage, [{ chatId: 1, text: "x", idempotencyKey: "k", replyTo: -1 }]],
      [CH.editMessage, [1, 2, { text: "x", delete: true }]],
      [CH.editMessage, [1, 2, { delete: false }]],
      [CH.pressButton, [1, 2, "x".repeat(65), "k"]],
      [CH.listMessages, [1, { limit: 501 }]],
      [CH.pageChats, [{ limit: 201 }]],
      [CH.pageChats, [{ limit: 0 }]],
      [CH.pageChats, [{ q: 3 }]],
      [CH.pageChats, [{ q: "x".repeat(201) }]],
      [CH.pageChats, [{ kind: "group" }]],
      [CH.pageChats, [{ kind: 123 }]],
      [CH.pageChats, [{ cursor: "x".repeat(129) }]],
      [CH.uploadBlob, [{ name: "f", mime: "text/plain", bytes: new Uint8Array(101) }]],
      [CH.uploadBlob, [{ name: "f", mime: "text/plain", bytes: "not bytes" }]],
    ];
    for (const [ch, args] of bad) expect(await call(ch, APP, ...args), ch).toMatchObject({ ok: false, status: 400 });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(bridge.pageChats).not.toHaveBeenCalled();
    await call(CH.pageChats, APP, { q: "ops", kind: "thread", cursor: "7@2026-12-16T09:00:00Z", limit: 50, extra: 1 });
    expect(bridge.pageChats).toHaveBeenCalledWith({ q: "ops", kind: "thread", cursor: "7@2026-12-16T09:00:00Z", limit: 50 });
    expect(bridge.editMessage).not.toHaveBeenCalled();
    expect(bridge.uploadBlob).not.toHaveBeenCalled();
    await call(CH.sendMessage, APP, { chatId: 1, text: "hi", idempotencyKey: "k1", attachments: [{ sha256: sha, name: "f.png", mime: "image/png", size: 3 }] });
    expect(bridge.sendMessage).toHaveBeenCalledWith({ chatId: 1, text: "hi", attachments: [{ sha256: sha, name: "f.png", mime: "image/png", size: 3 }], idempotencyKey: "k1" });
    // A reply names the quoted message.
    await call(CH.sendMessage, APP, { chatId: 1, text: "yes", idempotencyKey: "k2", replyTo: 7 });
    expect(bridge.sendMessage).toHaveBeenLastCalledWith({ chatId: 1, text: "yes", attachments: [], idempotencyKey: "k2", replyTo: 7 });
    await call(CH.uploadBlob, APP, { name: "../../etc/passwd", mime: "text/plain", bytes: new Uint8Array(3) });
    expect(bridge.uploadBlob).toHaveBeenCalledWith({ name: ".._.._etc_passwd", mime: "text/plain", bytes: new Uint8Array(3) });
  });

  it("checks onboarding payloads: names as path segments, only a sealed reply to its own form", async () => {
    const { call, bridge } = setup();
    const form = "0123456789abcdef0123456789abcdef";
    const bad: [string, unknown[]][] = [
      [CH.addRuntime, ["../nodes"]],
      [CH.addRuntime, [""]],
      [CH.installRuntime, ["codex/../../x"]],
      [CH.loginRuntime, ["claude-1", { method: "device; rm" }]],
      [CH.loginRuntime, ["claude-1", { method: "api_key", provider: "a/b" }]],
      [CH.loginRuntime, ["claude 1", { method: "device" }]],
      [CH.submitForm, ["nothex", `sealed.v1.nothex.abc`]],
      // A plain secret never crosses: only a sealed reply to this form.
      [CH.submitForm, [form, "sk-ant-oat01-secret"]],
      [CH.submitForm, [form, `sealed.v1.${"1".repeat(32)}.abc`]],
      [CH.submitForm, [form, `sealed.v1.${form}.has space`]],
      // Over the server's whole-reply cap (256 KiB: files fit below it).
      [CH.submitForm, [form, `sealed.v1.${form}.${"a".repeat(256 * 1024)}`]],
      [CH.getForm, ["../tasks"]],
      [CH.getForm, [form.toUpperCase()]],
    ];
    for (const [ch, args] of bad) expect(await call(ch, APP, ...args), `${ch} ${JSON.stringify(args).slice(0, 80)}`).toMatchObject({ ok: false, status: 400 });
    for (const fn of ["addRuntime", "installRuntime", "loginRuntime", "submitForm", "getForm"] as const) expect(bridge[fn]).not.toHaveBeenCalled();
    await call(CH.listNodes, APP);
    await call(CH.getRuntimes, APP);
    await call(CH.addRuntime, APP, "claude");
    await call(CH.installRuntime, APP, "codex");
    await call(CH.loginRuntime, APP, "opencode-1", { method: "api_key", provider: "openrouter", extra: "dropped" });
    await call(CH.submitForm, APP, form, `sealed.v1.${form}.AbC_-9`);
    // A file field's reply (well over the old 64 KiB) still crosses.
    await call(CH.submitForm, APP, form, `sealed.v1.${form}.${"A".repeat(200 * 1024)}`);
    await call(CH.getForm, APP, form);
    expect(bridge.listNodes).toHaveBeenCalledTimes(1);
    expect(bridge.getRuntimes).toHaveBeenCalledTimes(1);
    expect(bridge.addRuntime).toHaveBeenCalledWith("claude");
    expect(bridge.installRuntime).toHaveBeenCalledWith("codex");
    expect(bridge.loginRuntime).toHaveBeenCalledWith("opencode-1", { method: "api_key", provider: "openrouter" });
    expect(bridge.submitForm).toHaveBeenCalledWith(form, `sealed.v1.${form}.AbC_-9`);
    expect(bridge.submitForm).toHaveBeenCalledTimes(2);
    expect(bridge.getForm).toHaveBeenCalledWith(form);
  });

  it("checks a new bot: a server bot name, a runtime name, a bounded role", async () => {
    const { call, bridge } = setup();
    const bad: unknown[] = [
      null,
      "cos",
      { name: "Cos", agent: "claude-1" },
      { name: "-x", agent: "claude-1" },
      { name: "a_b", agent: "claude-1" },
      { name: "x".repeat(41), agent: "claude-1" },
      { name: "cos", agent: "../nodes" },
      { name: "cos" },
      { name: "cos", agent: "claude-1", node: "../vm" },
      { name: "cos", agent: "claude-1", identity: 7 },
      { name: "cos", agent: "claude-1", identity: "r".repeat(2001) },
    ];
    for (const b of bad) expect(await call(CH.createBot, APP, b), JSON.stringify(b).slice(0, 80)).toMatchObject({ ok: false, status: 400 });
    expect(bridge.createBot).not.toHaveBeenCalled();
    await call(CH.createBot, APP, { name: "cos", agent: "claude-1", node: "vm", extra: 1 });
    await call(CH.createBot, APP, { name: "ops-2", agent: "codex-1", identity: "Chief of staff" });
    // The node it lives on crosses when named; nothing else does.
    expect(bridge.createBot).toHaveBeenNthCalledWith(1, { name: "cos", agent: "claude-1", identity: "", node: "vm" });
    expect(bridge.createBot).toHaveBeenNthCalledWith(2, { name: "ops-2", agent: "codex-1", identity: "Chief of staff" });
  });

  it("opens only allowed URLs outside the app", async () => {
    const { call, opened } = setup();
    const allowed = ["https://github.com/popodidi/axe/releases", "http://127.0.0.1:8790/tasks/1", "http://localhost:8790/"];
    const refused = ["javascript:alert(1)", "file:///etc/passwd", "http://example.com/", "http://127.0.0.1:9999/", "https://user:pw@example.com/", "axe-blob://blob/x", "not a url"];
    for (const u of allowed) expect(await call(CH.openExternal, APP, u), u).toEqual({ ok: true, value: null });
    for (const u of refused) expect(await call(CH.openExternal, APP, u), u).toMatchObject({ ok: false });
    expect(opened).toEqual(allowed);
  });

  it("opens and mounts a 4,800-character link, and refuses one over the limit in plain words", async () => {
    const { call, opened } = setup();
    const long = "https://github.com/compare?q=".padEnd(4800, "x");
    expect(await call(CH.openExternal, APP, long)).toEqual({ ok: true, value: null });
    expect(opened).toEqual([long]);
    expect(validate.browserMount("pane_1", { url: long })[1].url).toBe(long);
    expect(validate.browserNavigate("pane_1", { url: long })[1].url).toBe(long);
    const over = long.padEnd(MAX_WEB_URL + 1, "x");
    expect(await call(CH.openExternal, APP, over)).toEqual({ ok: false, status: 400, error: LINK_TOO_LONG });
    expect(() => validate.browserMount("pane_1", { url: over })).toThrow(LINK_TOO_LONG);
    expect(await call(CH.openExternal, APP, "https://user:pw@example.com/")).toEqual({ ok: false, status: 403, error: LINK_HAS_LOGIN });
  });

  it("shows a link's menu, and copies its address exactly as written", async () => {
    const { call, opened, copied, menus, pick } = setup("http://axe.hlab");
    const menu = (link: unknown) => call(CH.linkMenu, APP, link);
    const link = "https://example.com/\u6587\u4ef6?a=1%26b&q=%E6%96%87";
    pick.id = "copy";
    expect(await menu({ url: link })).toEqual({ ok: true, value: { act: "copy" } });
    const over = "https://example.com/".padEnd(MAX_WEB_URL + 1, "x");
    for (const l of [{ url: over }, { ref: "task:42" }, { ref: "doc:guides/\u6587.md" }, { ref: "chat:5" }]) await menu(l);
    expect(copied).toEqual([link, over, "http://axe.hlab/tasks/42", "http://axe.hlab/d/guides/%E6%96%87.md", "chat:5"]);
    expect(menus[0]).toEqual(["Open", "Open in canvas", "Open in browser", "-", "Copy link"]);
    expect(menus.at(-1)).toEqual(["Open", "Open in canvas", "-", "Copy reference"]);
    pick.id = "browser";
    expect(await menu({ ref: "task:42" })).toEqual({ ok: true, value: { act: "browser" } });
    expect(await menu({ url: over })).toEqual({ ok: true, value: { act: "browser", error: LINK_TOO_LONG } });
    expect(await menu({ url: "javascript:alert(1)" })).toMatchObject({ value: { act: "browser", error: expect.stringContaining("only https links") } });
    expect(opened).toEqual(["http://axe.hlab/tasks/42"]);
    pick.id = "open";
    expect(await menu({ url: link })).toEqual({ ok: true, value: { act: "open" } });
    pick.id = "selected";
    expect(await menu({ url: link, selected: "some text" })).toEqual({ ok: true, value: null });
    expect(menus.at(-1)!.slice(0, 2)).toEqual(["Copy", "-"]);
    expect(copied.at(-1)).toBe("some text");
    pick.id = null;
    expect(await menu({ url: link })).toEqual({ ok: true, value: null });
    expect(await call(CH.linkMenu, { url: "https://evil.example/" }, { url: link })).toMatchObject({ ok: false, status: 403 });
  });

  it("shows the actions the window names in Axe's own words, and answers the one picked", async () => {
    const { call, menus, pick, copied } = setup();
    const menu = (link: unknown) => call(CH.linkMenu, APP, link);
    pick.id = "delete";
    expect(await menu({ does: ["delete", "reply"], at: [10.4, 20], url: "https://example.com" })).toEqual({ ok: true, value: { act: "delete" } });
    expect(menus).toEqual([["Reply", "-", "Delete…"]]);
    pick.id = null;
    expect(await menu({ does: ["open"] })).toEqual({ ok: true, value: null });
    expect(await menu({ does: [] })).toEqual({ ok: true, value: null });
    expect(menus).toHaveLength(2);
    for (const bad of [{ does: ["quit"] }, { does: "reply" }, { does: ["open"], at: [1] }, { does: ["open"], at: ["1", 2] }, { does: ["open"], at: [NaN, 2] }]) expect(await menu(bad)).toMatchObject({ ok: false, status: 400 });
    expect(copied).toEqual([]);
  });

  it("copies and saves the item that was clicked, and says why it could not", async () => {
    const { call, taken, took, pick, menus, copied } = setup("http://axe.lan");
    const menu = (link: unknown) => call(CH.linkMenu, APP, link);
    const sha = "a".repeat(64);
    const picture = { ref: `blob:${sha}`, item: { kind: "image", source: `blob:${sha}`, name: "a b.png" } };
    pick.id = "image";
    expect(await menu(picture)).toEqual({ ok: true, value: { act: "image" } });
    pick.id = "save";
    expect(await menu({ url: "http://axe.lan/d/art/x", item: { kind: "image", source: "/d/art/%E6%96%87%20a.png?version=v2" }, shown: "pane" })).toEqual({ ok: true, value: { act: "save" } });
    expect(taken).toEqual([
      { how: "copy", from: { from: "blob", sha256: sha, name: "a b.png" } },
      { how: "save image", from: { from: "doc", path: "art/\u6587 a.png", version: "v2" } },
    ]);
    expect(menus.at(-1)).toEqual(["Copy image", "Save image as…", "Copy link"]);
    took.value = { ok: false, status: 0, error: "It is no longer on the server." };
    expect(await menu(picture)).toEqual({ ok: true, value: { act: "save", error: "It is no longer on the server." } });
    pick.id = "pane";
    expect(await menu(picture)).toEqual({ ok: true, value: { act: "pane" } });
    pick.id = "copy";
    await menu(picture);
    expect(copied.at(-1)).toMatch(new RegExp(`^http://axe.lan/b/${sha}\\?`));
    for (const item of [{ kind: "image", source: "https://x.example/a.png" }, { kind: "image", source: "file:///etc/passwd" }, { kind: "page", source: `blob:${sha}` }])
      expect(await menu({ ...picture, item })).toMatchObject({ ok: false, status: 400 });
  });

  it("a stored page names no picture: without a click there is no menu, copy or save", async () => {
    const { call, clicks, taken, pick, menus } = setup();
    const menu = (link: unknown) => call(CH.linkMenu, APP, link);
    pick.id = "image";
    expect(await menu({ clicked: true })).toEqual({ ok: true, value: null });
    expect([menus, taken]).toEqual([[], []]);
    clicks.put(1, { kind: "image", url: "https://x.example/a.png" });
    expect(await menu({ clicked: true })).toEqual({ ok: true, value: { act: "image" } });
    expect(taken).toMatchObject([{ how: "copy", from: { from: "page", url: "https://x.example/a.png" } }]);
    pick.id = "open";
    clicks.put(1, { kind: "image", url: "https://x.example/a.png" });
    expect(await menu({ clicked: true })).toEqual({ ok: true, value: { act: "open", url: "https://x.example/a.png" } });
  });

  it("copies text to the system clipboard exactly, for the app's renderer only", async () => {
    const { call, copied } = setup();
    const block = 'echo "$HOME"\nfor f in $(ls); do echo $f; done';
    expect(await call(CH.copyText, APP, block)).toEqual({ ok: true, value: null });
    expect(await call(CH.copyText, { url: "https://evil.example/" }, "x")).toMatchObject({ ok: false, status: 403 });
    for (const bad of [undefined, 42, ["x"], "x".repeat(MAX_COPY + 1)]) expect(await call(CH.copyText, APP, bad)).toMatchObject({ ok: false, status: 400 });
    expect(copied).toEqual([block]);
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

  it("resolves refs only as a list of 1 to 100 strings", async () => {
    const { call, bridge } = setup("http://axe.hlab");
    expect(await call(CH.resolveRefs, APP, ["task:1", "routine:2"])).toEqual({ ok: true, value: [{ ref: "task:1", found: false }, { ref: "routine:2", found: false }] });
    for (const bad of [[], "task:1", [1], Array.from({ length: 101 }, (_, i) => `task:${i + 1}`), ["x".repeat(301)]])
      expect(await call(CH.resolveRefs, APP, bad)).toMatchObject({ ok: false, status: 400 });
    expect(bridge.resolveRefs).toHaveBeenCalledTimes(1);
  });

  it("opens a routine ref on its Portal page", async () => {
    const { call, opened } = setup("http://axe.hlab");
    await call(CH.openPortal, APP, "routine:9");
    expect(opened).toEqual(["http://axe.hlab/routines/9"]);
  });

  it("opens a blob ref through a server-signed link, never a bare /b/<sha>", async () => {
    const { call, opened, bridge } = setup("http://axe.hlab");
    const sha = "c".repeat(64);
    expect(await call(CH.openPortal, APP, `blob:${sha}`)).toEqual({ ok: true, value: null });
    expect(bridge.blobLink).toHaveBeenCalledWith(sha);
    expect(opened).toEqual([`http://axe.hlab/b/${sha}?exp=9&sig=ab`]);
    // A malformed sha never reaches the server; a refused signing opens nothing.
    expect(await call(CH.openPortal, APP, "blob:abc")).toMatchObject({ ok: false, status: 400 });
    vi.mocked(bridge.blobLink).mockResolvedValueOnce({ ok: false, status: 404, error: "blob not found" });
    expect(await call(CH.openPortal, APP, `blob:${sha}`)).toEqual({ ok: false, status: 404, error: "blob not found" });
    expect(bridge.blobLink).toHaveBeenCalledTimes(2);
    expect(opened).toHaveLength(1);
  });

  it("keeps drafts per profile, principal and chat, ignoring other senders", async () => {
    const { call, listeners, drafts } = setup();
    const set = (f: unknown, ...a: unknown[]) => listeners.get(CH.setDraft)!({ sender: { id: 1 }, senderFrame: f } as never, ...a);
    set(APP, 7, "hello");
    set({ url: "https://evil.example/" }, 7, "pwned");
    set(APP, "7", "bad id");
    expect(await call(CH.getDraft, APP, 7)).toBe("hello");
    expect(drafts.get("p1\u0000owner\u00007")).toBe("hello");
    expect(await call(CH.getDraft, APP, 8)).toBe("");
  });
});

describe("IPC boundary: profiles", () => {
  const KEY = "axe_live_SECRET_ipc_key";

  function profiles() {
    const dir = mkdtempSync(join(tmpdir(), "axe-ipc-profiles-"));
    const store = new ProfileStore({ file: join(dir, "profiles.json"), root: join(dir, "profiles"), box: fakeBox() });
    const connects: { serverUrl: string; bearerToken?: string }[] = [];
    const activator = new ProfileActivator({
      store,
      server: {
        start: async (p) => (p.server.mode === "remote" ? "remote" : "external"),
        stop: async () => {},
        status: async (p) => (p.server.mode === "remote" ? "remote" : "external"),
        stale: async () => false,
      },
      node: { start: async () => "unmanaged", stop: async () => {}, status: async () => "unmanaged", stale: async () => false, activeRuns: async () => 0 },
      client: { disconnect: () => {}, connect: async (c) => void connects.push(c) },
      pointers: () => {},
    });
    const probes: { serverUrl: string; bearerToken?: string }[] = [];
    const revealed: string[] = [];
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    const replies: string[] = [];
    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
      {
        bridge: { serverUrl: "http://127.0.0.1:8790", state: { principal: "owner" } } as unknown as ClientBridge,
        drafts: new DraftStore(join(dir, "drafts.json")),
        profiles: {
          store,
          activator,
          settings: new AppSettingsStore(join(dir, "settings.json")),
          probe: async (cfg) => (probes.push(cfg), { status: "connected", host: "h", serverVersion: "1", serverProtocol: 2, capabilities: [], missing: [] }),
          detectLocal: async (l) => l === "127.0.0.1:8790",
          reveal: (d) => void revealed.push(d),
          notify: () => {},
          pickFolder: async () => "/Users/me/site",
        },
        app: { rendererFile },
        openExternal: async () => {},
        trace: (ch, v) => void replies.push(`${ch} ${JSON.stringify(v)}`),
      },
    );
    const call = (ch: string, frame: unknown, ...args: unknown[]) => handlers.get(ch)!({ senderFrame: frame } as never, ...args);
    return { call, store, activator, connects, probes, revealed, replies, dir };
  }

  it("answers only the app's renderer and validates every profile payload", async () => {
    const { call, store } = profiles();
    const remote = (url: string, extra: object = {}) => ({ server: { mode: "remote", url, apiKey: KEY }, node: { enabled: false }, ...extra });
    expect(await call(CH.createProfile, { url: "https://evil.example/" }, remote("https://a.example"), false)).toMatchObject({ ok: false, status: 403 });
    const bad: unknown[] = [
      remote("ftp://axe.example.com"),
      remote("https://user:pw@a.example"),
      remote("https://a.example/?token=x"),
      remote("javascript:alert(1)"),
      remote("https://a.example", { extra: 1 }),
      { server: { mode: "remote", url: "https://a.example", apiKey: "has space" }, node: { enabled: false } },
      { server: { mode: "local", listen: "0.0.0.0:8790" }, node: { enabled: true } },
      { server: { mode: "cloud" }, node: { enabled: false } },
      { server: { mode: "local" }, node: { enabled: "yes" } },
      { name: "x".repeat(81), server: { mode: "local" }, node: { enabled: false } },
    ];
    for (const p of bad) expect(await call(CH.createProfile, APP, p, false), JSON.stringify(p)).toMatchObject({ ok: false, status: 400 });
    expect(store.list()).toEqual([]);
    for (const [ch, args] of [
      [CH.switchProfile, ["../etc"]],
      [CH.updateProfile, ["x", { apiKey: "" }]],
      [CH.updateProfile, ["x", { token: "t" }]],
      [CH.deleteProfile, [42]],
      [CH.setAppSettings, [{ theme: "neon" }]],
      [CH.revealDir, ["x", "logs"]],
      [CH.revealDir, ["x", "server", "/etc"]],
      [CH.testConnection, [{ url: "ftp://a.example" }]],
    ] as [string, unknown[]][])
      expect(await call(ch, APP, ...args), ch).toMatchObject({ ok: false, status: 400 });
    // Plain http on any host: LAN, loopback, or a domain such as a wildcard-DNS name for a private address.
    for (const u of ["http://axe.hlab", "http://192.168.1.20:8790", "http://127.0.0.1:9000", "http://mac.local:8790", "http://10-0-0-5.nip.io:8790"])
      expect(await call(CH.createProfile, APP, remote(u), false), u).toMatchObject({ ok: true });
  });

  it("stores a key once and never hands it (or its ciphertext) back", async () => {
    const { call, store, activator, connects, probes, replies, dir } = profiles();
    const created = (await call(CH.createProfile, APP, { server: { mode: "remote", url: "https://axe.example.com/", apiKey: KEY }, node: { enabled: true, nodeKey: "node_SECRET" } }, true)) as {
      ok: true;
      value: { id: string };
    };
    expect(created).toMatchObject({ ok: true, value: { server: { mode: "remote", url: "https://axe.example.com", hasKey: true }, node: { enabled: true, hasKey: true } } });
    await activator.whenIdle();
    // Main used it: the client got the bearer token, the store has it.
    expect(connects.at(-1)).toEqual({ serverUrl: "https://axe.example.com", bearerToken: KEY });
    const id = created.value.id;
    // A connection test of the saved profile uses the stored key in Main.
    expect(await call(CH.testConnection, APP, { profileId: id })).toMatchObject({ ok: true, value: { status: "connected" } });
    expect(probes.at(-1)).toEqual({ serverUrl: "https://axe.example.com", bearerToken: KEY });
    await call(CH.updateProfile, APP, id, { apiKey: "axe_live_SECRET_rotated" });
    await activator.whenIdle();
    expect(connects.at(-1)?.bearerToken).toBe("axe_live_SECRET_rotated");
    const state = await call(CH.getProfiles, APP);
    const file = readFileSync(join(dir, "profiles.json"), "utf8");
    const ciphers = Object.values(JSON.parse(file).secrets as Record<string, string>);
    const crossed = replies.join("\n") + JSON.stringify(state);
    for (const s of [KEY, "node_SECRET", "axe_live_SECRET_rotated", ...ciphers]) expect(crossed).not.toContain(s);
    expect(store.secret(store.get(id)!.server.tokenRef)).toBe("axe_live_SECRET_rotated");

    // A stored key never goes to another origin: not to test it, not by moving the profile.
    const n = probes.length;
    expect(await call(CH.testConnection, APP, { profileId: id, url: "https://evil.example" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.updateProfile, APP, id, { url: "https://evil.example" })).toMatchObject({ ok: false, status: 400 });
    expect(probes.length).toBe(n);
    expect(store.get(id)!.server).toMatchObject({ url: "https://axe.example.com" });
    // The same server under another path keeps its key; a new server with a new key is fine.
    expect(await call(CH.testConnection, APP, { profileId: id, url: "https://axe.example.com/axe" })).toMatchObject({ ok: true });
    expect(probes.at(-1)?.bearerToken).toBe("axe_live_SECRET_rotated");
    expect(await call(CH.updateProfile, APP, id, { url: "https://other.example", apiKey: "axe_live_SECRET_other" })).toMatchObject({ ok: true });
    await activator.whenIdle();
    expect(connects.at(-1)).toEqual({ serverUrl: "https://other.example", bearerToken: "axe_live_SECRET_other" });
  });

  it("switches, deletes, detects a local server and reveals allocated dirs", async () => {
    const { call, activator, revealed } = profiles();
    const local = (await call(CH.createProfile, APP, { server: { mode: "local" }, node: { enabled: true } }, true)) as { value: { id: string; server: { dir: string } } };
    const remote = (await call(CH.createProfile, APP, { server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: false } }, false)) as { value: { id: string } };
    await activator.whenIdle();
    expect(activator.state).toMatchObject({ activeId: local.value.id, phase: "ready", server: "external", node: "unmanaged" });
    expect(await call(CH.switchProfile, APP, remote.value.id)).toMatchObject({ ok: true, value: { activeId: remote.value.id, phase: "ready", server: "remote", node: "off" } });
    expect(await call(CH.switchProfile, APP, "nope")).toMatchObject({ ok: false, status: 404 });
    expect(await call(CH.detectLocalServer, APP)).toEqual({ ok: true, value: { running: true } });
    expect(await call(CH.detectLocalServer, APP, "127.0.0.1:9999")).toEqual({ ok: true, value: { running: false } });
    expect(await call(CH.revealDir, APP, local.value.id, "server")).toEqual({ ok: true, value: null });
    expect(await call(CH.revealDir, APP, remote.value.id, "server")).toMatchObject({ ok: false, status: 404 });
    expect(revealed).toEqual([local.value.server.dir]);
    // Its log: the file in its folder, else what it printed first, else the directory.
    const dir = local.value.server.dir;
    const showLog = async () => (await call(CH.revealDir, APP, local.value.id, "server", "log"), revealed.at(-1));
    expect(await showLog()).toBe(dir);
    mkdirSync(join(dir, "log"), { recursive: true });
    writeFileSync(join(dir, "log", "launchd.log"), "x");
    expect(await showLog()).toBe(join(dir, "log", "launchd.log"));
    writeFileSync(join(dir, "log", "server.log"), "x");
    expect(await showLog()).toBe(join(dir, "log", "server.log"));
    expect(await call(CH.setAppSettings, APP, { theme: "light" })).toEqual({ ok: true, value: { webLinks: "axe", theme: "light", appIcon: "light", notifications: DEFAULT_NOTIFICATIONS, sttModel: null, rc: DEFAULT_RC } });
    expect(await call(CH.setAppSettings, APP, { appIcon: "auto" })).toMatchObject({ ok: true, value: { theme: "light", appIcon: "auto" } });
    expect(await call(CH.setAppSettings, APP, { appIcon: "blue" })).toMatchObject({ ok: false, status: 400 });
    // Deleting the active profile leaves none active.
    expect(await call(CH.deleteProfile, APP, remote.value.id)).toEqual({ ok: true, value: null });
    expect(activator.state.activeId).toBeNull();
    const s = (await call(CH.getProfiles, APP)) as { profiles: { id: string }[]; app: { theme: string } };
    expect(s.profiles.map((p) => p.id)).toEqual([local.value.id]);
    expect(s.app.theme).toBe("light");
  });

  it("starts the first run, finishes it for a known profile only, and drops it for another server", async () => {
    const { call, store, activator } = profiles();
    for (const ch of [CH.startSetup, CH.finishSetup, CH.pickFolder]) expect(await call(ch, { url: "https://evil.example/" }, "this-mac"), ch).toMatchObject({ ok: false, status: 403 });
    expect(store.list()).toEqual([]);
    expect(await call(CH.startSetup, APP)).toEqual({ ok: true, value: null });
    expect(store.list()).toMatchObject([{ id: "this-mac", setup: true }]);
    expect(await call(CH.finishSetup, APP, "../x")).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.finishSetup, APP, "nope")).toMatchObject({ ok: false });
    expect(await call(CH.pickFolder, APP)).toEqual({ ok: true, value: { path: "/Users/me/site" } });

    // Connected elsewhere midway: the unfinished one goes.
    await call(CH.createProfile, APP, { server: { mode: "remote", url: "https://a.example", apiKey: KEY }, node: { enabled: false } }, true);
    await activator.whenIdle();
    await vi.waitFor(() => expect(store.list().map((p) => p.server.mode)).toEqual(["remote"]));
    // There is a profile now: no first run over it.
    expect(await call(CH.startSetup, APP)).toMatchObject({ ok: false, status: 409 });
  });

  it("returns window chrome state only to the app's renderer frame", async () => {
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    let current = { fullscreen: false, trafficLightsInset: true };
    const drafts = new DraftStore(join(mkdtempSync(join(tmpdir(), "axe-ipc-")), "drafts.json"));
    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: () => {} },
      {
        bridge: { serverUrl: "http://127.0.0.1:8790", state: { principal: "owner", maxBlobBytes: 100 } } as unknown as ClientBridge,
        windowState: () => current,
        drafts,
        profiles: { activator: { state: { activeId: "p1" } } } as unknown as ProfileDeps,
        app: { rendererFile },
        openExternal: async () => {},
      },
    );
    const call = (frame: unknown) => handlers.get(CH.getWindowState)!({ senderFrame: frame } as never);
    expect(await call(APP)).toEqual({ fullscreen: false, trafficLightsInset: true });
    current = { fullscreen: true, trafficLightsInset: false };
    expect(await call(APP)).toEqual({ fullscreen: true, trafficLightsInset: false });
    expect(await call({ url: "https://evil.example/" })).toMatchObject({ ok: false, status: 403 });
  });
});

it("limits comment writes to the app window and validates each operation", async () => {
  const { call, handlers, bridge } = setup();
  const write = { op: "reply", id: 1, body: "Thanks" };
  expect(await call(CH.docComment, { url: "axe-widget://sandbox/" }, write)).toMatchObject({ status: 403 });
  expect(await handlers.get(CH.docComment)!({ sender: { id: 2 }, senderFrame: APP } as never, write)).toMatchObject({ status: 403 });
  for (const bad of [
    null, { ...write, id: -1 }, { ...write, body: " " }, { ...write, op: "edit" },
    { op: "delete", id: 1, reply: 0 }, { op: "ask", bot: "../x", note: "go" },
    { op: "add", path: "guide.md", version: "v1", body: "why", anchor: { quote: 1 } },
  ]) expect(await call(CH.docComment, APP, bad)).toMatchObject({ status: 400 });
  expect(bridge.docComment).not.toHaveBeenCalled();
  expect(await call(CH.docComment, APP, write)).toMatchObject({ ok: true });
  expect(bridge.docComment).toHaveBeenCalledWith(write);
});
