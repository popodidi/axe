import { describe, expect, it, vi } from "vitest";
import type { Chat, ChatMessage, ChatPage, ResolvedRef, Result } from "@axe-os/api-types";
import {
  applyViewPatch,
  AxeDataHub,
  computePatch,
  DIFF_THRESHOLD,
  type AxeTransport,
  type HubClock,
  type ViewSnapshot,
} from "./index";

class FakeClock implements HubClock {
  time = 1_000_000;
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
  clearTimeout(handle: unknown) {
    this.timers.delete(handle as number);
  }
  advance(ms: number) {
    const target = this.time + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.timers.entries()) {
        if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) {
          next = entry;
        }
      }
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = next[1].at;
      next[1].fn();
    }
    this.time = target;
  }
}

function makeChat(id: number, extra: Partial<Chat> = {}): Chat {
  return {
    id,
    title: `bot-${id}`,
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
    status: "idle",
    parent_chat_id: null,
    root_message_id: null,
    ...extra,
  };
}

function makeMsg(id: number, chatId: number, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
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
    at: `2026-12-17T00:00:${String(id % 60).padStart(2, "0")}Z`,
    client: "test",
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeTransport(overrides: Partial<AxeTransport> = {}): AxeTransport {
  return {
    listChats: vi.fn(async () => ({ ok: true as const, value: [] })),
    pageChats: vi.fn(async () => ({ ok: true as const, value: { chats: [], next: null } })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    resolveRefs: vi.fn(async (refs: string[]) => ({
      ok: true as const,
      value: refs.map((ref) => ({ ref, found: true, title: `title-${ref}` })),
    })),
    sendMessage: vi.fn(async (m) => ({
      ok: true as const,
      value: makeMsg(999, m.chatId, m.text, { sender: "owner", reply_to: m.replyTo ?? null }),
    })),
    editMessage: vi.fn(async (chatId, msgId, body) => ({
      ok: true as const,
      value: makeMsg(msgId, chatId, "text" in body ? body.text : "", { flags: "delete" in body ? { deleted: true } : {} }),
    })),
    pressButton: vi.fn(async (chatId, _msgId, data) => ({
      ok: true as const,
      value: makeMsg(998, chatId, data, { sender: "owner", kind: "button" }),
    })),
    openThread: vi.fn(async (chatId, msgId) => ({
      ok: true as const,
      value: makeChat(500, { kind: "thread", parent_chat_id: chatId, root_message_id: msgId }),
    })),
    pairChat: vi.fn(async (bot) => ({ ok: true as const, value: makeChat(42, { title: bot }) })),
    markRead: vi.fn(async () => ({ ok: true as const, value: null })),
    ...overrides,
  };
}

describe("AxeDataHub", () => {
  it("shares normalized chats across chats.summary and chats.search atomically", async () => {
    const c1 = makeChat(1, { status: "idle", unread: 0 });
    const transport = makeTransport({
      listChats: vi.fn(async () => ({ ok: true as const, value: [c1] })),
      pageChats: vi.fn(async () => ({ ok: true as const, value: { chats: [c1], next: null } })),
    });
    const hub = new AxeDataHub({ transport });

    let summarySnap: ViewSnapshot | null = null as ViewSnapshot | null;
    let searchSnap: ViewSnapshot | null = null as ViewSnapshot | null;
    const s1 = hub.subscribe({ kind: "chats.summary" }, (snap) => {
      summarySnap = snap;
    });
    const s2 = hub.subscribe({ kind: "chats.search", q: "", limit: 50 }, (snap) => {
      searchSnap = snap;
    });
    await Promise.resolve();
    await Promise.resolve();

    hub.applyEvent({ type: "chat_changed", chat_id: 1, chat: { ...c1, status: "working", unread: 3 } });

    expect(summarySnap?.kind === "chats.summary" ? summarySnap.chats[0].status : null).toBe("working");
    expect(searchSnap?.kind === "chats.search" ? searchSnap.chats[0].status : null).toBe("working");
    expect(searchSnap?.kind === "chats.search" ? searchSnap.chats[0].unread : null).toBe(3);

    s1.unsubscribe();
    s2.unsubscribe();
  });

  it("never lets a stale REST response overwrite a newer WS delta", async () => {
    const restChats = deferred<Result<Chat[]>>();
    const restMsgs = deferred<Result<ChatMessage[]>>();
    const transport = makeTransport({
      listChats: vi.fn(() => restChats.promise),
      listMessages: vi.fn(() => restMsgs.promise),
    });
    const hub = new AxeDataHub({ transport });

    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});

    // Newer WS events arrive while REST is still in flight
    hub.applyEvent({ type: "chat_changed", chat_id: 1, chat: makeChat(1, { status: "working", unread: 5 }) });
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(10, 1, "live edited", { flags: { edited_at: "2026-12-17T00:01:00Z" } }) });

    // Stale REST returns older state
    restChats.resolve({ ok: true, value: [makeChat(1, { status: "idle", unread: 0 })] });
    restMsgs.resolve({ ok: true, value: [makeMsg(9, 1, "older"), makeMsg(10, 1, "stale text")] });
    await Promise.resolve();
    await Promise.resolve();

    expect(hub.getChat(1)?.status).toBe("working");
    // 5 from chat_changed + 1 from the incoming bot message while not viewing chat 1.
    expect(hub.getChat(1)?.unread).toBe(6);
    expect(hub.getMessages(1).map((m) => [m.id, m.text])).toEqual([
      [9, "older"],
      [10, "live edited"],
    ]);
  });

  it("drops late old-profile responses after atomic reset()", async () => {
    const oldReq = deferred<Result<Chat[]>>();
    const newReq = deferred<Result<Chat[]>>();
    let call = 0;
    const transport = makeTransport({
      listChats: vi.fn(() => (++call === 1 ? oldReq.promise : newReq.promise)),
    });
    const hub = new AxeDataHub({ transport });

    const seen: ViewSnapshot[] = [];
    hub.subscribe({ kind: "chats.summary" }, (snap) => seen.push(snap));

    // Switch profile: disconnect + reset
    hub.setConnected(false);
    hub.reset();
    expect(hub.getChats()).toEqual([]);

    // Old profile's REST reply lands late -> must be dropped
    oldReq.resolve({ ok: true, value: [makeChat(99, { title: "leaked-old-profile" })] });
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getChats()).toEqual([]);

    // Connect new profile -> loads new profile's chats
    hub.setConnected(true);
    newReq.resolve({ ok: true, value: [makeChat(2, { title: "new-profile" })] });
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getChats().map((c) => c.title)).toEqual(["new-profile"]);
  });

  it("coalesces burst touch() calls and respects freshness windows", async () => {
    const clock = new FakeClock();
    const listChats = vi.fn(async () => ({ ok: true as const, value: [makeChat(1)] }));
    const transport = makeTransport({ listChats });
    const hub = new AxeDataHub({
      transport,
      clock,
      freshMs: { chats: 30_000 },
      coalesceMs: 250,
    });

    hub.subscribe({ kind: "chats.summary" }, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(listChats).toHaveBeenCalledTimes(1);

    // Burst touches while fresh -> skipped
    hub.touch("chats");
    hub.touch("chats");
    clock.advance(250);
    await Promise.resolve();
    expect(listChats).toHaveBeenCalledTimes(1);

    // Force touch burst -> coalesced to ONE fetch
    hub.touch("chats", { force: true });
    clock.advance(100);
    hub.touch("chats", { force: true });
    clock.advance(250);
    await Promise.resolve();
    expect(listChats).toHaveBeenCalledTimes(2);

    // After freshMs elapses -> non-forced touch refetches once
    clock.advance(30_001);
    hub.touch("chats");
    clock.advance(250);
    await Promise.resolve();
    expect(listChats).toHaveBeenCalledTimes(3);
  });

  it("evicts unobserved slices after lingerMs but never evicts observed slices", async () => {
    const clock = new FakeClock();
    const transport = makeTransport({
      listMessages: vi.fn(async (chatId) => ({ ok: true as const, value: [makeMsg(chatId * 10, chatId, `m-${chatId}`)] })),
    });
    const hub = new AxeDataHub({ transport, clock, lingerMs: 30_000 });

    const s1 = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    const s2 = hub.subscribe({ kind: "chat.messages", chatId: 2, limit: 100 }, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.stats().messageSlices).toBe(2);
    expect(hub.stats().messages).toBe(2);

    // Unsubscribe chat 1 only
    s1.unsubscribe();
    clock.advance(29_999);
    expect(hub.stats().messageSlices).toBe(2);

    // Past lingerMs -> chat 1 evicted, chat 2 (still observed) stays
    clock.advance(1);
    expect(hub.stats().messageSlices).toBe(1);
    expect(hub.stats().messages).toBe(1);
    expect(hub.getMessages(2)).toHaveLength(1);
    expect(hub.getMessages(1)).toHaveLength(0);

    s2.unsubscribe();
  });

  it("keeps unread counts consistent with viewing set, markRead, and read_cursor_updated", async () => {
    const transport = makeTransport({
      listChats: vi.fn(async () => ({ ok: true as const, value: [makeChat(1, { unread: 0 }), makeChat(2, { unread: 0 })] })),
    });
    const hub = new AxeDataHub({ transport, principal: "owner" });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await Promise.resolve();
    await Promise.resolve();

    hub.setViewing([1]);
    // Message in viewed chat 1 -> unread stays 0
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(10, 1, "hi", { sender: "bot:b1" }) });
    // Message in non-viewed chat 2 -> unread increments to 1
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(11, 2, "ping", { sender: "bot:b2" }) });
    // Own message in chat 2 -> unread stays 1
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(12, 2, "me", { sender: "owner" }) });

    expect(hub.getChat(1)?.unread).toBe(0);
    expect(hub.getChat(2)?.unread).toBe(1);

    await hub.action({ type: "markRead", chatId: 2, seq: 12 });
    expect(hub.getChat(2)?.unread).toBe(0);

    // Another message arrives then cleared by WS read_cursor_updated
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(13, 2, "again", { sender: "bot:b2" }) });
    expect(hub.getChat(2)?.unread).toBe(1);
    hub.applyEvent({ type: "read_cursor_updated", chat_id: 2, principal: "owner", seq: 13 });
    expect(hub.getChat(2)?.unread).toBe(0);
  });

  it("handles first-message lazy thread creation and deduplicates WS echo", async () => {
    const rootMsg = makeMsg(10, 1, "root");
    const transport = makeTransport({
      listChats: vi.fn(async () => ({ ok: true as const, value: [makeChat(1)] })),
      listMessages: vi.fn(async (chatId) => ({ ok: true as const, value: chatId === 1 ? [rootMsg] : [] })),
      openThread: vi.fn(async (chatId, msgId) => ({
        ok: true as const,
        value: makeChat(50, { kind: "thread", parent_chat_id: chatId, root_message_id: msgId, last_message: null }),
      })),
      sendMessage: vi.fn(async (m) => ({
        ok: true as const,
        value: makeMsg(51, m.chatId, m.text, { sender: "owner" }),
      })),
    });
    const hub = new AxeDataHub({ transport });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    await Promise.resolve();
    await Promise.resolve();

    const t = await hub.action({ type: "openThread", chatId: 1, msgId: 10 });
    expect(t.ok && t.value.id).toBe(50);

    const sent = await hub.action({ type: "sendMessage", chatId: 50, text: "first reply", attachments: [], idempotencyKey: "k1" });
    expect(sent.ok).toBe(true);
    expect(hub.getMessages(50).map((m) => m.text)).toEqual(["first reply"]);
    expect(hub.getMessages(1)[0].thread?.reply_count).toBe(1);

    // WS echoes the exact same message -> must NOT double-count reply_count or duplicate message
    hub.applyEvent({
      type: "message",
      chat_id: 50,
      parent_chat_id: 1,
      root_message_id: 10,
      message: makeMsg(51, 50, "first reply", { sender: "owner" }),
    });
    expect(hub.getMessages(50)).toHaveLength(1);
    expect(hub.getMessages(1)[0].thread?.reply_count).toBe(1);
  });

  it("batches refs into one request and respects DIFF_THRESHOLD snapshot fallback", async () => {
    const clock = new FakeClock();
    const resolveRefs = vi.fn(async (refs: string[]) => ({
      ok: true as const,
      value: refs.map((ref): ResolvedRef => ({ ref, found: true, title: `T:${ref}` })),
    }));
    const hub = new AxeDataHub({ transport: makeTransport({ resolveRefs }), clock });

    hub.subscribe({ kind: "refs.batch", refs: ["task:1", "task:2"] }, () => {});
    hub.subscribe({ kind: "refs.batch", refs: ["task:2", "doc:a.md"] }, () => {});
    clock.advance(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(resolveRefs).toHaveBeenCalledTimes(1);
    expect(resolveRefs.mock.calls[0][0].sort()).toEqual(["doc:a.md", "task:1", "task:2"]);

    // Verify diff vs snapshot threshold
    const prev: ViewSnapshot = {
      kind: "chat.messages",
      chatId: 1,
      status: "ready",
      messages: [],
      hasMore: false,
      loadingOlder: false,
      error: null,
    };
    const smallNext: ViewSnapshot = { ...prev, messages: [makeMsg(1, 1, "a"), makeMsg(2, 1, "b")] };
    const smallPatch = computePatch("s1", 1, 2, prev, smallNext);
    expect(smallPatch.kind).toBe("diff");
    expect(applyViewPatch(prev, smallPatch)).toEqual(smallNext);

    const bigNext: ViewSnapshot = {
      ...prev,
      messages: Array.from({ length: DIFF_THRESHOLD + 5 }, (_, i) => makeMsg(i + 1, 1, `m${i}`)),
    };
    const bigPatch = computePatch("s1", 2, 3, prev, bigNext);
    expect(bigPatch.kind).toBe("snapshot");
    expect(applyViewPatch(prev, bigPatch)).toEqual(bigNext);
  });

  it("paginates chats.search and stops on page failure", async () => {
    const p1: ChatPage = { chats: [makeChat(1), makeChat(2)], next: "2@2026-12-17T00:00:00Z" };
    const pageChats = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, value: p1 })
      .mockResolvedValueOnce({ ok: false as const, status: 400, error: "bad cursor" });
    const hub = new AxeDataHub({ transport: makeTransport({ pageChats }) });

    let latest: ViewSnapshot | null = null as ViewSnapshot | null;
    hub.subscribe({ kind: "chats.search", q: "ops", limit: 2 }, (snap) => {
      latest = snap;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(latest?.kind === "chats.search" ? latest.chats.map((c) => c.id) : null).toEqual([1, 2]);

    const more = await hub.action({ type: "loadMoreChats", q: "ops", limit: 2 });
    expect(more.ok).toBe(false);
    expect(latest?.kind === "chats.search" ? latest.next : "nope").toBeNull();
    expect(latest?.kind === "chats.search" ? latest.error : null).toBe("bad cursor");
  });
});
