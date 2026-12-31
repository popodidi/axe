import { describe, expect, it, vi } from "vitest";
import type { Chat, ChatMessage, ChatPage, ResolvedRef, Result } from "@axe-os/api-types";
import {
  applyViewPatch,
  AxeDataHub,
  computePatch,
  DIFF_THRESHOLD,
  type BotsListSnapshot,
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
  it("finds a message far back while another load reads the same pages", async () => {
    const all = Array.from({ length: 60 }, (_, i) => makeMsg(i + 1, 1, `m${i + 1}`));
    const hub = new AxeDataHub({
      transport: makeTransport({
        listChats: vi.fn(async () => ({ ok: true as const, value: [makeChat(1)] })),
        listMessages: vi.fn(async (_chat, q) => ({ ok: true as const, value: all.filter((m) => q.before === undefined || m.id < q.before).slice(-(q.limit ?? 10)) })),
      }),
    });
    hub.setConnected(true);
    let shown: ViewSnapshot | null = null as ViewSnapshot | null;
    const view = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 10 }, (s) => (shown = s));
    await vi.waitFor(() => expect(shown?.status).toBe("ready"));
    const load = (targetId: number) => hub.action({ type: "loadMessagesUntil", chatId: 1, targetId, limit: 10 });
    expect(await Promise.all([load(35), load(5), load(99)])).toEqual([true, true, false].map((found) => ({ ok: true, value: { found } })));
    view.unsubscribe();
  });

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

  it("drops a message load that returns after its chat was removed", async () => {
    const restMsgs = deferred<Result<ChatMessage[]>>();
    const transport = makeTransport({ listMessages: vi.fn(() => restMsgs.promise) });
    const hub = new AxeDataHub({ transport });

    let snap: ViewSnapshot | null = null as ViewSnapshot | null;
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, (next) => {
      snap = next;
    });
    hub.applyEvent({ type: "message_updated", chat_id: 1, message: makeMsg(10, 1, "live edited") });
    hub.applyEvent({ type: "chat_removed", chat_id: 1 });

    // Requested before the edit and the removal.
    restMsgs.resolve({ ok: true, value: [makeMsg(10, 1, "stale text")] });
    await Promise.resolve();
    await Promise.resolve();

    expect(hub.getMessages(1)).toEqual([]);
    expect(snap?.kind === "chat.messages" ? snap.status : null).toBe("ready");
  });

  it("keeps a WS edit for a chat still loading when another slice's eviction prunes", async () => {
    const clock = new FakeClock();
    const restMsgs = deferred<Result<ChatMessage[]>>();
    const transport = makeTransport({
      listMessages: vi.fn((chatId: number) => (chatId === 3 ? restMsgs.promise : Promise.resolve({ ok: true as const, value: [] }))),
    });
    const hub = new AxeDataHub({ transport, clock, lingerMs: 30_000, coalesceMs: 0 });

    hub.subscribe({ kind: "chat.messages", chatId: 3, limit: 100 }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 2, limit: 100 }, () => {}).unsubscribe();
    hub.applyEvent({ type: "message_updated", chat_id: 3, message: makeMsg(103, 3, "edited") });
    // Chat 2's slice lingers out and prunes while chat 3's load is in flight.
    clock.advance(35_000);
    restMsgs.resolve({ ok: true, value: [makeMsg(103, 3, "seed")] });
    await Promise.resolve();
    await Promise.resolve();

    expect(hub.getMessages(3).map((m) => [m.id, m.text])).toEqual([[103, "edited"]]);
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
    expect(hub.getChat(1)?.unread).toBe(0);
    expect(hub.getChat(2)?.unread).toBe(1);

    // An own message, from another device, reads what came before it, as on the server.
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(12, 2, "me", { sender: "owner" }) });
    expect(hub.getChat(2)?.unread).toBe(0);
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(13, 2, "more", { sender: "bot:b2" }) });
    expect(hub.getChat(2)?.unread).toBe(1);

    await hub.action({ type: "markRead", chatId: 2, seq: 13 });
    expect(hub.getChat(2)?.unread).toBe(0);

    // Another message arrives then cleared by WS read_cursor_updated
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(14, 2, "again", { sender: "bot:b2" }) });
    expect(hub.getChat(2)?.unread).toBe(1);
    hub.applyEvent({ type: "read_cursor_updated", chat_id: 2, principal: "owner", seq: 14 });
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

  it("isolates chats.search caches by chatKind, deduplicates identical queries, and paginates with kind", async () => {
    const pageChats = vi.fn(async (q: { q?: string; kind?: string; cursor?: string; limit?: number }) => {
      if (q.kind === "direct") {
        if (!q.cursor) return { ok: true as const, value: { chats: [makeChat(1)], next: "1@2026-12-17T00:00:00Z" } };
        return { ok: true as const, value: { chats: [makeChat(2)], next: null } };
      }
      if (q.kind === "thread") {
        return { ok: true as const, value: { chats: [makeChat(3)], next: null } };
      }
      return { ok: true as const, value: { chats: [makeChat(1), makeChat(3)], next: null } };
    });
    const hub = new AxeDataHub({ transport: makeTransport({ pageChats }) });

    let allSnap: ViewSnapshot | null = null as ViewSnapshot | null;
    let botSnap1: ViewSnapshot | null = null as ViewSnapshot | null;
    let botSnap2: ViewSnapshot | null = null as ViewSnapshot | null;
    let threadSnap: ViewSnapshot | null = null as ViewSnapshot | null;
    hub.subscribe({ kind: "chats.search", q: "ops", limit: 10 }, (s) => (allSnap = s));
    hub.subscribe({ kind: "chats.search", q: "ops", chatKind: "direct", limit: 10 }, (s) => (botSnap1 = s));
    // Duplicate subscription to same canonical key should share one request.
    hub.subscribe({ kind: "chats.search", q: " ops ", chatKind: "direct", limit: 10 }, (s) => (botSnap2 = s));
    hub.subscribe({ kind: "chats.search", q: "ops", chatKind: "thread", limit: 10 }, (s) => (threadSnap = s));
    await Promise.resolve();
    await Promise.resolve();

    expect(pageChats).toHaveBeenCalledTimes(3);
    expect(allSnap?.kind === "chats.search" ? [allSnap.chatKind, allSnap.chats.map((c) => c.id)] : null).toEqual([null, [1, 3]]);
    expect(botSnap1?.kind === "chats.search" ? [botSnap1.chatKind, botSnap1.chats.map((c) => c.id)] : null).toEqual(["direct", [1]]);
    expect(botSnap2?.kind === "chats.search" ? [botSnap2.chatKind, botSnap2.chats.map((c) => c.id)] : null).toEqual(["direct", [1]]);
    expect(threadSnap?.kind === "chats.search" ? [threadSnap.chatKind, threadSnap.chats.map((c) => c.id)] : null).toEqual(["thread", [3]]);

    // Paginating direct keeps thread and unfiltered caches isolated.
    await hub.action({ type: "loadMoreChats", q: "ops", chatKind: "direct", limit: 10 });
    expect(botSnap1?.kind === "chats.search" ? botSnap1.chats.map((c) => c.id) : null).toEqual([1, 2]);
    expect(threadSnap?.kind === "chats.search" ? threadSnap.chats.map((c) => c.id) : null).toEqual([3]);
    expect(allSnap?.kind === "chats.search" ? allSnap.chats.map((c) => c.id) : null).toEqual([1, 3]);
    expect(pageChats).toHaveBeenLastCalledWith({ q: "ops", kind: "direct", cursor: "1@2026-12-17T00:00:00Z", limit: 10 });
  });

  it("says when this key may not read the bots, until it may, also through a patch", async () => {
    let ok = false;
    const listBots = vi.fn(async () =>
      ok ? ({ ok: true as const, value: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }] }) : ({ ok: false as const, status: 403, error: "owner lacks bot.read" }),
    );
    const hub = new AxeDataHub({ transport: makeTransport({ listBots }) });
    const views: BotsListSnapshot[] = [];
    hub.subscribe({ kind: "bots.list" }, (v) => void views.push(v));
    await vi.waitFor(() => expect(views.at(-1)).toMatchObject({ status: "error", refused: true, bots: [] }));
    const before = { ...views.at(-1)!, status: "loading" as const, refused: undefined };
    const patch = computePatch("s", 1, 2, before, views.at(-1)!);
    expect(applyViewPatch(before, patch)).toMatchObject({ refused: true });
    ok = true;
    hub.touch("bots", { force: true });
    await vi.waitFor(() => expect(views.at(-1)?.bots).toHaveLength(1));
    expect(views.at(-1)?.refused).toBeUndefined();
  });

  it("refreshes bots on external create/rename/archive, enforces freshness+debounce, and keeps cache on error", async () => {
    const clock = new FakeClock();
    let serverBots = [
      { name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null },
      { name: "ops", agent: "claude-1", state: "active", archived: false, live_run: null },
    ];
    let failNext = false;
    const listBots = vi.fn(async () =>
      failNext ? ({ ok: false as const, status: 503, error: "unavailable" }) : ({ ok: true as const, value: structuredClone(serverBots) }),
    );
    const hub = new AxeDataHub({ transport: makeTransport({ listBots }), clock, coalesceMs: 250 });

    let latest: ViewSnapshot | null = null as ViewSnapshot | null;
    hub.subscribe({ kind: "bots.list" }, (snap) => {
      latest = snap;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(1);
    expect(hub.getBots().map((b) => b.name)).toEqual(["cos", "ops"]);

    // Burst touches within freshness window skip fetch
    hub.touch("bots");
    hub.touch("bots");
    clock.advance(250);
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(1);

    // External create + rename (ops -> sre) + archive (cos)
    serverBots = [
      { name: "cos", agent: "claude-1", state: "paused", archived: true, live_run: null },
      { name: "sre", agent: "claude-1", state: "active", archived: false, live_run: null },
      { name: "late", agent: "claude-1", state: "active", archived: false, live_run: null },
    ];
    clock.advance(30_001);
    // Burst touches coalesce into ONE fetch
    hub.touch("bots");
    hub.touch("bots");
    clock.advance(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(2);
    expect(hub.getBots().map((b) => [b.name, b.archived])).toEqual([
      ["cos", true],
      ["sre", false],
      ["late", false],
    ]);
    expect(latest?.kind).toBe("bots.list");

    // Diff roundtrip for bots.list
    const prevBots: ViewSnapshot = {
      kind: "bots.list",
      status: "ready",
      bots: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }],
      error: null,
    };
    const nextBots = hub.snapshot({ kind: "bots.list" });
    const patch = computePatch("b1", 1, 2, prevBots, nextBots);
    expect(patch.kind).toBe("diff");
    expect(applyViewPatch(prevBots, patch)).toEqual(nextBots);

    // Background failure keeps cached list and retries on next touch
    failNext = true;
    clock.advance(30_001);
    hub.touch("bots");
    clock.advance(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getBots().map((b) => b.name)).toEqual(["cos", "sre", "late"]);

    failNext = false;
    serverBots.push({ name: "recovered", agent: "claude-1", state: "active", archived: false, live_run: null });
    hub.touch("bots");
    clock.advance(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getBots().map((b) => b.name)).toContain("recovered");
  });

  it("manages forms, nodes, runtimes, node.stt, stale REST vs WS form state, and profile reset isolation", async () => {
    const clock = new FakeClock();
    const formDef = deferred<{ ok: true; value: { state: string; error: string | null } | null }>();
    const nodesDef = deferred<{ ok: true; value: { name: string; state: string; connected: boolean }[] }>();
    const listNodes = vi
      .fn()
      .mockImplementationOnce(() => nodesDef.promise)
      .mockResolvedValue({ ok: true as const, value: [{ name: "new-node", state: "active", connected: true }] });
    const getRuntimes = vi.fn(async () => ({
      ok: true as const,
      value: { runtimes: [], harnesses: [{ harness: "claude", display: "Claude" }], not_installed: [], failed_logins: {}, clis: {} },
    }));
    const getForm = vi.fn().mockImplementationOnce(() => formDef.promise).mockResolvedValue({ ok: true as const, value: null });
    const submitForm = vi.fn(async () => ({ ok: true as const, value: { state: "delivered", error: null } }));
    const getNodeStt = vi.fn(async () => ({
      ok: true as const,
      value: { configured: null, active: "sensevoice-small", default: "sensevoice-small", models: [] },
    }));
    const setNodeStt = vi.fn(async (_n: string, model: string | null) => ({
      ok: true as const,
      value: { configured: model, active: model ?? "sensevoice-small", default: "sensevoice-small", models: [] },
    }));

    const hub = new AxeDataHub({
      transport: makeTransport({ listNodes, getRuntimes, getForm, submitForm, getNodeStt, setNodeStt }),
      clock,
      lingerMs: 5_000,
    });

    hub.subscribe({ kind: "form.detail", formId: "a".repeat(32) }, () => {});
    const sttSub = hub.subscribe({ kind: "node.stt", node: "mac" }, () => {});
    hub.subscribe({ kind: "nodes.list" }, () => {});
    hub.subscribe({ kind: "runtimes.list" }, () => {});

    // Newer WS message_updated marks form delivered before stale REST getForm resolves
    hub.applyEvent({
      type: "message_updated",
      chat_id: 1,
      message: makeMsg(10, 1, "", {
        flags: { form: { id: "a".repeat(32), link: "https://x/#f=a.b", purpose: "p", expires: "2026-12-18T00:00:00Z", state: "delivered" } },
      }),
    });
    expect(hub.getForm("a".repeat(32))).toEqual({ state: "delivered", error: null });

    // Stale REST resolves with "open" -> MUST NOT overwrite newer WS "delivered"
    formDef.resolve({ ok: true, value: { state: "open", error: null } });
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getForm("a".repeat(32))).toEqual({ state: "delivered", error: null });

    // Node STT mutation updates hub immediately
    const sttRes = await hub.action({ type: "setNodeStt", node: "mac", model: "whisper-small" });
    expect(sttRes.ok).toBe(true);
    expect(hub.getNodeStt("mac")?.active).toBe("whisper-small");

    // Unobserved node.stt evicts after lingerMs
    sttSub.unsubscribe();
    clock.advance(5_000);
    expect(hub.getNodeStt("mac")).toBeNull();

    // Profile reset drops late old-profile nodes response
    hub.reset();
    nodesDef.resolve({ ok: true, value: [{ name: "old-profile-node", state: "active", connected: true }] });
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.getNodes().map((n) => n.name)).toEqual(["new-node"]);
    expect(hub.getNodes().map((n) => n.name)).not.toContain("old-profile-node");

    // WS resync force-refreshes subscribed nodes & runtimes
    const nodesBefore = listNodes.mock.calls.length;
    const rtBefore = getRuntimes.mock.calls.length;
    hub.applyEvent({ type: "resync" });
    await Promise.resolve();
    expect(listNodes.mock.calls.length).toBeGreaterThan(nodesBefore);
    expect(getRuntimes.mock.calls.length).toBeGreaterThan(rtBefore);
  });

  it("computes Main unread count across writable chats only and resets cleanly", async () => {
    const listChats = vi.fn(async () => ({
      ok: true as const,
      value: [
        makeChat(1, { unread: 2 }),
        makeChat(2, { unread: 5, members: [{ principal: "bot:cos", role: "member", joined_at: "", left_at: null, read_seq: 0 }] }),
      ],
    }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats }), principal: "owner" });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await Promise.resolve();
    await Promise.resolve();

    // Chat 2 is read-only for owner -> excluded from unread count
    expect(hub.getUnreadCount()).toBe(2);

    // Incoming message while window is hidden increments unread
    hub.setViewing([]);
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(99, 1, "ping", { sender: "bot:cos" }) });
    expect(hub.getUnreadCount()).toBe(3);

    // Reading chat clears unread
    hub.applyEvent({ type: "read_cursor_updated", chat_id: 1, principal: "owner", seq: 99 });
    expect(hub.getUnreadCount()).toBe(0);

    // Reset clears unread
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(100, 1, "ping2", { sender: "bot:cos" }) });
    expect(hub.getUnreadCount()).toBe(1);
    hub.setConnected(false);
    hub.reset();
    expect(hub.getUnreadCount()).toBe(0);
  });

  it("routes topics_changed frames to subscribed slices, ignores unrelated topics, coalesces bursts, and resets seq on profile switch/resync", async () => {
    const clock = new FakeClock();
    const listBots = vi.fn(async () => ({
      ok: true as const,
      value: [{ name: "cos", agent: "claude-1", state: "active", archived: false, live_run: null }],
    }));
    const listNodes = vi.fn(async () => ({
      ok: true as const,
      value: [{ name: "mac", principal: "node:mac", state: "active", connected: true, last_seen: "now", stop_services: false, labels: [], bots: 1 }],
    }));
    const getRuntimes = vi.fn(async () => ({
      ok: true as const,
      value: { runtimes: [], harnesses: [], not_installed: [], failed_logins: {}, clis: {} },
    }));
    const getForm = vi.fn(async () => ({
      ok: true as const,
      value: { state: "open" as const, error: null },
    }));
    const getNodeStt = vi.fn(async () => ({
      ok: true as const,
      value: { configured: null, active: "default", default: "default", models: [] },
    }));
    const hub = new AxeDataHub({
      transport: makeTransport({ listBots, listNodes, getRuntimes, getForm, getNodeStt }),
      clock,
      coalesceMs: 250,
    });

    // Subscribe to bots, nodes, runtimes, form, and node.stt
    const sBots = hub.subscribe({ kind: "bots.list" }, () => {});
    const sNodes = hub.subscribe({ kind: "nodes.list" }, () => {});
    const sRt = hub.subscribe({ kind: "runtimes.list" }, () => {});
    const sForm = hub.subscribe({ kind: "form.detail", formId: "f1" }, () => {});
    const sStt = hub.subscribe({ kind: "node.stt", node: "mac" }, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(1);
    expect(listNodes).toHaveBeenCalledTimes(1);
    expect(getRuntimes).toHaveBeenCalledTimes(1);
    expect(getForm).toHaveBeenCalledTimes(1);
    expect(getNodeStt).toHaveBeenCalledTimes(1);

    // Unrelated topics trigger ZERO refetches
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks", "goals", "docs", "blobs", "services", "tunnels", "activity", "chats", "bot:7"] });
    clock.advance(500);
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(1);
    expect(listNodes).toHaveBeenCalledTimes(1);
    expect(getRuntimes).toHaveBeenCalledTimes(1);
    expect(getForm).toHaveBeenCalledTimes(1);
    expect(getNodeStt).toHaveBeenCalledTimes(1);

    // Burst of "bots" frames coalesces into ONE refetch
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["bots"] });
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["bots", "bot:1"] });
    clock.advance(250);
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(2);
    expect(listNodes).toHaveBeenCalledTimes(1);
    expect(getRuntimes).toHaveBeenCalledTimes(1);
    expect(getForm).toHaveBeenCalledTimes(1);
    expect(getNodeStt).toHaveBeenCalledTimes(1);

    // Duplicate/stale seq <= 3 is ignored
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["node", "runtimes", "forms"] });
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["*"] });
    clock.advance(500);
    await Promise.resolve();
    expect(listNodes).toHaveBeenCalledTimes(1);
    expect(getRuntimes).toHaveBeenCalledTimes(1);
    expect(getForm).toHaveBeenCalledTimes(1);

    // "node" refreshes nodes + node.stt only
    hub.applyEvent({ type: "topics_changed", seq: 4, topics: ["node"] });
    clock.advance(250);
    await Promise.resolve();
    expect(listNodes).toHaveBeenCalledTimes(2);
    expect(getNodeStt).toHaveBeenCalledTimes(2);
    expect(listBots).toHaveBeenCalledTimes(2);
    expect(getRuntimes).toHaveBeenCalledTimes(1);

    // "runtimes" and "forms" route only to their slices
    hub.applyEvent({ type: "topics_changed", seq: 5, topics: ["runtimes", "forms"] });
    clock.advance(250);
    await Promise.resolve();
    expect(getRuntimes).toHaveBeenCalledTimes(2);
    expect(getForm).toHaveBeenCalledTimes(2);
    expect(listBots).toHaveBeenCalledTimes(2);

    // Unsubscribed slice is NOT refetched even on wildcard "*"
    sRt.unsubscribe();
    hub.applyEvent({ type: "topics_changed", seq: 6, topics: ["*"] });
    clock.advance(1000); // within a second of the last read: at the pace
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(3);
    expect(listNodes).toHaveBeenCalledTimes(3);
    expect(getForm).toHaveBeenCalledTimes(3);
    expect(getNodeStt).toHaveBeenCalledTimes(3);
    expect(getRuntimes).toHaveBeenCalledTimes(2); // stayed 2 (unsubscribed)

    // Profile switch (reset) resets lastTopicSeq so seq=1 on new profile is accepted
    hub.setConnected(false);
    hub.reset();
    hub.setConnected(true);
    await Promise.resolve();
    await Promise.resolve();
    const botsAfterReset = listBots.mock.calls.length;
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["bots"] });
    clock.advance(250);
    await Promise.resolve();
    expect(listBots).toHaveBeenCalledTimes(botsAfterReset + 1);

    sBots.unsubscribe();
    sNodes.unsubscribe();
    sForm.unsubscribe();
    sStt.unsubscribe();
    hub.dispose();
  });

  it("search.resources caches with TTL, cancels via AbortSignal on reset, falls back on 404, and invalidates on topics_changed", async () => {
    const clock = new FakeClock();
    const signals: AbortSignal[] = [];
    let call = 0;
    const first = deferred<Result<import("@axe-os/api-types").SearchResponse>>();
    const okFacet = { status: "ok" as const, has_more: false, next_cursor: null, hint: null };
    const searchResources = vi.fn<NonNullable<AxeTransport["searchResources"]>>(
      async (q, signal) => {
        if (signal) signals.push(signal);
        call += 1;
        if (q.q === "ship" && call === 1) return first.promise;
        if (q.q === "old") {
          return {
            ok: false,
            error: "Not Found",
            status: 404,
          };
        }
        return {
          ok: true,
          value: {
            q: q.q ?? "",
            items: [
              {
                ref: "task:42",
                kind: "task",
                id: "42",
                title: "Ship mentions",
                subtitle: "open",
                owner: "bot:ops",
                updated_at: "2026-12-18T00:00:00Z",
                path_or_id: "42",
                archived: false,
                exact_id: false,
              },
            ],
            next_cursor: null,
            facets: {
              bot: okFacet,
              task: okFacet,
              doc: okFacet,
              blob: okFacet,
            },
          },
        };
      },
    );

    const transport = makeTransport({ searchResources });
    const hub = new AxeDataHub({ transport, clock });
    hub.setConnected(true);

    const seen: ViewSnapshot[] = [];
    const sub1 = hub.subscribe(
      { kind: "search.resources", q: "ship", kinds: ["task"], scope: "chat:1" },
      (s) => seen.push(s),
    );
    expect(searchResources).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Profile switch (reset) aborts in-flight search request and drops stale response.
    hub.reset();
    expect(signals[0]?.aborted).toBe(true);
    first.resolve({
      ok: true,
      value: {
        q: "ship",
        items: [],
        next_cursor: null,
        facets: {
          bot: okFacet,
          task: okFacet,
          doc: okFacet,
          blob: okFacet,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    sub1.unsubscribe();
    hub.setConnected(true);

    // Normal search populates snapshot and invalidates on topics_changed(["tasks"]).
    const beforeSub3 = searchResources.mock.calls.length;
    const seenOk: ViewSnapshot[] = [];
    const sub3 = hub.subscribe({ kind: "search.resources", q: "mentions" }, (s) => seenOk.push(s));
    await Promise.resolve();
    await Promise.resolve();
    expect(searchResources).toHaveBeenCalledTimes(beforeSub3 + 1);
    const lastOk = seenOk[seenOk.length - 1];
    expect(lastOk?.kind).toBe("search.resources");
    if (lastOk?.kind === "search.resources") {
      expect(lastOk.items[0]?.ref).toBe("task:42");
    }

    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    clock.advance(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(searchResources).toHaveBeenCalledTimes(beforeSub3 + 2);

    sub3.unsubscribe();
    hub.dispose();
  });

  it("search.resources paginates via loadMoreResources and deduplicates items across pages", async () => {
    const clock = new FakeClock();
    const searchResources = vi.fn(async (q: { q?: string; kinds?: string[]; cursor?: string }): Promise<Result<import("@axe-os/api-types").SearchResponse>> => {
      if (!q.cursor) {
        return {
          ok: true as const,
          value: {
            q: q.q ?? "",
            items: [
              { ref: "task:1", kind: "task" as const, id: "1", title: "Canary alpha", subtitle: "#1 · pending", path_or_id: "1", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:00:00Z" },
              { ref: "doc:a.md", kind: "doc" as const, id: "a.md", title: "Canary doc", subtitle: "", path_or_id: "a.md", owner: "", archived: false, updated_at: "2026-12-18T00:00:00Z" },
            ],
            next_cursor: null,
            facets: {
              task: { status: "ok" as const, has_more: true, next_cursor: "t-cur-1", hint: null },
              doc: { status: "ok" as const, has_more: false, next_cursor: null, hint: null },
              blob: { status: "ok" as const, has_more: false, next_cursor: null, hint: null },
            },
          },
        };
      }
      return {
        ok: true as const,
        value: {
          q: q.q ?? "",
          items: [
            // Duplicate of task:1 should be deduplicated; task:2 should be appended.
            { ref: "task:1", kind: "task" as const, id: "1", title: "Canary alpha", subtitle: "#1 · pending", path_or_id: "1", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:00:00Z" },
            { ref: "task:2", kind: "task" as const, id: "2", title: "Canary beta", subtitle: "#2 · done", path_or_id: "2", owner: "bot:cos", archived: false, updated_at: "2026-12-18T00:01:00Z" },
          ],
          next_cursor: null,
          facets: {
            task: { status: "ok" as const, has_more: false, next_cursor: null, hint: null },
          },
        },
      };
    });
    const transport: AxeTransport = {
      listChats: async () => ({ ok: true, value: [] }),
      pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
      listMessages: async () => ({ ok: true, value: [] }),
      resolveRefs: async () => ({ ok: true, value: [] }),
      listBots: async () => ({ ok: true, value: [] }),
      sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
      openThread: async () => ({ ok: false, status: 500, error: "unused" }),
      pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
      markRead: async () => ({ ok: true, value: null }),
      searchResources,
    };
    const hub = new AxeDataHub({ transport, clock });
    hub.setConnected(true);
    const seen: ViewSnapshot[] = [];
    const sub = hub.subscribe({ kind: "search.resources", q: "canary", kinds: ["task", "doc", "blob"] }, (s) => seen.push(s));
    await Promise.resolve();
    await Promise.resolve();

    const moreRes = await hub.action({ type: "loadMoreResources", q: "canary", kinds: ["task", "doc", "blob"] });
    expect(moreRes).toEqual({ ok: true, value: { loaded: 1, hasMore: false } });
    const last = seen[seen.length - 1];
    expect(last?.kind).toBe("search.resources");
    if (last?.kind === "search.resources") {
      expect(last.items.map((i) => i.ref)).toEqual(["task:1", "doc:a.md", "task:2"]);
      expect(last.loadingMore).toBe(false);
      expect(last.facets.task?.has_more).toBe(false);
    }

    sub.unsubscribe();
    hub.dispose();
  });

  it("scopes chat.threads by parent_chat_id, paginates, handles archived toggle, and updates unread rollups live", async () => {
    const parent = makeChat(3, {
      title: "ops-bot",
      kind: "direct",
      thread_summary: { total: 2, unread: 1, working: 0 },
    });
    const t1 = makeChat(31, {
      title: "Webhook spike",
      kind: "thread",
      parent_chat_id: 3,
      root_message_id: 100,
      last_message: 101,
      unread: 1,
      updated_at: "2026-12-18T09:00:00Z",
    });
    const t2 = makeChat(32, {
      title: "Older TLS rotation",
      kind: "thread",
      parent_chat_id: 3,
      root_message_id: 90,
      last_message: 91,
      unread: 0,
      updated_at: "2026-12-10T09:00:00Z",
    });
    const tArchived = makeChat(33, {
      title: "Archived webhook",
      kind: "thread",
      parent_chat_id: 3,
      root_message_id: 80,
      last_message: 81,
      archived_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    });

    const pageChats = vi.fn(async (q: { parent_chat_id?: number; kind?: string; q?: string; archived?: boolean; cursor?: string; limit?: number }) => {
      if (q.parent_chat_id === 3 && q.archived) {
        return { ok: true as const, value: { chats: [t1, t2, tArchived], next: null } };
      }
      if (q.parent_chat_id === 3 && !q.cursor) {
        return { ok: true as const, value: { chats: [t1], next: "31@2026-12-18T09:00:00Z" } };
      }
      if (q.parent_chat_id === 3 && q.cursor === "31@2026-12-18T09:00:00Z") {
        return { ok: true as const, value: { chats: [t2], next: null } };
      }
      return { ok: true as const, value: { chats: [], next: null } };
    });

    const hub = new AxeDataHub({
      transport: makeTransport({
        listChats: vi.fn(async () => ({ ok: true as const, value: [parent] })),
        pageChats,
      }),
    });

    const summarySub = hub.subscribe({ kind: "chats.summary" }, () => {});
    const threadSnaps: ViewSnapshot[] = [];
    const threadSub = hub.subscribe({ kind: "chat.threads", parentChatId: 3, limit: 1 }, (s) => threadSnaps.push(s));
    await Promise.resolve();
    await Promise.resolve();

    expect(pageChats).toHaveBeenCalledWith({ parent_chat_id: 3, kind: "thread", limit: 1 }, expect.any(AbortSignal));
    let cur = hub.snapshot({ kind: "chat.threads", parentChatId: 3, limit: 1 });
    expect(cur.chats.map((c) => c.id)).toEqual([31]);
    expect(cur.next).toBe("31@2026-12-18T09:00:00Z");

    // Load page 2 via loadMoreThreads -> old thread beyond first page arrives
    const moreRes = await hub.action({ type: "loadMoreThreads", parentChatId: 3, limit: 1 });
    expect(moreRes).toEqual({ ok: true, value: { loaded: 1, next: null } });
    cur = hub.snapshot({ kind: "chat.threads", parentChatId: 3, limit: 1 });
    expect(cur.chats.map((c) => c.id)).toEqual([31, 32]);

    // Archived view is cached separately
    const archSub = hub.subscribe({ kind: "chat.threads", parentChatId: 3, archived: true, limit: 50 }, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const archSnap = hub.snapshot({ kind: "chat.threads", parentChatId: 3, archived: true, limit: 50 });
    expect(archSnap.chats.map((c) => c.id)).toEqual([31, 32, 33]);

    // Live incoming message in thread t2 increments unread on t2 AND parent's thread_summary.unread
    hub.applyEvent({
      type: "message",
      chat_id: 32,
      parent_chat_id: 3,
      root_message_id: 90,
      message: makeMsg(201, 32, "New reply", { sender: "bot:ops-bot" }),
    });
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 3, limit: 1 }).chats.find((c) => c.id === 32)?.unread).toBe(1);
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 3)?.thread_summary?.unread).toBe(2);

    // read_cursor_updated on t1 clears t1 unread and decrements parent's thread_summary.unread
    hub.applyEvent({ type: "read_cursor_updated", chat_id: 31, principal: "owner", seq: 101 });
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 3, limit: 1 }).chats.find((c) => c.id === 31)?.unread).toBe(0);
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 3)?.thread_summary?.unread).toBe(1);

    // Live thread_created prepends to parent's thread slice
    const tNew = makeChat(34, {
      title: "Fresh incident",
      kind: "thread",
      parent_chat_id: 3,
      root_message_id: 110,
      last_message: 111,
      updated_at: "2026-12-18T10:00:00Z",
    });
    hub.applyEvent({ type: "thread_created", chat_id: 3, root_message_id: 110, thread: tNew });
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 3, limit: 1 }).chats[0]?.id).toBe(34);

    // Diff roundtrip works for chat.threads
    const beforeSnap = threadSnaps[threadSnaps.length - 2];
    const afterSnap = threadSnaps[threadSnaps.length - 1];
    const patch = computePatch("s1", 1, 2, beforeSnap, afterSnap);
    expect(applyViewPatch(beforeSnap, patch)).toEqual(afterSnap);

    archSub.unsubscribe();
    threadSub.unsubscribe();
    summarySub.unsubscribe();
    hub.dispose();
  });

  it("updateChat synchronizes title and archive state across summary, thread slices, search slices, parent rollup, and root message pill", async () => {
    const clock = new FakeClock();
    const direct = makeChat(1, {
      title: "cos",
      kind: "direct",
      thread_summary: { total: 1, unread: 1, working: 0 },
    });
    const thread = makeChat(11, {
      title: "Original thread",
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: 100,
      last_message: 101,
      unread: 1,
      updated_at: "2026-12-18T09:00:00Z",
    });
    const rootMsg = makeMsg(100, 1, "Kickoff", {
      thread: { chat_id: 11, reply_count: 1, last_at: "2026-12-18T09:00:00Z", unread: 1 },
    });

    const updateChat = vi.fn(async (chatId: number, body: { title?: string; archived?: boolean }) => {
      if (chatId !== 11) return { ok: false as const, status: 404, error: "not found" };
      if (body.title !== undefined) thread.title = body.title;
      if (body.archived === true) {
        thread.archived_at = "2026-12-18T10:00:00Z";
        thread.status = "archived";
      } else if (body.archived === false) {
        thread.archived_at = null;
        thread.status = "idle";
      }
      thread.updated_at = "2026-12-18T10:00:00Z";
      return { ok: true as const, value: structuredClone(thread) };
    });

    const transport = makeTransport({
      listChats: vi.fn(async () => ({ ok: true as const, value: [structuredClone(direct), structuredClone(thread)] })),
      listMessages: vi.fn(async (cid: number) => ({ ok: true as const, value: cid === 1 ? [structuredClone(rootMsg)] : [] })),
      pageChats: vi.fn(async (q) => {
        const list = [structuredClone(thread)].filter((t) => (q.archived ? true : !t.archived_at));
        return { ok: true as const, value: { chats: list, next: null } };
      }),
      updateChat,
    });

    const hub = new AxeDataHub({ transport, clock });
    hub.setConnected(true);

    const sSum = hub.subscribe({ kind: "chats.summary" }, () => {});
    const sThreads = hub.subscribe({ kind: "chat.threads", parentChatId: 1, limit: 10 }, () => {});
    const sSearch = hub.subscribe({ kind: "chats.search", q: "Renamed", chatKind: "thread", limit: 10 }, () => {});
    const sMsgs = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
    await Promise.resolve();
    await Promise.resolve();

    // Rename updates summary, thread slice, and matching search slice.
    const ren = await hub.action({ type: "updateChat", chatId: 11, body: { title: "Renamed topic" } });
    expect(ren.ok).toBe(true);
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 11)?.title).toBe("Renamed topic");
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats.find((c) => c.id === 11)?.title).toBe("Renamed topic");
    expect(hub.snapshot({ kind: "chats.search", q: "Renamed", chatKind: "thread", limit: 10 }).chats.some((c) => c.id === 11)).toBe(true);

    // A rename by someone else (a bot naming an untitled thread) arrives as a
    // chat_changed event and shows live, without a reload.
    hub.applyEvent({
      type: "chat_changed",
      chat_id: 11,
      chat: { ...structuredClone(thread), title: "Bot named topic" },
    });
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 11)?.title).toBe("Bot named topic");
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats.find((c) => c.id === 11)?.title).toBe("Bot named topic");
    thread.title = "Bot named topic";

    // Archive removes from non-archived thread slice, search slice, decrements parent summary, and clears root pill.
    const arch = await hub.action({ type: "updateChat", chatId: 11, body: { archived: true } });
    expect(arch.ok).toBe(true);
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats).toHaveLength(0);
    expect(hub.snapshot({ kind: "chats.search", q: "Renamed", chatKind: "thread", limit: 10 }).chats).toHaveLength(0);
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 1)?.thread_summary).toEqual({
      total: 0,
      unread: 0,
      working: 0,
    });
    expect(hub.snapshot({ kind: "chat.messages", chatId: 1, limit: 50 }).messages.find((m) => m.id === 100)?.thread).toBeNull();

    // Explicit unarchive restores thread slice, parent summary, and root pill.
    const unarch = await hub.action({ type: "updateChat", chatId: 11, body: { archived: false } });
    expect(unarch.ok).toBe(true);
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats.some((c) => c.id === 11)).toBe(true);
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 1)?.thread_summary?.total).toBe(1);
    expect(hub.snapshot({ kind: "chat.messages", chatId: 1, limit: 50 }).messages.find((m) => m.id === 100)?.thread?.chat_id).toBe(11);

    sSum.unsubscribe();
    sThreads.unsubscribe();
    sSearch.unsubscribe();
    sMsgs.unsubscribe();
    hub.dispose();
  });

  it("startThread atomically updates parent messages, thread list, parent thread_summary, and stays idempotent on live WS replay", async () => {
    const parent = makeChat(1, {
      title: "cos",
      kind: "direct",
      thread_summary: { total: 0, unread: 0, working: 0 },
    });
    const rootMsg = makeMsg(200, 1, "Investigate rollout", {
      thread: { chat_id: 21, reply_count: 0, last_at: null, unread: 0 },
    });
    const createdThread = makeChat(21, {
      title: "Investigate rollout",
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: 200,
      last_message: null,
      unread: 0,
    });
    const startThread = vi.fn(async () => ({
      ok: true as const,
      value: { message: rootMsg, thread: createdThread },
    }));
    const transport = makeTransport({
      listChats: async () => ({ ok: true as const, value: [parent] }),
      pageChats: async () => ({ ok: true as const, value: { chats: [], next: null } }),
      listMessages: async () => ({ ok: true as const, value: [] }),
      startThread,
    });
    const hub = new AxeDataHub({ transport, clock: new FakeClock() });
    hub.setConnected(true);

    const sSum = hub.subscribe({ kind: "chats.summary" }, () => {});
    const sThreads = hub.subscribe({ kind: "chat.threads", parentChatId: 1, limit: 10 }, () => {});
    const sMsgs = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
    await Promise.resolve();
    await Promise.resolve();

    const res = await hub.action({
      type: "startThread",
      chatId: 1,
      text: "Investigate rollout",
      attachments: [],
      idempotencyKey: "k-start-thread-1",
    });
    expect(res.ok).toBe(true);
    expect(startThread).toHaveBeenCalledTimes(1);

    // Coherently updated before WS arrives.
    const msgsSnap = hub.snapshot({ kind: "chat.messages", chatId: 1, limit: 50 });
    expect(msgsSnap.messages.map((m) => m.id)).toEqual([200]);
    expect(msgsSnap.messages[0]?.thread?.chat_id).toBe(21);
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats.map((c) => c.id)).toEqual([21]);
    // A thread counts from its first reply, as on the server.
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 1)?.thread_summary?.total).toBe(0);

    // Live WS frames arriving afterwards do not duplicate message, thread, or rollup count.
    hub.applyEvent({ type: "message", chat_id: 1, message: rootMsg });
    hub.applyEvent({ type: "thread_created", chat_id: 1, root_message_id: 200, thread: createdThread });
    expect(hub.snapshot({ kind: "chat.messages", chatId: 1, limit: 50 }).messages.map((m) => m.id)).toEqual([200]);
    expect(hub.snapshot({ kind: "chat.threads", parentChatId: 1, limit: 10 }).chats.map((c) => c.id)).toEqual([21]);
    // A thread counts from its first reply, as on the server.
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 1)?.thread_summary?.total).toBe(0);

    sSum.unsubscribe();
    sThreads.unsubscribe();
    sMsgs.unsubscribe();
    hub.dispose();
  });

  it("counts a thread once when a search finds it and its chat", async () => {
    let status = "idle";
    const rows = () => [
      makeChat(1, { thread_summary: { total: 2, unread: 0, working: status === "working" ? 1 : 0 } }),
      makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 100, last_message: 101, status }),
      makeChat(12, { kind: "thread", parent_chat_id: 1, root_message_id: 102, last_message: 103 }),
    ];
    const listChats = vi.fn(async () => ({ ok: true as const, value: rows() }));
    const pageChats = vi.fn(async () => ({ ok: true as const, value: { chats: rows(), next: null } }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats, pageChats }), clock: new FakeClock() });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await new Promise((r) => setImmediate(r));
    status = "working";
    hub.subscribe({ kind: "chats.search", q: "b", limit: 10 }, () => {});
    await new Promise((r) => setImmediate(r));
    expect(pageChats).toHaveBeenCalled();
    expect(hub.getChat(1)?.thread_summary?.working).toBe(1);
    hub.dispose();
  });

  it("stops reading when a page of threads is answered before the list", async () => {
    const clock = new FakeClock();
    const after = <T,>(ms: number, value: T) => new Promise<{ ok: true; value: T }>((r) => void clock.setTimeout(() => r({ ok: true, value }), ms));
    const listChats = vi.fn(() => after(100, [makeChat(1, { thread_summary: { total: 1, unread: 0, working: 0 } })]));
    const pageChats = vi.fn(() => after(30, { chats: [makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 100, last_message: 101 })], next: null }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats, pageChats }), clock });
    const run = async (ms: number) => {
      for (let i = 0; i < ms; i += 10) {
        clock.advance(10);
        await new Promise((r) => setImmediate(r));
      }
    };
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.threads", parentChatId: 1, limit: 10 }, () => {});
    await run(2_000);
    const before = listChats.mock.calls.length;
    hub.applyEvent({ type: "context_state_changed", context: "chat:1", state: "idle" } as never);
    await run(5_000);
    expect(before).toBeLessThanOrEqual(3);
    expect(listChats.mock.calls.length - before).toBeLessThanOrEqual(2);
    hub.dispose();
  });

  it("does not read a chat again for a reply to a message too far up to be shown", async () => {
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 5, last_message: 101 });
    const listMessages = vi.fn(async () => ({ ok: true as const, value: [makeMsg(100, 1, "newest")] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1), thread] }), listMessages }) });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 1 }, () => {});
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 5; i++) {
      hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 5, message: makeMsg(102 + i, 11, "reply") });
      await new Promise((r) => setImmediate(r));
    }
    expect(listMessages).toHaveBeenCalledTimes(1);
    hub.dispose();
  });

  it("counts a reply told late when its thread hangs from an older page", async () => {
    const at = (n: number) => `2026-12-17T00:00:${String(n).padStart(2, "0")}Z`;
    const mark = { chat_id: 11, reply_count: 1, last_at: at(10), unread: 0 };
    const all = [1, 2, 3, 4].map((id) => makeMsg(id, 1, `m${id}`, id === 1 ? { thread: { ...mark } } : {}));
    const listMessages = vi.fn(async (chatId: number, q: { before?: number; limit?: number }) => ({
      ok: true as const,
      value: chatId === 1 ? structuredClone(all.filter((m) => m.id < (q.before ?? Infinity)).slice(-(q.limit ?? 100))) : [],
    }));
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 1, last_message: 10 });
    const own = makeMsg(21, 11, "own", { sender: "owner", at: at(21) });
    const hub = new AxeDataHub({
      transport: makeTransport({
        listChats: async () => ({ ok: true as const, value: [makeChat(1), thread] }),
        listMessages,
        sendMessage: async () => ({ ok: true as const, value: own }),
      }),
    });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    await hub.action({ type: "loadOlderMessages", chatId: 1, limit: 2 });
    all[0]!.thread = { ...mark, reply_count: 3, last_at: at(21) };
    await hub.action({ type: "sendMessage", chatId: 11, text: "own", attachments: [], idempotencyKey: "k" });
    hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 1, message: makeMsg(20, 11, "bot", { at: at(20) }) });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1)[0]!.thread?.reply_count).toBe(3);
    hub.dispose();
  });

  it("counts replies told at one moment when their message is off the newest page", async () => {
    const all = [makeMsg(1, 1, "root")];
    const listMessages = vi.fn(async (chatId: number, q: { before?: number; limit?: number }) => ({
      ok: true as const,
      value: chatId === 1 ? structuredClone(all.filter((m) => m.id < (q.before ?? Infinity)).slice(-(q.limit ?? 100))) : [],
    }));
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 1 });
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1), thread] }), listMessages }) });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    const view = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    view.unsubscribe();
    // The server has all of it before the app is told.
    const at = "2026-12-17T00:00:20Z";
    all[0]!.thread = { chat_id: 11, reply_count: 3, last_at: at, unread: 3 };
    all.push(makeMsg(30, 1, "later"), makeMsg(31, 1, "later still"));
    for (const id of [20, 21, 22]) hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 1, message: makeMsg(id, 11, "reply", { at }) });
    for (const m of all.slice(1)) hub.applyEvent({ type: "message", chat_id: 1, message: m });
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).find((m) => m.id === 1)?.thread?.reply_count).toBe(3);
    hub.dispose();
  });

  it("keeps what was told since it was let back into a chat, and nothing from before a gap", async () => {
    const all = [1, 2].map((id) => makeMsg(id, 1, `m${id}`));
    const listMessages = vi.fn(async (_: number, q: { limit?: number }) => ({ ok: true as const, value: structuredClone(all.slice(-(q.limit ?? 100))) }));
    const chat = makeChat(1);
    const joined = (at: string) => ({ ...chat, members: chat.members.map((m) => ({ ...m, joined_at: at })) });
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [chat] }), listMessages }), clock: new FakeClock(), coalesceMs: 0 });
    hub.setPrincipal(chat.members[0]!.principal);
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    // Message 3 was said while it was out.
    all.push(...[3, 4, 5, 6].map((id) => makeMsg(id, 1, `m${id}`)));
    hub.applyEvent({ type: "chat_changed", chat: joined("2026-12-18T00:00:00Z") } as never);
    for (const m of all.slice(3)) hub.applyEvent({ type: "message", chat_id: 1, message: m });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([4, 5, 6]);
    hub.dispose();
  });

  it("reads a message again also when the connection is made anew meanwhile, and at once when the server is back", async () => {
    const clock = new FakeClock();
    const at = (n: number) => `2026-12-17T00:00:${n}Z`;
    const mark = { chat_id: 11, reply_count: 1, last_at: at(10), unread: 0 };
    const all = [1, 2, 3].map((id) => makeMsg(id, 1, `m${id}`, id === 1 ? { thread: mark } : {}));
    const listMessages = vi.fn(async (_: number, q: { before?: number; limit?: number }) => {
      const now = structuredClone(all.filter((m) => m.id < (q.before ?? Infinity)).slice(-(q.limit ?? 100)));
      await new Promise<void>((r) => void clock.setTimeout(r, 200));
      return { ok: true as const, value: now };
    });
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 1, last_message: 10 });
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1), thread] }), listMessages }), clock });
    const run = async (ms: number) => {
      for (let i = 0; i < ms; i += 50) {
        clock.advance(50);
        await new Promise((r) => setImmediate(r));
      }
    };
    const twice = (id: number) => {
      all[0]!.thread = { ...mark, reply_count: all[0]!.thread!.reply_count + 2, last_at: at(id + 1) };
      for (const n of [id + 1, id]) hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 1, message: makeMsg(n, 11, "r", { at: at(n) }) });
    };
    const count = () => hub.getMessages(1).find((m) => m.id === 1)?.thread?.reply_count;
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await run(500);
    const older = hub.action({ type: "loadOlderMessages", chatId: 1, limit: 2 });
    await run(500);
    await older;
    twice(20);
    await run(50);
    hub.applyEvent({ type: "resync" });
    await run(2_000);
    expect(count()).toBe(3);

    hub.setConnected(false);
    twice(30);
    await run(200_000);
    hub.setConnected(true);
    await run(1_000);
    expect(count()).toBe(5);
    hub.dispose();
  });

  it("asks for more threads again when that failed", async () => {
    const all = [11, 12].map((id) => makeChat(id, { kind: "thread", parent_chat_id: 1, root_message_id: id * 10, last_message: id * 10 + 1 }));
    let down = true;
    const pageChats = vi.fn(async (q: { cursor?: string }) => {
      if (!q.cursor) return { ok: true as const, value: { chats: all.slice(0, 1), next: "c" } };
      return down ? { ok: false as const, status: 500, error: "down" } : { ok: true as const, value: { chats: all.slice(1), next: null } };
    });
    const hub = new AxeDataHub({ transport: makeTransport({ pageChats }) });
    const spec = { kind: "chat.threads", parentChatId: 1, limit: 1 } as const;
    hub.subscribe(spec, () => {});
    await new Promise((r) => setImmediate(r));
    await hub.action({ type: "loadMoreThreads", parentChatId: 1, limit: 1 });
    expect(hub.snapshot(spec)).toMatchObject({ error: "down", next: "c" });
    down = false;
    await hub.action({ type: "loadMoreThreads", parentChatId: 1, limit: 1 });
    expect(hub.snapshot(spec)).toMatchObject({ error: null, next: null, chats: [{ id: 11 }, { id: 12 }] });
    hub.dispose();
  });

  it("does not take an older page that was asked for before it was let back in", async () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => makeMsg(id, 1, `m${id}`));
    const older = deferred<Result<ChatMessage[]>>();
    const listMessages = vi.fn(async (_: number, q: { before?: number; limit?: number }) =>
      q.before ? older.promise : { ok: true as const, value: structuredClone(all.slice(-(q.limit ?? 100))) },
    );
    const chat = makeChat(1);
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [chat] }), listMessages }) });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    const loading = hub.action({ type: "loadOlderMessages", chatId: 1, limit: 2 });
    all.push(...[9, 10, 11, 12].map((id) => makeMsg(id, 1, `m${id}`)));
    hub.applyEvent({ type: "chat_changed", chat: { ...chat, members: chat.members.map((m) => ({ ...m, joined_at: "2026-12-18T00:00:00Z" })) } } as never);
    older.resolve({ ok: true, value: all.slice(4, 6) });
    await loading;
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([11, 12]);
    hub.dispose();
  });

  it("keeps a message deleted that was deleted while older ones load, also after a clean-up", async () => {
    const all = [1, 2, 3, 4].map((id) => makeMsg(id, 1, `m${id}`));
    const older = deferred<Result<ChatMessage[]>>();
    const listMessages = vi.fn(async (_: number, q: { before?: number; limit?: number }) =>
      q.before ? older.promise : { ok: true as const, value: structuredClone(all.slice(-(q.limit ?? 100))) },
    );
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1)] }), listMessages }) });
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    const load = () => hub.action({ type: "loadOlderMessages", chatId: 1, limit: 2 });
    const loads = [load(), load()];
    // The page was read before this.
    const page = structuredClone(all.slice(0, 2));
    hub.applyEvent({ type: "message_deleted", chat_id: 1, message: makeMsg(2, 1, "", { flags: { deleted: true } }) } as never);
    hub.prune();
    older.resolve({ ok: true, value: page });
    const done = await Promise.all(loads);
    expect(hub.getMessages(1).map((m) => [m.id, m.text])).toEqual([
      [1, "m1"],
      [2, ""],
      [3, "m3"],
      [4, "m4"],
    ]);
    // Both have the same one.
    expect(done).toEqual(Array(2).fill({ ok: true, value: { loaded: 2, hasMore: true } }));
    expect(listMessages).toHaveBeenCalledTimes(2);
    hub.dispose();
  });

  it("finds an older message after it was let in again, while a load from before still waits", async () => {
    const all = [1, 2, 3, 4, 5, 6].map((id) => makeMsg(id, 1, `m${id}`));
    const page = (q: { before?: number; limit?: number }) => all.filter((m) => m.id < (q.before ?? Infinity)).slice(-(q.limit ?? 100));
    const stuck = deferred<Result<ChatMessage[]>>();
    let first = true;
    const listMessages = vi.fn(async (_: number, q: { before?: number; limit?: number }) => {
      if (!q.before || !first) return { ok: true as const, value: structuredClone(page(q)) };
      first = false;
      return stuck.promise;
    });
    const chat = makeChat(1);
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [chat] }), listMessages }) });
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    const before = hub.action({ type: "loadOlderMessages", chatId: 1, limit: 2 });
    hub.applyEvent({ type: "chat_removed", chat_id: 1 } as never);
    hub.applyEvent({ type: "chat_changed", chat } as never);
    await new Promise((r) => setImmediate(r));
    const found = hub.action({ type: "loadMessagesUntil", chatId: 1, targetId: 2, limit: 2 });
    stuck.resolve({ ok: true, value: page({ before: 5, limit: 2 }) });
    expect(await before).toEqual({ ok: true, value: { loaded: 0, hasMore: false } });
    expect(await found).toEqual({ ok: true, value: { found: true } });
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6]);
    hub.dispose();
  });

  it("shows the thread of a message when only the list told of it", async () => {
    const clock = new FakeClock();
    const root = makeMsg(5, 1, "root");
    const chats = [makeChat(1)];
    const page = async () => {
      const now = structuredClone(root);
      await new Promise<void>((r) => void clock.setTimeout(r, 200));
      return { ok: true as const, value: [now] };
    };
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: structuredClone(chats) }), listMessages: page }), clock });
    const run = async (ms: number) => {
      for (let i = 0; i < ms; i += 50) {
        clock.advance(50);
        await new Promise((r) => setImmediate(r));
      }
    };
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    await run(500);
    // They are let in to a thread, and the list says so before the live update.
    root.thread = { chat_id: 11, reply_count: 1, last_at: "2026-12-17T00:00:01Z", unread: 0 };
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 5, last_message: 6 });
    chats.push(thread);
    hub.applyEvent({ type: "context_state_changed", bot: "ada", chat_id: 1, context: "axe_chat:1" } as never);
    await run(1_000);
    hub.applyEvent({ type: "chat_changed", chat: thread } as never);
    await run(1_000);
    expect(hub.getMessages(1)[0]?.thread).toMatchObject({ chat_id: 11, reply_count: 1 });
    hub.dispose();
  });

  it("reads no message again at the first load, also when a live update comes before the list", async () => {
    const roots = [1, 2, 3].map((id) => makeMsg(id, 1, `m${id}`, { thread: { chat_id: id + 10, reply_count: 1, last_at: "2026-12-17T00:00:01Z", unread: 0 } }));
    const threads = roots.map((m) => makeChat(m.id + 10, { kind: "thread", parent_chat_id: 1, root_message_id: m.id, last_message: m.id + 20 }));
    const page = deferred<Result<ChatMessage[]>>();
    const listMessages = vi.fn(async () => page.promise);
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1), ...threads] }), listMessages }) });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    hub.applyEvent({ type: "chat_changed", chat: makeChat(2) } as never);
    await new Promise((r) => setImmediate(r));
    page.resolve({ ok: true, value: roots });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1)).toHaveLength(3);
    expect(listMessages).toHaveBeenCalledTimes(1);
    hub.dispose();
  });

  it("counts no late message of a thread that was archived while nobody told", async () => {
    const clock = new FakeClock();
    const summary = (total: number) => makeChat(1, { thread_summary: { total, unread: 0, working: 0 } });
    const mark = { chat_id: 11, reply_count: 0, last_at: null, unread: 0 };
    let chats = [summary(0), makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 5, last_message: null })];
    let root = makeMsg(5, 1, "root", { thread: mark });
    const hub = new AxeDataHub({
      transport: makeTransport({ listChats: async () => ({ ok: true as const, value: chats }), listMessages: async () => ({ ok: true as const, value: [root] }) }),
      clock,
    });
    const run = async () => {
      for (let i = 0; i < 20; i++) {
        clock.advance(100);
        await new Promise((r) => setImmediate(r));
      }
    };
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    await run();
    chats = [summary(0)];
    root = makeMsg(5, 1, "root");
    hub.applyEvent({ type: "resync" });
    await run();
    hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 5, message: makeMsg(7, 11, "late", { at: "2026-12-17T00:00:09Z" }) });
    await run();
    expect(hub.snapshot({ kind: "chats.summary" }).chats[0]?.thread_summary?.total).toBe(0);
    expect(hub.getMessages(1)[0]?.thread ?? null).toBeNull();
    hub.dispose();
  });

  it("takes no older thread count from a page that was asked for before a newer read", async () => {
    const mark = (n: number) => ({ chat_id: 11, reply_count: n, last_at: n > 1 ? "2026-12-17T00:00:09Z" : "2026-12-17T00:00:01Z", unread: 0 });
    let count = 1;
    let slow: ReturnType<typeof deferred<Result<ChatMessage[]>>> | null = null;
    const listMessages = vi.fn(async (_: number, q: { before?: number }) =>
      slow && q.before === undefined ? slow.promise : { ok: true as const, value: [makeMsg(5, 1, "root", { thread: mark(count) })] },
    );
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1)] }), listMessages }) });
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 100 }, () => {});
    await new Promise((r) => setImmediate(r));
    const page = (slow = deferred<Result<ChatMessage[]>>());
    hub.applyEvent({ type: "resync" });
    count = 3;
    // Told of one whose time is before the last it knows, it reads the count.
    hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 5, message: makeMsg(8, 11, "r", { at: "2026-12-17T00:00:00Z" }) });
    await new Promise((r) => setImmediate(r));
    slow = null;
    page.resolve({ ok: true, value: [makeMsg(5, 1, "root", { thread: mark(1) })] });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1)[0]?.thread?.reply_count).toBe(3);
    hub.dispose();
  });

  it("shows a new title when a list from before it came first", async () => {
    let title = "old";
    const renamed = deferred<Result<Chat>>();
    const clock = new FakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1, { title }), makeChat(2)] }), updateChat: () => renamed.promise }), clock });
    const run = async () => {
      for (let i = 0; i < 20; i++) {
        clock.advance(100);
        await new Promise((r) => setImmediate(r));
      }
    };
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await run();
    const rename = hub.action({ type: "updateChat", chatId: 1, body: { title: "new" } });
    hub.applyEvent({ type: "message", chat_id: 2, message: makeMsg(9, 2, "x") });
    hub.applyEvent({ type: "context_state_changed", bot: "ada", chat_id: 2, context: "axe_chat:2" } as never);
    await run();
    title = "new";
    renamed.resolve({ ok: true, value: makeChat(1, { title }) });
    await rename;
    await run();
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 1)?.title).toBe("new");
    hub.dispose();
  });

  it("takes no older chat from a list that was asked for before a newer page", async () => {
    const thread = (last_message: number | null) => makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 5, last_message, unread: last_message ? 1 : 0 });
    const slow = deferred<Result<Chat[]>>();
    const lists = [Promise.resolve({ ok: true as const, value: [makeChat(1)] }), slow.promise];
    const listChats = vi.fn(async () => (await (lists.shift() ?? new Promise<never>(() => {}))) as Result<Chat[]>);
    const pageChats = vi.fn(async () => ({ ok: true as const, value: { chats: [thread(6)], next: null } }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats, pageChats }) });
    const tick = () => new Promise((r) => setImmediate(r));
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await tick();
    hub.applyEvent({ type: "resync" });
    hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 5, message: makeMsg(6, 11, "r") });
    hub.subscribe({ kind: "chat.threads", parentChatId: 1, limit: 2 }, () => {});
    await tick();
    slow.resolve({ ok: true, value: [makeChat(1), thread(null)] });
    await tick();
    expect(hub.snapshot({ kind: "chats.summary" }).chats.find((c) => c.id === 11)?.last_message).toBe(6);
    hub.dispose();
  });

  it("shows no gap when the connection could not tell what was said before it", async () => {
    let all = [1, 2, 3, 4].map((id) => makeMsg(id, 1, `m${id}`));
    const listMessages = vi.fn(async (_: number, q: { limit?: number }) => ({ ok: true as const, value: structuredClone(all.slice(-(q.limit ?? 100))) }));
    const transport = makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1)] }), listMessages });
    const hub = new AxeDataHub({ transport });
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await new Promise((r) => setImmediate(r));
    all = [...all, ...[5, 6, 7, 8].map((id) => makeMsg(id, 1, `m${id}`))];
    hub.applyEvent({ type: "resync", gap: true });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([7, 8]);
    // With one on the page that it had, nothing is missing.
    all = [...all, makeMsg(9, 1, "m9")];
    hub.applyEvent({ type: "resync", gap: true });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([7, 8, 9]);
    // Not so with what they said meanwhile.
    all = [...all, ...[10, 11, 12].map((id) => makeMsg(id, 1, `m${id}`))];
    const sendMessage = async () => ({ ok: true as const, value: makeMsg(12, 1, "m12") });
    Object.assign(transport, { sendMessage });
    await hub.action({ type: "sendMessage", chatId: 1, text: "m12", attachments: [], idempotencyKey: "k" });
    hub.applyEvent({ type: "resync", gap: true });
    await new Promise((r) => setImmediate(r));
    expect(hub.getMessages(1).map((m) => m.id)).toEqual([11, 12]);
    hub.dispose();
  });

  it("asks for the list again when an answer comes after a list that was asked for later", async () => {
    let status: Chat["status"] = "queued";
    const paired = deferred<Result<Chat>>();
    const clock = new FakeClock();
    const listChats = vi.fn(async () => ({ ok: true as const, value: [makeChat(1, { status })] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats, pairChat: () => paired.promise }), clock });
    const run = async () => {
      for (let i = 0; i < 20; i++) {
        clock.advance(100);
        await new Promise((r) => setImmediate(r));
      }
    };
    const shown = () => hub.snapshot({ kind: "chats.summary" }).chats[0]?.status;
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await run();
    const pair = hub.action({ type: "pairChat", bot: "ada" });
    status = "working";
    hub.applyEvent({ type: "context_state_changed", bot: "ada", chat_id: 1, context: "axe_chat:1" } as never);
    await run();
    expect(shown()).toBe("working");
    paired.resolve({ ok: true, value: makeChat(1, { status: "queued" }) });
    await pair;
    await run();
    expect(shown()).toBe("working");
    expect(listChats).toHaveBeenCalledTimes(3);
    hub.dispose();
  });

  it("asks for the list again when a late update of a chat has no threads yet", async () => {
    const summary = (total: number) => makeChat(1, { thread_summary: { total, unread: 0, working: 0 } });
    const listChats = vi.fn(async () => ({ ok: true as const, value: [summary(1)] }));
    const clock = new FakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listChats }), clock });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    await new Promise((r) => setImmediate(r));
    hub.applyEvent({ type: "chat_changed", chat: summary(0) } as never);
    for (let i = 0; i < 20; i++) {
      clock.advance(100);
      await new Promise((r) => setImmediate(r));
    }
    expect(listChats).toHaveBeenCalledTimes(2);
    expect(hub.snapshot({ kind: "chats.summary" }).chats[0]?.thread_summary?.total).toBe(1);
    hub.dispose();
  });

  it("reads a message again when its thread is quiet, also after that failed once", async () => {
    const clock = new FakeClock();
    const at = (n: number) => new Date(Date.parse("2026-12-17T00:00:00Z") + n * 1000).toISOString();
    const root = makeMsg(1, 1, "root", { thread: { chat_id: 11, reply_count: 1, last_at: at(10), unread: 0 } });
    let down = false;
    let single = 0;
    const listMessages = vi.fn(async (_: number, q: { before?: number; limit?: number }) => {
      if (q.before) single++;
      const now = structuredClone(root);
      await new Promise<void>((r) => void clock.setTimeout(r, 200));
      return down && q.before ? { ok: false as const, status: 500, error: "down" } : { ok: true as const, value: [now] };
    });
    const thread = makeChat(11, { kind: "thread", parent_chat_id: 1, root_message_id: 1, last_message: 10 });
    const hub = new AxeDataHub({ transport: makeTransport({ listChats: async () => ({ ok: true as const, value: [makeChat(1), thread] }), listMessages }), clock });
    const run = async (ms: number) => {
      for (let i = 0; i < ms; i += 50) {
        clock.advance(50);
        await new Promise((r) => setImmediate(r));
      }
    };
    const reply = (id: number) => {
      root.thread = { ...root.thread!, reply_count: root.thread!.reply_count + 1, last_at: at(Math.max(id, 21)) };
      return () => hub.applyEvent({ type: "message", chat_id: 11, parent_chat_id: 1, root_message_id: 1, message: makeMsg(id, 11, "r", { at: at(id) }) });
    };
    const count = () => hub.getMessages(1)[0]!.thread?.reply_count;
    hub.subscribe({ kind: "chats.summary" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 2 }, () => {});
    await run(500);
    const [first, second] = [reply(20), reply(21)];
    second();
    first();
    for (let id = 22; id < 62; id++) {
      reply(id)();
      await run(100);
    }
    await run(2_000);
    expect(count()).toBe(43);
    expect(single).toBeLessThanOrEqual(3);

    down = true;
    const [third, fourth] = [reply(62), reply(63)];
    fourth();
    third();
    await run(5_000);
    expect(single).toBeLessThanOrEqual(7);
    expect(hub.snapshot({ kind: "chat.messages", chatId: 1, limit: 2 }).status).toBe("ready");
    down = false;
    await run(10_000);
    expect(count()).toBe(45);
    hub.dispose();
  });

  it("keeps a chat read when a list from before that comes later", async () => {
    const lists = [deferred<Result<Chat[]>>(), deferred<Result<Chat[]>>()];
    let n = 0;
    const listChats = vi.fn(() => lists[n++]?.promise ?? Promise.resolve({ ok: true as const, value: [makeChat(1, { last_message: 10 })] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listChats }), clock: new FakeClock(), coalesceMs: 0 });
    hub.subscribe({ kind: "chats.summary" }, () => {});
    lists[0]!.resolve({ ok: true, value: [makeChat(1)] });
    await new Promise((r) => setImmediate(r));
    hub.setViewing([1]);
    hub.applyEvent({ type: "message", chat_id: 1, message: makeMsg(10, 1, "hi") });
    hub.touch("chats", { force: true });
    await hub.action({ type: "markRead", chatId: 1, seq: 10 });
    lists[1]!.resolve({ ok: true, value: [makeChat(1, { last_message: 10, unread: 1 })] });
    await new Promise((r) => setImmediate(r));
    expect(hub.getChat(1)?.unread).toBe(0);
    hub.dispose();
  });
});

it("refreshes both panes and older placements after a comment write", async () => {
  let revision = "before";
  const hub = new AxeDataHub({ transport: {
    getDocComments: async () => ({ ok: true, value: { version: revision, comments: [] } }),
  } as unknown as AxeTransport });
  const seen = ["", "", ""];
  for (const [i, version] of [undefined, undefined, "old"].entries()) {
    hub.subscribe({ kind: "doc.comments", path: "guide.md", version }, (s) => {
      seen[i] = s.comments?.version ?? "";
    });
  }
  hub.setConnected(true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(seen).toEqual(["before", "before", "before"]);
  revision = "after";
  hub.refreshDocComments("guide.md");
  await new Promise((resolve) => setImmediate(resolve));
  expect(seen).toEqual(["after", "after", "after"]);
  hub.dispose();
});
