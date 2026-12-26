/**
 * Tests for Main's `HubIpcBridge` and the hub IPC channels in `registerIpc`:
 * - `validSender` + strict payload validation (403 / 400)
 * - `WebContents` ownership (cannot unsubscribe or resync another renderer's subId)
 * - Automatic cleanup on `destroyed` and top-level `did-start-navigation` (while
 *   in-place/subframe navigations keep subscriptions alive)
 * - 32 ms burst coalescing (`FLUSH_MS`)
 * - Hidden-window suspension and recovery on `show`/`restore`/`focus`
 */
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub, type AxeTransport, type HubClock, type ViewPatch } from "@axe-os/data-hub";
import type { Chat, ChatMessage } from "../../shared/api-types";
import { CH } from "../../shared/ipc";
import type { ClientBridge } from "../client/client-bridge";
import { DraftStore } from "../drafts";
import { registerIpc, type ProfileDeps } from "../ipc";
import { FLUSH_MS, HubIpcBridge, type WebContentsLike, type WindowLike } from "./hub-ipc-bridge";

class FakeClock implements HubClock {
  time = 10_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now() {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }
  clearTimeout(h: unknown) {
    this.timers.delete(h as number);
  }
  advance(ms: number) {
    const target = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers.entries()) {
        if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      }
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].fn();
    }
    this.time = target;
  }
}

class FakeWebContents extends EventEmitter implements WebContentsLike {
  destroyed = false;
  sent: { channel: string; payload: ViewPatch }[] = [];
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, payload: unknown) {
    this.sent.push({ channel, payload: payload as ViewPatch });
  }
  destroy() {
    this.destroyed = true;
    this.emit("destroyed");
  }
}

class FakeWindow extends EventEmitter implements WindowLike {
  visible = true;
  minimized = false;
  destroyed = false;
  isVisible() {
    return this.visible;
  }
  isMinimized() {
    return this.minimized;
  }
  isDestroyed() {
    return this.destroyed;
  }
  hide() {
    this.visible = false;
    this.emit("hide");
  }
  show() {
    this.visible = true;
    this.minimized = false;
    this.emit("show");
  }
  focus() {
    this.emit("focus");
  }
}

function makeChat(id: number, status = "idle"): Chat {
  return {
    id,
    title: `c${id}`,
    kind: "direct",
    created_by: "owner",
    policy: { bot_wake: "all" },
    archived_at: null,
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
    members: [
      { principal: "owner", role: "owner", joined_at: "2026-12-17T00:00:00Z", left_at: null, read_seq: 0 },
      { principal: `bot:b${id}`, role: "member", joined_at: "2026-12-17T00:00:00Z", left_at: null, read_seq: 0 },
    ],
    last_message: null,
    unread: 0,
    status,
    parent_chat_id: null,
    root_message_id: null,
  };
}

function makeMsg(id: number, chatId: number, text: string): ChatMessage {
  return {
    id,
    chat_id: chatId,
    sender: "bot:b1",
    kind: "text",
    text,
    refs: [],
    attachments: [],
    reply_to: null,
    edit_of: null,
    cause: null,
    hops: 0,
    flags: {},
    at: "2026-12-17T00:00:00Z",
    client: "test",
  };
}

