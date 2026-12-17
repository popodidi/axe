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
  });
});
