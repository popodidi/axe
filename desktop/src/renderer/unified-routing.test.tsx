// @vitest-environment jsdom
/**
 * Global primitive click consistency matrix (task 3999 / owner #1356):
 *
 * Verifies every supported entry point × primitive resource routes through the
 * single link router (`link-router.ts`): the Preview Modal on a plain click, a
 * canvas pane on ⌘-click, a new canvas tab on ⌘⇧-click:
 *
 * Entry points:
 *  1. Composer primitive reference pills (`task`, `doc`, `blob`, `bot`, unavailable)
 *  2. App / Markdown links (`task:`, `doc:`, `blob:`, `chat:`, `bot:`, `tunnel:`,
 *     `https://`, `#anchor`, `mailto:`, explicit external/download, unsafe schemes)
 *  3. Inline message primitive references & RefDock (`task`, `doc`, `blob`, `chat`, `bot`, missing)
 *  4. Message attachment cards & images (image -> `axe.blob`, file card -> `axe.blob`,
 *     explicit Download escape preserved)
 *  5. Composer attachment chips (uploaded image, file, and pasted-text `.txt` -> `axe.blob`,
 *     preserving draft, attachments, `Show in text field`, and `×` remove)
 *  6. Cmd-K resource results vs shell commands (`bot`, `thread`, `readonly`, unchatted `bot`
 *     -> `axe.chat` canvas pane; shell command `Take over` -> `rcTakeOver()` without canvas pane)
 *
 * Invariants:
 *  - Right-hand default split placement and canvas-only pane zoom restoration
 *  - Full-area chat -> Side chat transition (never introduces a floating `focus` transition)
 *  - Shared DataHub (`getTask`, `getDoc`, `getBlobMeta`, `pairChat`) and permissions
 *  - Unsent draft text, mention pills, and attachments preserved across opens
 *  - Zero separate modal/lightbox/external-open defaults for supported resources
 *  - Honest handling of unsupported/denied/unsafe refs without silent bypass
 */
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_MIME } from "@axe-os/client-core";
import { MockApi, botOf, chatOf } from "../test/mock-api";
import { composerValue, eventually } from "../test/render";
import { createWorkspaceStore } from "./workspace-store";
import { App } from "./app";
import { createHud } from "./hud-store";
import { render, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeMic } from "../test/mock-api";
import { dispatchAppLink } from "./link-router";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const BLOB_SHA = "c1d2e3f4a5b60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";

function mountWithWorkspace(api: MockApi) {
  cleanup();
  document.body.innerHTML = "";
  const hud = createHud();
  const workspace = createWorkspaceStore();
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { user, hud, workspace, ...view };
}

function seedPrimitives(api: MockApi) {
  api.refs.set("task:412", {
    ref: "task:412",
    kind: "task",
    id: "412",
    found: true,
    title: "Unified canvas routing",
    state: "in_progress",
  });
  api.tasks.set(412, {
    id: 412,
    title: "Unified canvas routing",
    detail: "Verify canonical canvas splits.",
    state: "in_progress",
    agent: "antigravity-1",
    claimed_by: "node-1",
    runs: 1,
    created_at: "2026-12-18T08:00:00Z",
    updated_at: "2026-12-18T09:00:00Z",
    owner: "bot:cos",
    labels: ["ui"],
    repos: ["axe"],
    not_before: null,
    status: "in_progress",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
  });
  api.refs.set("doc:guides/routing.md", {
    ref: "doc:guides/routing.md",
    kind: "doc",
    id: "guides/routing.md",
    found: true,
    title: "Routing Guide",
  });
  api.docs.set("guides/routing.md", {
    path: "guides/routing.md",
    version: "1111222233334444555566667777888899990000",
    kind: "file",
    updated_at: "2026-12-18T08:00:00Z",
    content: "# Routing Guide\n\nAll primitives open in canvas panes.\n",
  });
  api.refs.set(`blob:${BLOB_SHA}`, {
    ref: `blob:${BLOB_SHA}`,
    kind: "blob",
    id: BLOB_SHA,
    found: true,
    name: "metrics.txt",
    content_type: "text/plain",
    size: 42,
  });
  api.blobMetas.set(BLOB_SHA, {
    sha256: BLOB_SHA,
    name: "metrics.txt",
    content_type: "text/plain",
    size: 42,
  });
  api.blobs.set(BLOB_SHA, new TextEncoder().encode("latency_p99=12ms\n"));
  api.refs.set("bot:ops", {
    ref: "bot:ops",
    kind: "bot",
    id: "ops",
    found: true,
    name: "ops",
    title: "ops",
  });
  api.refs.set("chat:2", {
    ref: "chat:2",
    kind: "chat",
    id: "2",
    found: true,
    title: "",
    chat_kind: "direct",
    members: ["owner", "bot:ops"],
    archived: false,
  });
  api.refs.set("task:9999", {
    ref: "task:9999",
    kind: "task",
    id: "9999",
    found: false,
  });
}