function makeTransport(overrides: Partial<AxeTransport> = {}): AxeTransport {
  return {
    listChats: vi.fn(async () => ({ ok: true as const, value: [makeChat(1)] })),
    pageChats: vi.fn(async () => ({ ok: true as const, value: { chats: [makeChat(1)], next: null } })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    resolveRefs: vi.fn(async () => ({ ok: true as const, value: [] })),
    sendMessage: vi.fn(async (m) => ({ ok: true as const, value: makeMsg(10, m.chatId, m.text) })),
    editMessage: vi.fn(async (c, m) => ({ ok: true as const, value: makeMsg(m, c, "edited") })),
    pressButton: vi.fn(async (c, _m, d) => ({ ok: true as const, value: makeMsg(11, c, d) })),
    openThread: vi.fn(async () => ({ ok: true as const, value: makeChat(99) })),
    pairChat: vi.fn(async () => ({ ok: true as const, value: makeChat(2) })),
    markRead: vi.fn(async () => ({ ok: true as const, value: null })),
    ...overrides,
  };
}

describe("HubIpcBridge", () => {
  it("enforces WebContents ownership and cleans up on navigation and destruction", async () => {
    const clock = new FakeClock();
    const hub = new AxeDataHub({ transport: makeTransport(), clock });
    const bridge = new HubIpcBridge({ hub, clock });
    const wc1 = new FakeWebContents(1);
    const wc2 = new FakeWebContents(2);

    const r1 = bridge.subscribe(wc1, { kind: "chats.summary" });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const subId = r1.value.subId;

    // Sender 2 cannot unsubscribe or resync sender 1's subscription
    expect(bridge.unsubscribe(wc2.id, subId)).toBe(false);
    expect(bridge.resync(wc2.id, subId)).toMatchObject({ ok: false, status: 404 });
    expect(bridge.activeSubscriptionCount).toBe(1);

    // Subframe or in-place navigation does NOT drop subscriptions
    wc1.emit("did-start-navigation", {}, "file:///app/index.html#hash", true, true);
    wc1.emit("did-start-navigation", {}, "https://subframe.example/", false, false);
    expect(bridge.activeSubscriptionCount).toBe(1);

    // Top-level navigation (reload) cleans up all subscriptions for wc1
    wc1.emit("did-start-navigation", {}, "file:///app/index.html", false, true);
    expect(bridge.activeSubscriptionCount).toBe(0);
    expect(hub.subscriptionCount).toBe(0);

    // Re-subscribe and destroy -> cleans up cleanly
    const r2 = bridge.subscribe(wc1, { kind: "chats.summary" });
    expect(r2.ok).toBe(true);
    expect(bridge.activeSubscriptionCount).toBe(1);
    wc1.destroy();
    expect(bridge.activeSubscriptionCount).toBe(0);
    expect(hub.subscriptionCount).toBe(0);
  });

  it("flushes immediately when idle and coalesces bursts within 32 ms", async () => {
    const clock = new FakeClock();
    const hub = new AxeDataHub({ transport: makeTransport(), clock });
    const bridge = new HubIpcBridge({ hub, clock, flushMs: FLUSH_MS });
    const wc = new FakeWebContents(1);

    const sub = bridge.subscribe(wc, { kind: "chat.messages", chatId: 1, limit: 100 });
    expect(sub.ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    wc.sent = [];

    // Advance past flushMs so the channel is idle
    clock.advance(FLUSH_MS + 1);

    // First message flushes immediately
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(1, 1, "one") });
    expect(wc.sent).toHaveLength(1);
    expect(wc.sent[0].payload.kind).toBe("diff");

    // Burst of 5 messages within 10 ms -> coalesced into ONE patch at +32 ms
    clock.advance(5);
    for (let i = 2; i <= 6; i++) {
      hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(i, 1, `m${i}`) });
    }
    expect(wc.sent).toHaveLength(1);

    clock.advance(FLUSH_MS);
    expect(wc.sent).toHaveLength(2);
    const burst = wc.sent[1].payload;
    expect(burst.kind).toBe("diff");
    if (burst.kind === "diff" && burst.data.kind === "chat.messages") {
      expect(burst.data.upsert.map((m) => m.id)).toEqual([2, 3, 4, 5, 6]);
    }
  });

  it("resumes a shown background window even without a native show or focus event", () => {
    const hub = new AxeDataHub({ transport: makeTransport() });
    const bridge = new HubIpcBridge({ hub });
    const win = new FakeWindow();
    win.visible = false;
    const shown = bridge.attachWindow(1, win);
    expect(bridge.isSuspended(1)).toBe(true);
    win.visible = true;
    shown();
    expect(bridge.isSuspended(1)).toBe(false);
    bridge.dispose();
    hub.dispose();
  });

  it("suspends patches while hidden and recovers with a fresh snapshot + touch on show", async () => {
    const clock = new FakeClock();
    const listChats = vi.fn(async () => ({ ok: true as const, value: [makeChat(1, "idle")] }));
    const hub = new AxeDataHub({
      transport: makeTransport({ listChats }),
      clock,
      freshMs: { chats: 1000 },
      coalesceMs: 0,
    });
    const bridge = new HubIpcBridge({ hub, clock, flushMs: FLUSH_MS });
    const wc = new FakeWebContents(1);
    const win = new FakeWindow();
    bridge.attachWindow(wc.id, win);

    const sub = bridge.subscribe(wc, { kind: "chats.summary" });
    expect(sub.ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    wc.sent = [];

    // Hide window: hub stays live, patches are suppressed
    win.hide();
    expect(bridge.isSuspended(wc.id)).toBe(true);
    hub.applyEvent({ type: "chat_changed", chat_id: 1, chat: makeChat(1, "working") });
    clock.advance(2000);
    expect(wc.sent).toHaveLength(0);
    expect(hub.getChat(1)?.status).toBe("working");

    // Show window: sends ONE full snapshot for dirty view and triggers touch("subscribed")
    win.show();
    expect(bridge.isSuspended(wc.id)).toBe(false);
    expect(wc.sent).toHaveLength(1);
    expect(wc.sent[0].payload.kind).toBe("snapshot");
    if (wc.sent[0].payload.kind === "snapshot" && wc.sent[0].payload.data.kind === "chats.summary") {
      expect(wc.sent[0].payload.data.chats[0].status).toBe("working");
    }
    expect(listChats).toHaveBeenCalledTimes(2);
  });

  it("loads nothing for a paused subscription or a hidden window, then catches each up once", async () => {
    const clock = new FakeClock();
    const listNodes = vi.fn(async () => ({ ok: true as const, value: [] }));
    const listBots = vi.fn(async () => ({ ok: true as const, value: [] }));
    const onSuspended = vi.fn();
    const hub = new AxeDataHub({ transport: makeTransport({ listNodes, listBots }), clock, coalesceMs: 0 });
    const bridge = new HubIpcBridge({ hub, clock, onSuspended });
    const wc = new FakeWebContents(1);
    const win = new FakeWindow();
    bridge.attachWindow(wc.id, win);
    const nodes = bridge.subscribe(wc, { kind: "nodes.list" });
    const bots = bridge.subscribe(wc, { kind: "bots.list" });
    if (!nodes.ok || !bots.ok) throw new Error("subscribe failed");
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    let seq = 0;
    const change = async () => {
      hub.applyEvent({ type: "topics_changed", seq: ++seq, topics: ["node", "bots"] });
      await flush();
    };
    const counts = () => [listNodes.mock.calls.length, listBots.mock.calls.length];
    await flush();
    expect(counts()).toEqual([1, 1]);

    // A pane out of sight: only the visible view reloads.
    bridge.setPaused(wc.id, nodes.value.subId, true);
    await change();
    expect(counts()).toEqual([1, 2]);

    // The window hides: nothing does, and showing it leaves the hidden pane paused.
    win.hide();
    await change();
    await change();
    expect(counts()).toEqual([1, 2]);
    win.show();
    await flush();
    expect(counts()).toEqual([1, 3]);
    expect(onSuspended.mock.calls).toEqual([[1, true], [1, false]]);

    // The pane is shown while the window is hidden: it waits for the window.
    win.hide();
    bridge.setPaused(wc.id, nodes.value.subId, false);
    await flush();
    expect(counts()).toEqual([1, 3]);
    win.show();
    await flush();
    expect(counts()).toEqual([2, 3]);
  });

  it("validates sender frame and payloads through registerIpc", async () => {
    const rendererFile = "/app/out/renderer/index.html";
    const APP = { url: `file://${rendererFile}` };
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    const listeners = new Map<string, (e: never, ...a: unknown[]) => void>();
    const hub = new AxeDataHub({ transport: makeTransport() });
    const hubBridge = new HubIpcBridge({ hub });
    const drafts = new DraftStore(join(mkdtempSync(join(tmpdir(), "axe-hub-ipc-")), "drafts.json"));

    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: (c, fn) => void listeners.set(c, fn) },
      {
        bridge: { state: { principal: "owner", maxBlobBytes: 100 } } as unknown as ClientBridge,
        hub: hubBridge,
        drafts,
        profiles: { activator: { state: { activeId: "p1" } } } as unknown as ProfileDeps,
        app: { rendererFile },
        openExternal: async () => {},
      },
    );

    const wc = new FakeWebContents(7);
    const call = (ch: string, frame: unknown, ...args: unknown[]) =>
      handlers.get(ch)!({ senderFrame: frame, sender: wc } as never, ...args);

    // Untrusted frame -> 403
    expect(await call(CH.hubSubscribe, { url: "https://evil.example/" }, { kind: "chats.summary" })).toMatchObject({
      ok: false,
      status: 403,
    });
    // Invalid view -> 400
    expect(await call(CH.hubSubscribe, APP, { kind: "unknown" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.hubSubscribe, APP, { kind: "chat.messages", chatId: -1, limit: 50 })).toMatchObject({
      ok: false,
      status: 400,
    });
    // Invalid action -> 400
    expect(await call(CH.hubAction, APP, { type: "nope" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.hubResync, APP, "bad id with spaces")).toMatchObject({ ok: false, status: 400 });

    // Valid subscribe + resync
    const okSub = (await call(CH.hubSubscribe, APP, { kind: "chats.summary" })) as {
      ok: boolean;
      value: { subId: string };
    };
    expect(okSub.ok).toBe(true);
    const okResync = await call(CH.hubResync, APP, okSub.value.subId);
    expect(okResync).toMatchObject({ ok: true });

    // PR 2 views & actions validation: sealed form rejects plaintext secrets
    expect(await call(CH.hubSubscribe, APP, { kind: "bots.list" })).toMatchObject({ ok: true });
    expect(await call(CH.hubSubscribe, APP, { kind: "nodes.list" })).toMatchObject({ ok: true });
    expect(await call(CH.hubSubscribe, APP, { kind: "runtimes.list" })).toMatchObject({ ok: true });
    expect(await call(CH.hubSubscribe, APP, { kind: "form.detail", formId: "bad-id" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.hubSubscribe, APP, { kind: "node.stt", node: "bad node!" })).toMatchObject({ ok: false, status: 400 });
    expect(
      await call(CH.hubAction, APP, { type: "submitForm", formId: "a".repeat(32), sealed: "plaintext-secret-must-fail" }),
    ).toMatchObject({ ok: false, status: 400 });
  });

  it("routes updateChat hubAction end-to-end through validate.hubAction", async () => {
    const rendererFile = "/app/out/renderer/index.html";
    const APP = { url: `file://${rendererFile}` };
    const handlers = new Map<string, (e: never, ...a: unknown[]) => unknown>();
    const listeners = new Map<string, (e: never, ...a: unknown[]) => void>();
    const updateChat = vi.fn(async (chatId: number, body: { title?: string; bot_wake?: string; archived?: boolean }) => ({
      ok: true as const,
      value: {
        ...makeChat(chatId),
        kind: "thread" as const,
        parent_chat_id: 1,
        root_message_id: 10,
        title: body.title ?? `c${chatId}`,
        policy: { bot_wake: body.bot_wake ?? "all" },
        archived_at: body.archived ? "2026-12-20T00:00:00Z" : null,
      },
    }));
    const hub = new AxeDataHub({ transport: makeTransport({ updateChat }) });
    const hubBridge = new HubIpcBridge({ hub });
    const drafts = new DraftStore(join(mkdtempSync(join(tmpdir(), "axe-hub-ipc-")), "drafts.json"));

    registerIpc(
      { handle: (c, fn) => void handlers.set(c, fn), on: (c, fn) => void listeners.set(c, fn) },
      {
        bridge: { state: { principal: "owner", maxBlobBytes: 100 } } as unknown as ClientBridge,
        hub: hubBridge,
        drafts,
        profiles: { activator: { state: { activeId: "p1" } } } as unknown as ProfileDeps,
        app: { rendererFile },
        openExternal: async () => {},
      },
    );

    const wc = new FakeWebContents(8);
    const call = (ch: string, frame: unknown, ...args: unknown[]) =>
      handlers.get(ch)!({ senderFrame: frame, sender: wc } as never, ...args);

    // Archive thread
    const archived = await call(CH.hubAction, APP, { type: "updateChat", chatId: 11, body: { archived: true } });
    expect(archived).toMatchObject({ ok: true, value: { id: 11, archived_at: "2026-12-20T00:00:00Z" } });
    expect(updateChat).toHaveBeenCalledWith(11, { archived: true });

    // Rename thread (trimmed at IPC boundary)
    const renamed = await call(CH.hubAction, APP, { type: "updateChat", chatId: 11, body: { title: "  Renamed thread  " } });
    expect(renamed).toMatchObject({ ok: true, value: { id: 11, title: "Renamed thread" } });
    expect(updateChat).toHaveBeenCalledWith(11, { title: "Renamed thread" });

    // Invalid payloads rejected before reaching transport
    expect(await call(CH.hubAction, APP, { type: "updateChat", chatId: 11, body: "bad" })).toMatchObject({ ok: false, status: 400 });
    expect(await call(CH.hubAction, APP, { type: "updateChat", chatId: 11, body: { archived: "yes" } })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await call(CH.hubAction, APP, { type: "updateChat", chatId: 11, body: { title: "x".repeat(201) } })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(updateChat).toHaveBeenCalledTimes(2);
  });

  it("refreshes stale subscribed bots on window focus even when window was not hidden, and tracks hidden-window unread", async () => {
    const clock = new FakeClock();
    const listBots = vi.fn(async () => ({
      ok: true as const,
      value: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }],
    }));
    const listChats = vi.fn(async () => ({ ok: true as const, value: [makeChat(1)] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listBots, listChats }), clock, coalesceMs: 0 });
    const bridge = new HubIpcBridge({ hub, clock, flushMs: 0 });
    const wc = new FakeWebContents(5);
    const win = new FakeWindow();
    bridge.attachWindow(wc.id, win);

    // Main tray subscribes directly to chats.summary
    let trayUnread = 0;
    hub.subscribe({ kind: "chats.summary" }, () => {
      trayUnread = hub.getUnreadCount();
    });
    bridge.subscribe(wc, { kind: "bots.list" });
    bridge.subscribe(wc, { kind: "chats.summary" });
    await Promise.resolve();
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(1);

    // Focus while already visible & fresh -> skips fetch
    win.focus();
    expect(listBots).toHaveBeenCalledTimes(1);

    // Focus after BOTS_FRESH_MS (30s) while still visible -> refreshes bots
    clock.advance(30_001);
    win.focus();
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(2);

    // Hide window: unread message arrives -> Main tray updates live while renderer is suspended
    wc.sent = [];
    win.hide();
    hub.setViewing([]);
    hub.applyEvent({
      type: "message",
      chat_id: 1,
      message: {
        id: 77,
        chat_id: 1,
        sender: "bot:cos",
        kind: "text",
        text: "hi",
        at: "2026-12-17T00:01:00Z",
        attachments: [],
        refs: [],
        reply_to: null,
        edit_of: null,
        cause: null,
        hops: 0,
        client: "test",
        flags: {},
      },
    });
    expect(trayUnread).toBe(1);
    expect(wc.sent).toHaveLength(0);

    // Reopen window -> renderer receives fresh snapshot with unread: 1
    win.show();
    expect(wc.sent.some((p) => p.payload.kind === "snapshot" && p.payload.data.kind === "chats.summary" && p.payload.data.chats[0]?.unread === 1)).toBe(true);
  });
});