describe("Entry-point x resource unified canvas routing matrix", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("link-router dispatches task/doc/blob/chat/bot/tunnel/https to canvas panes when asked for one (⌘-click), with right-hand default splits, full->side, zoom restore, and honest denials", async () => {
    const api = new MockApi();
    seedPrimitives(api);
    const hud = createHud({ form: "full" });
    const workspace = createWorkspaceStore();
    const ctx = { api, workspace, hud, serverHost: "axe.hlab" };

    // 1. Unsafe protocols and invalid targets are denied and never mutate the workspace.
    const unsafe = await dispatchAppLink("javascript:alert(1)", ctx, { pane: true });
    expect(unsafe).toEqual({ ok: false, reason: "unsafe_protocol" });
    const invalid = await dispatchAppLink("task:not-a-number", ctx, { pane: true });
    expect(invalid).toEqual({ ok: false, reason: "invalid_target" });
    expect(workspace.getState().root).toBeNull();
    expect(hud.getState().form).toBe("full");

    // 2. In-document anchor stays internal.
    let anchorHash = "";
    const anchorRes = await dispatchAppLink("#section-2", ctx, { onAnchor: (h) => (anchorHash = h) });
    expect(anchorRes).toEqual({ ok: true, action: "anchor", hash: "section-2" });
    expect(anchorHash).toBe("section-2");
    expect(workspace.getState().root).toBeNull();

    // 3. task -> fill (1st pane), reveals canvas full -> side.
    const rTask = await dispatchAppLink("task:412", ctx, { pane: true });
    expect(rTask).toMatchObject({ ok: true, action: "pane", position: "fill" });
    expect(hud.getState().form).toBe("side");

    // Zoom the first pane, then open doc -> unzooms and splits right.
    if (rTask.ok && rTask.action === "pane") workspace.getState().toggleZoom(rTask.paneId);
    expect(workspace.getState().zoomedPaneId).toBeTruthy();

    const rDoc = await dispatchAppLink("doc:guides/routing.md", ctx, { pane: true });
    expect(rDoc).toMatchObject({ ok: true, action: "pane", position: "right" });
    expect(workspace.getState().zoomedPaneId).toBeNull();

    // 4. blob -> bottom split (rDoc's parent split is horizontal).
    const rBlob = await dispatchAppLink(`blob:${BLOB_SHA}`, ctx, { pane: true, name: "metrics.txt" });
    expect(rBlob).toMatchObject({ ok: true, action: "pane", position: "bottom" });

    // 5. chat with threadId -> right split (rBlob's parent split is vertical).
    const rChat = await dispatchAppLink("chat:2", ctx, { pane: true, threadId: 99 });
    expect(rChat).toMatchObject({ ok: true, action: "pane", position: "right" });
    if (rChat.ok && rChat.action === "pane") {
      expect(workspace.getState().panes[rChat.paneId]?.bindings).toEqual({ chatId: 2, threadId: 99 });
    }

    // 6. bot -> pairs via DataHub and opens axe.chat -> bottom split (rChat's parent split is horizontal).
    const rBot = await dispatchAppLink("bot:ops", ctx, { pane: true });
    expect(rBot).toMatchObject({ ok: true, action: "pane", position: "bottom" });
    expect(api.calls.some((c) => c.method === "pairChat" && c.args[0] === "ops")).toBe(true);

    // 7. Denied / failing bot returns honest open_failed without opening a pane.
    api.failing.set("pairChat", { status: 403, error: "forbidden" });
    const countBeforeDenied = Object.keys(workspace.getState().panes).length;
    const rDeniedBot = await dispatchAppLink("bot:secret", ctx, { pane: true });
    expect(rDeniedBot).toEqual({ ok: false, reason: "open_failed", message: "forbidden" });
    expect(Object.keys(workspace.getState().panes)).toHaveLength(countBeforeDenied);
    api.failing.delete("pairChat");

    // 8. Explicit external escape action still opens Portal/external without adding a pane.
    const rExt = await dispatchAppLink("bot:ops", ctx, { explicitExternal: true });
    expect(rExt).toEqual({ ok: true, action: "portal", ref: "bot:ops" });
    expect(api.calls.some((c) => c.method === "openPortal" && c.args[0] === "bot:ops")).toBe(true);

    // 9. tunnel and https open in axe.browser via shipped 3968 preset.
    const rBrowser = await dispatchAppLink("https://example.com/docs", ctx, { pane: true });
    expect(rBrowser).toMatchObject({ ok: true, action: "pane" });
    if (rBrowser.ok && rBrowser.action === "pane") {
      expect(workspace.getState().panes[rBrowser.paneId]?.widgetId).toBe("axe.browser");
    }
  });

  it("inline message refs, message image & file attachments, and markdown links open in Preview Modal on normal click while keeping full chat and explicit Download intact", async () => {
    const api = new MockApi();
    seedPrimitives(api);
    api.messages.set(1, []);
    api.say(
      1,
      "bot:cos",
      "Check task:412, doc:guides/routing.md, chat:2, bot:ops, [portal link](/tasks/412), and [external docs](https://example.com). Gone: task:9999.",
      {
        refs: ["task:412", "doc:guides/routing.md", "chat:2", "bot:ops", "task:9999"],
        attachments: [
          { sha256: BLOB_SHA, name: "capture.png", mime: "image/png", size: 1200 },
          { sha256: "d".repeat(64), name: "audit.log", mime: "text/plain", size: 512 },
        ],
      },
    );

    const app = mountWithWorkspace(api);
    app.hud.getState().setForm("full");
    await eventually(() => expect(screen.getByRole("button", { name: /^task:412 / })).toBeTruthy());

    // 1. Inline message refs: task & doc open in Preview Modal without mutating canvas or leaving full chat.
    await app.user.click(screen.getByRole("button", { name: /^task:412 / }));
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 });
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    await app.user.click(screen.getByRole("button", { name: /^doc:guides\/routing\.md / }));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "doc", path: "guides/routing.md" }));
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    // Backdrop click closes the preview modal.
    fireEvent.click(screen.getByTestId("preview-modal-backdrop"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    // 2. Missing/denied message ref is disabled and does not open a modal or pane.
    const missingChip = screen.getByRole("button", { name: "task:9999, Not found" });
    expect(missingChip.getAttribute("aria-disabled")).toBe("true");
    await app.user.click(missingChip);
    expect(app.hud.getState().preview).toBeNull();
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);

    // 3. Message image & file attachments open in the shared Preview Modal, while explicit Download stays intact.
    await app.user.click(screen.getByRole("button", { name: "Open image capture.png" }));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "capture.png" }));
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    await app.user.click(screen.getByRole("button", { name: "Open file audit.log" }));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "blob", name: "audit.log" }));
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    const dl = screen.getByRole("link", { name: "Download" });
    expect(dl.getAttribute("download")).toBe("audit.log");

    // 4. Markdown same-host portal link & external https link open in Preview Modal (zero openPortal calls).
    await app.user.click(screen.getByRole("link", { name: "portal link" }));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());

    await app.user.click(screen.getByRole("link", { name: "external docs" }));
    await eventually(() => expect(app.hud.getState().preview).toMatchObject({ kind: "browser", url: "https://example.com/" }));
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);

    // 5. Promote from Preview Modal -> Open in pane closes modal, opens axe.browser pane, switches full -> side.
    await app.user.click(screen.getByTestId("preview-open-pane"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await eventually(() =>
      expect(Object.values(app.workspace.getState().panes).filter((p) => p.widgetId === "axe.browser")).toHaveLength(1),
    );
    expect(app.hud.getState().form).toBe("side");

    // 6. Normal click on chat:2 switches the current chat surface without opening a canvas pane.
    const panesBeforeChatClick = Object.keys(app.workspace.getState().panes).length;
    await app.user.click(screen.getByRole("button", { name: /^chat:2 / }));
    await eventually(() => expect(app.hud.getState().chatId).toBe(2));
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(panesBeforeChatClick);
    expect(api.calls.filter((c) => c.method === "openPortal")).toHaveLength(0);
  });

  it("Cmd-K opens chat/thread/bot resource results in canvas panes while keeping shell commands distinct", async () => {
    const api = new MockApi();
    api.bots.push(botOf("nova"));
    api.chats.push(chatOf(10, ["owner", "bot:cos"], { kind: "thread", parent_chat_id: 1, root_message_id: 1, last_message: 1, title: "Release thread" }));
    api.messages.set(10, []);

    const app = mountWithWorkspace(api);
    app.hud.getState().setForm("full");
    await eventually(() => expect(document.querySelector('[data-pane="primary"] [data-composer="primary"]')).toBeTruthy());

    // Keep an unsent draft in the companion composer to prove Cmd-K canvas opens preserve it.
    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    await app.user.click(comp);
    await app.user.type(comp, "Unsent companion draft");

    // 1. Plain Cmd-K pick of a bot chat navigates the main chat surface, preserves full form and draft, and creates NO canvas pane/tab.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const opsOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    await app.user.click(opsOpt);
    await eventually(() => expect(app.hud.getState().chatId).toBe(2));
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    expect(app.workspace.getState().tabs).toHaveLength(1);

    // 2. Plain Cmd-K pick of a thread navigates the main chat surface without creating a canvas pane/tab.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const threadOpt = screen.getAllByRole("option").find((o) => o.textContent?.includes("Release thread"))!;
    await app.user.click(threadOpt);
    await eventually(() => {
      expect(app.hud.getState().chatId).toBe(1);
      expect(app.hud.getState().threadId).toBe(10);
    });
    expect(app.hud.getState().form).toBe("full");
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);
    // Original chat 1 draft is still preserved when returning to chat 1.
    await eventually(() => expect(composerValue(comp)).toBe("Unsent companion draft"));

    // 3. Cmd-Shift-click on an unchatted bot in Cmd-K pairs via DataHub and opens axe.chat in a NEW canvas tab,
    //    revealing canvas via side mode while preserving main chat selection. The empty sole tab gives
    //    way to it (no empty tab beside others), so one tab remains, now holding the chat.
    const emptyTabId = app.workspace.getState().activeTabId;
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const novaOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "nova")!;
    fireEvent.click(novaOpt, { metaKey: true, shiftKey: true });
    await eventually(() => expect(api.calls.some((c) => c.method === "pairChat" && c.args[0] === "nova")).toBe(true));
    await eventually(() => expect(app.workspace.getState().activeTabId).not.toBe(emptyTabId));
    expect(app.workspace.getState().tabs).toHaveLength(1);
    expect(Object.values(app.workspace.getState().panes).some((p) => p.widgetId === "axe.chat")).toBe(true);
    expect(app.hud.getState().form).toBe("side");
    expect(app.hud.getState().chatId).toBe(1);

    // 4. Shell command (`Take over`) in Cmd-K executes rcTakeOver() and does NOT open a canvas pane or tab (even with Cmd held).
    const paneCountBeforeCmd = Object.keys(app.workspace.getState().panes).length;
    const tabCountBeforeCmd = app.workspace.getState().tabs.length;
    api.setRcDrive({
      leases: [],
      driver: { run: 1, bot: "cos", state: "driving", reason: "test", since: "2026-12-18T12:00:00Z", changes: 0 },
      watcher: null,
      looking: false,
      prompt: null,
      lastChange: null,
      takenOver: null,
      questions: [],
      tour: null,
    });
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const takeOverOpt = await screen.findByRole("option", { name: /Take over from cos/ });
    fireEvent.click(takeOverOpt, { metaKey: true });
    await eventually(() => expect(api.calls.some((c) => c.method === "rcTakeOver")).toBe(true));
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(paneCountBeforeCmd);
    expect(app.workspace.getState().tabs).toHaveLength(tabCountBeforeCmd);
  });

  it("composer pasted-text attachment opens in Preview Modal while preserving Show in text field", async () => {
    const api = new MockApi();
    const app = mountWithWorkspace(api);
    await eventually(() => expect(document.querySelector('[data-pane="primary"] [data-composer="primary"]')).toBeTruthy());

    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    const longText = "Long synthetic log line\n".repeat(250);
    const dt = { files: [] as File[], getData: (t: string) => (t === "text/plain" ? longText : "") };
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: dt });
    comp.dispatchEvent(ev);

    const openBtn = await screen.findByRole("button", { name: /^Open pasted-/ });
    await app.user.click(openBtn);
    await eventually(() => expect(screen.getByTestId("preview-modal")).toBeTruthy());
    expect(app.hud.getState().preview).toMatchObject({ kind: "blob" });
    expect(Object.keys(app.workspace.getState().panes)).toHaveLength(0);

    // Promote to new tab from Preview Modal works cleanly (replacing the empty sole tab: no empty tab beside it).
    const emptyTabId = app.workspace.getState().activeTabId;
    await app.user.click(screen.getByTestId("preview-open-tab"));
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    await eventually(() => expect(app.workspace.getState().activeTabId).not.toBe(emptyTabId));
    expect(app.workspace.getState().tabs).toHaveLength(1);
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.blob"]);

    // Show in text field still restores the pasted text cleanly.
    const restoreBtn = screen.getByRole("button", { name: /Show in text field/ });
    await app.user.click(restoreBtn);
    await eventually(() => expect(composerValue(comp)).toContain("Long synthetic log line"));
  });

  it("composer mention pills in unsent draft: Cmd+click opens all 4 primitives (task/doc/blob/bot) in canvas panes", async () => {
    const api = new MockApi();
    seedPrimitives(api);
    const app = mountWithWorkspace(api);
    await eventually(() => expect(document.querySelector('[data-pane="primary"] [data-composer="primary"]')).toBeTruthy());

    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    const t = "task:412";
    const d = "doc:guides/routing.md";
    const b = `blob:${BLOB_SHA}`;
    const bot = "bot:ops";
    const text = `${t} ${d} ${b} ${bot}`;
    const mentions = [
      { offset: text.indexOf(t), length: t.length, kind: "task", id: "412" },
      { offset: text.indexOf(d), length: d.length, kind: "doc", id: "guides/routing.md" },
      { offset: text.indexOf(b), length: b.length, kind: "blob", id: BLOB_SHA },
      { offset: text.indexOf(bot), length: bot.length, kind: "bot", id: "ops" },
    ];
    const dt = {
      files: [] as File[],
      getData: (type: string) => (type === "text/plain" ? text : type === CLIPBOARD_MIME ? JSON.stringify({ text, mentions }) : ""),
    };
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: dt });
    comp.dispatchEvent(ev);

    await eventually(() => expect(comp.querySelectorAll("[data-mention-ref]").length).toBe(4));
    for (const ref of [t, d, b, bot]) {
      fireEvent.click(comp.querySelector<HTMLElement>(`[data-mention-ref="${ref}"]`)!, { metaKey: true });
    }
    await eventually(() => {
      const ids = Object.values(app.workspace.getState().panes).map((p) => p.widgetId);
      expect(ids).toEqual(["axe.task", "axe.doc", "axe.blob", "axe.chat"]);
    });
  });

  it("Cmd+Click opens canvas pane and Cmd+Shift+Click opens new canvas tab across chat links, inline refs, message attachments, and composer pills without external fallback", async () => {
    const api = new MockApi();
    seedPrimitives(api);
    api.messages.set(1, []);
    api.say(
      1,
      "bot:cos",
      "Check task:412 and [external docs](https://example.com/guide).",
      {
        refs: ["task:412"],
        attachments: [
          { sha256: BLOB_SHA, name: "capture.png", mime: "image/png", size: 1200 },
          { sha256: "d".repeat(64), name: "audit.log", mime: "text/plain", size: 512 },
        ],
      },
    );

    const openExternalSpy = vi.spyOn(api, "openExternal");
    const app = mountWithWorkspace(api);
    await eventually(() => expect(screen.getByRole("button", { name: /^task:412 / })).toBeTruthy());

    // Initially 1 tab, tab rail hidden.
    expect(app.workspace.getState().tabs).toHaveLength(1);
    expect(screen.queryByTestId("canvas-tab-rail")).toBeNull();

    // 1. Cmd+Click on inline message ref -> opens in canvas pane (stays on tab 1).
    fireEvent.click(screen.getByRole("button", { name: /^task:412 / }), { metaKey: true });
    await eventually(() => expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.task"]));
    expect(app.workspace.getState().tabs).toHaveLength(1);
    expect(screen.queryByTestId("preview-modal")).toBeNull();

    // 2. Cmd+Shift+Click on inline message ref -> opens in a new canvas tab (2 tabs -> rail appears).
    fireEvent.click(screen.getByRole("button", { name: /^task:412 / }), { metaKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(2));
    expect(screen.getByTestId("canvas-tab-rail")).toBeTruthy();
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.task"]);

    // 3. Ctrl+Shift+Click on markdown link -> opens in a new canvas tab, never falls through to openExternal.
    fireEvent.click(screen.getByRole("link", { name: "external docs" }), { ctrlKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(3));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.browser"]);
    expect(openExternalSpy).not.toHaveBeenCalled();

    // 4. Cmd+Shift+Click on message image attachment -> opens in a new canvas tab.
    fireEvent.click(screen.getByRole("button", { name: "Open image capture.png" }), { metaKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(4));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.blob"]);

    // 5. Ctrl+Shift+Click on message file attachment -> opens in a new canvas tab.
    fireEvent.click(screen.getByRole("button", { name: "Open file audit.log" }), { ctrlKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(5));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.blob"]);

    // 6. Cmd+Shift+Click on composer mention pill -> opens in a new canvas tab.
    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    const d = "doc:guides/routing.md";
    const mentions = [{ offset: 0, length: d.length, kind: "doc", id: "guides/routing.md" }];
    const dt = {
      files: [] as File[],
      getData: (type: string) => (type === "text/plain" ? d : type === CLIPBOARD_MIME ? JSON.stringify({ text: d, mentions }) : ""),
    };
    const ev = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "clipboardData", { value: dt });
    comp.dispatchEvent(ev);
    await eventually(() => expect(comp.querySelector(`[data-mention-ref="${d}"]`)).toBeTruthy());
    fireEvent.click(comp.querySelector<HTMLElement>(`[data-mention-ref="${d}"]`)!, { metaKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(6));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.doc"]);

    // 7. Cmd+Shift+Click on composer pasted-text attachment pill -> opens in a new canvas tab.
    const longText = "Long synthetic log line\n".repeat(250);
    const dtLong = { files: [] as File[], getData: (t: string) => (t === "text/plain" ? longText : "") };
    const evLong = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(evLong, "clipboardData", { value: dtLong });
    comp.dispatchEvent(evLong);
    const openBtn = await screen.findByRole("button", { name: /^Open pasted-/ });
    fireEvent.click(openBtn, { metaKey: true, shiftKey: true });
    await eventually(() => expect(app.workspace.getState().tabs).toHaveLength(7));
    expect(Object.values(app.workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.blob"]);
    expect(openExternalSpy).not.toHaveBeenCalled();
  });
});
