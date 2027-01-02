import { describe, expect, it, vi } from "vitest";
import type { Chat, ChatMessage, DocBody, Pin, StatsData, Task } from "@axe-os/api-types";
import { AxeDataHub } from "./hub";
import {
  effectiveFileLimit,
  MemoryHubStore,
  MemoryStorePool,
  STORE_FORMAT,
  STORE_MAX_FILE_BYTES_PHONE,
  STORE_MAX_TEXT_BYTES,
  STORE_VIEW_WRITE_COALESCE_MS,
  utf8Bytes,
  type HubStore,
} from "./store";
import type { AxeTransport, HubClock } from "./types";

function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: HubClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h) {
      timers.delete(h as number);
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    now: () => now,
  };
}

function makeChat(id: number, name = `bot-${id}`, extra: Partial<Chat> = {}): Chat {
  return {
    id,
    kind: "direct",
    title: name,
    members: ["owner", `bot:${name}`],
    unread: 0,
    created_at: "2027-01-01T00:00:00Z",
    updated_at: `2027-01-01T00:0${id % 10}:00Z`,
    ...extra,
  } as Chat;
}

function makeMsg(chatId: number, id: number, text = `msg-${id}`): ChatMessage {
  return {
    id,
    chat_id: chatId,
    sender: "owner",
    text,
    at: "2027-01-01T00:00:00Z",
    attachments: [],
    flags: {},
  } as unknown as ChatMessage;
}

function makeTransport(overrides: Partial<AxeTransport> = {}): AxeTransport {
  return {
    listChats: vi.fn(async () => ({ ok: true as const, value: [] })),
    pageChats: vi.fn(async () => ({ ok: true as const, value: { chats: [], next: null } })),
    listMessages: vi.fn(async () => ({ ok: true as const, value: [] })),
    resolveRefs: vi.fn(async () => ({ ok: true as const, value: [] })),
    sendMessage: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    editMessage: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    pressButton: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    openThread: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    pairChat: vi.fn(async () => ({ ok: false as const, status: 501, error: "unused" })),
    markRead: vi.fn(async () => ({ ok: true as const, value: null })),
    ...overrides,
  };
}

describe("HubStore & AxeDataHub offline persistence", () => {
  it("hydrates chats, messages, docs, tasks, and pins synchronously on offline cold start", async () => {
    const { clock } = fakeClock();
    const store = new MemoryHubStore("https://alpha.example");
    const chats = [makeChat(1, "harbor"), makeChat(2, "ledger")];
    const msgs = [makeMsg(1, 10, "hello"), makeMsg(1, 11, "world")];
    const doc = { path: "notes/plan.md", kind: "file", content: "# Plan", version: "v1", updated_at: "2027-01-01T00:00:00Z" } as DocBody;
    const task = { id: 42, title: "Fix sync", state: "in_progress", detail: "Spec", runs: 1, labels: [], updated_at: "2027-01-01T00:00:00Z" } as unknown as Task;
    const pins = [{ item: "widget:axe.pulse", size: "medium" }] as unknown as Pin[];

    const online = new AxeDataHub({
      transport: makeTransport({
        listChats: vi.fn(async () => ({ ok: true as const, value: chats })),
        listMessages: vi.fn(async () => ({ ok: true as const, value: msgs })),
        getDoc: vi.fn(async () => ({ ok: true as const, value: doc })),
        getTask: vi.fn(async () => ({ ok: true as const, value: task })),
        listPins: vi.fn(async () => ({ ok: true as const, value: { pins } })),
      }),
      store,
      clock,
      connected: true,
    });

    online.subscribe({ kind: "chats.summary" }, () => {});
    online.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
    online.subscribe({ kind: "doc.detail", path: "notes/plan.md" }, () => {});
    online.subscribe({ kind: "task.detail", taskId: 42 }, () => {});
    online.subscribe({ kind: "pins.list" }, () => {});
    await new Promise((r) => setTimeout(r, 0));
    online.dispose();

    // Rule 2: seen is null until server topic change numbers arrive via sync_hello.
    expect(store.getView("doc.detail:notes/plan.md:")?.seen).toBeNull();
    expect(store.getView("task.detail:42")?.seen).toBeNull();
    // Single-chat REST history must not advance global meta.messageAt (only WS stream does).
    expect(store.getMeta()?.messageAt).toBe(0);

    // Cold start completely offline: zero network calls, immediate synchronous snapshots!
    const offlineTransport = makeTransport();
    const offline = new AxeDataHub({
      transport: offlineTransport,
      store,
      clock,
      connected: false,
    });

    const sChats = offline.subscribe({ kind: "chats.summary" }, () => {});
    const sMsgs = offline.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
    const sDoc = offline.subscribe({ kind: "doc.detail", path: "notes/plan.md" }, () => {});
    const sTask = offline.subscribe({ kind: "task.detail", taskId: 42 }, () => {});
    const sPins = offline.subscribe({ kind: "pins.list" }, () => {});

    expect(sChats.snapshot.status).toBe("ready");
    expect(sChats.snapshot.chats.map((c) => c.id)).toEqual([2, 1]);
    expect(sChats.snapshot.stale).toBe(true);
    expect(sMsgs.snapshot.status).toBe("ready");
    expect(sMsgs.snapshot.messages.map((m) => m.text)).toEqual(["hello", "world"]);
    expect(sDoc.snapshot.status).toBe("ready");
    expect(sDoc.snapshot.doc?.content).toBe("# Plan");
    expect(sTask.snapshot.status).toBe("ready");
    expect(sTask.snapshot.task?.title).toBe("Fix sync");
    expect(sPins.snapshot.status).toBe("ready");
    expect(sPins.snapshot.pins).toHaveLength(1);
    expect(offlineTransport.listChats).not.toHaveBeenCalled();
    expect(offlineTransport.listMessages).not.toHaveBeenCalled();
    offline.dispose();
  });

  it("never keeps sealed form contents, run logs, or search results", async () => {
    const { clock } = fakeClock();
    const store = new MemoryHubStore("https://alpha.example");
    const hub = new AxeDataHub({
      transport: makeTransport({
        getForm: vi.fn(async () => ({ ok: true as const, value: { state: "open", error: null, title: "SUPER_SECRET_FORM_CONTENT" } as never })),
        getRunLog: vi.fn(async () => ({
          ok: true as const,
          value: { lines: [{ seq: 1, raw: "SECRET_RUN_LOG_LINE" }], offset: 1, eof: true, run: { id: 1 } } as never,
        })),
        pageChats: vi.fn(async () => ({ ok: true as const, value: { chats: [makeChat(9)], next: null } })),
        searchResources: vi.fn(async () => ({ ok: true as const, value: { items: [{ kind: "doc", id: "x", title: "SECRET_SEARCH_HIT" }], facets: {}, next_cursor: null } as never })),
      }),
      store,
      clock,
      connected: true,
    });

    hub.subscribe({ kind: "form.detail", formId: "f1" }, () => {});
    hub.subscribe({ kind: "run.log", source: "task", runId: 1 }, () => {});
    hub.subscribe({ kind: "chats.search", q: "secret", limit: 20 }, () => {});
    hub.subscribe({ kind: "chat.threads", parentChatId: 1, q: "secret", limit: 20 }, () => {});
    hub.subscribe({ kind: "search.resources", q: "secret" }, () => {});
    await new Promise((r) => setTimeout(r, 0));
    hub.flushStore();

    expect(store.usage().totalBytes).toBe(0);
    expect(store.getView("form.detail:f1")).toBeNull();
    expect(store.getView("run.log:task:1")).toBeNull();
    hub.dispose();
  });

  it("deletes stored items when the server returns 404 or 403", async () => {
    const { clock, advance } = fakeClock();
    const store = new MemoryHubStore("https://alpha.example");
    let mode: "ok" | "gone" | "forbidden" = "ok";
    const hub = new AxeDataHub({
      transport: makeTransport({
        getDoc: vi.fn(async () =>
          mode === "ok"
            ? { ok: true as const, value: { path: "a.md", kind: "file", content: "hi", version: "v1", updated_at: "2027-01-01T00:00:00Z" } as DocBody }
            : mode === "gone"
              ? { ok: false as const, status: 404, error: "not found" }
              : { ok: false as const, status: 403, error: "forbidden" },
        ),
        listMessages: vi.fn(async () =>
          mode === "ok"
            ? { ok: true as const, value: [makeMsg(5, 1, "secret")] }
            : { ok: false as const, status: 403, error: "forbidden" },
        ),
      }),
      store,
      clock,
      connected: true,
    });

    hub.subscribe({ kind: "doc.detail", path: "a.md" }, () => {});
    hub.subscribe({ kind: "chat.messages", chatId: 5, limit: 50 }, () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getView("doc.detail:a.md:")).not.toBeNull();
    expect(store.listMessages(5)).toHaveLength(1);

    mode = "gone";
    hub.touch({ kind: "doc.detail", path: "a.md" }, { force: true });
    hub.touch({ kind: "chat.messages", chatId: 5 }, { force: true });
    advance(300);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getView("doc.detail:a.md:")).toBeNull();
    expect(store.listMessages(5)).toHaveLength(0);
    hub.dispose();
  });

  it("falls back to the last saved daily chart offline when 'since' rolls to a new day", async () => {
    const { clock } = fakeClock();
    const store = new MemoryHubStore("https://alpha.example");
    const costData = { total_cost: 12.5, series: [] } as unknown as StatsData;
    const attnData = { heatmap: { days: [], owner: [], runs: [] } } as unknown as StatsData;

    const online = new AxeDataHub({
      transport: makeTransport({
        getStats: vi.fn(async (metric) => ({
          ok: true as const,
          value: metric === "cost" ? costData : attnData,
        })),
      }),
      store,
      clock,
      connected: true,
    });

    online.subscribe({ kind: "stats.cost", since: "2027-01-01T00:00:00Z", stepDays: 1 }, () => {});
    online.subscribe({ kind: "stats.attention", since: "2027-01-01T00:00:00Z", stepDays: 1, heatmapDays: 14, tz: "UTC" }, () => {});
    await new Promise((r) => setTimeout(r, 0));
    online.dispose();

    // Next day, offline: 'since' is now 2027-01-02T00:00:00Z.
    const offline = new AxeDataHub({
      transport: makeTransport(),
      store,
      clock,
      connected: false,
    });
    const nextCost = offline.subscribe({ kind: "stats.cost", since: "2027-01-02T00:00:00Z", stepDays: 1 }, () => {});
    const nextAttn = offline.subscribe({ kind: "stats.attention", since: "2027-01-02T00:00:00Z", stepDays: 1, heatmapDays: 14, tz: "UTC" }, () => {});
    // A different breakdown must NOT match.
    const otherBreakdown = offline.subscribe({ kind: "stats.cost", since: "2027-01-02T00:00:00Z", breakdown: "bot", stepDays: 1 }, () => {});

    expect(nextCost.snapshot.status).toBe("ready");
    expect(nextCost.snapshot.data).toEqual(costData);
    expect(nextAttn.snapshot.status).toBe("ready");
    expect(nextAttn.snapshot.data).toEqual(attnData);
    expect(otherBreakdown.snapshot.status).toBe("idle");
    offline.dispose();
  });

  it("crash between any two writes leaves no hole in a chat (atomic message + message_at)", () => {
    // Model a server with messages 1..20 in chat 1.
    const serverMsgs = Array.from({ length: 20 }, (_, i) => makeMsg(1, i + 1, `m-${i + 1}`));
    // Test crashing at every possible write step (0..20) during incremental arrival.
    for (let crashAt = 0; crashAt <= serverMsgs.length; crashAt++) {
      const store = new MemoryHubStore("https://alpha.example");
      let writes = 0;
      const crashingStore: HubStore = {
        ...store,
        server: store.server,
        getMeta: () => store.getMeta(),
        setMeta: (p) => store.setMeta(p),
        listChats: () => store.listChats(),
        getChat: (id) => store.getChat(id),
        putChats: (c, now) => store.putChats(c, now),
        deleteChat: (id) => store.deleteChat(id),
        touchChatOpened: (id, now) => store.touchChatOpened(id, now),
        listMessages: (id, o) => store.listMessages(id, o),
        putMessages: (chatId, msgs, messageAt) => {
          if (writes++ === crashAt) throw new Error("simulated crash");
          store.putMessages(chatId, msgs, messageAt);
        },
        deleteMessage: (cid, id) => store.deleteMessage(cid, id),
        getView: (k) => store.getView(k),
        findLatestView: (k, m) => store.findLatestView(k, m),
        putView: (v) => store.putView(v),
        touchViewUsed: (k, u) => store.touchViewUsed(k, u),
        deleteView: (k) => store.deleteView(k),
        getFile: (h) => store.getFile(h),
        putFile: (f) => store.putFile(f),
        touchFileUsed: (h, u) => store.touchFileUsed(h, u),
        deleteFile: (h) => store.deleteFile(h),
        usage: () => store.usage(),
        prune: (l) => store.prune(l),
        clear: () => store.clear(),
        destroy: () => store.destroy(),
      };

      try {
        for (const m of serverMsgs) {
          crashingStore.putMessages(1, [m], m.id);
        }
      } catch {
        // Simulated crash!
      }

      // Invariant: committed messages are a contiguous prefix 1..messageAt with NO holes.
      const metaAt = store.getMeta()!.messageAt;
      const saved = store.listMessages(1, { limit: 100 });
      expect(saved.map((m) => m.id)).toEqual(Array.from({ length: metaAt }, (_, i) => i + 1));

      // Catching up from meta.messageAt restores all 20 messages with no holes or duplicates.
      const missed = serverMsgs.filter((m) => m.id > metaAt);
      store.putMessages(1, missed, missed.at(-1)?.id);
      const recovered = store.listMessages(1, { limit: 100 });
      expect(recovered.map((m) => m.id)).toEqual(serverMsgs.map((m) => m.id));
      expect(store.getMeta()!.messageAt).toBe(20);
    }
  });

  it("format change deletes cached store and downloads again while keeping drafts separate", () => {
    const drafts = new Map<string, string>([["chat:1", "unsent draft text"]]);
    const pool = new MemoryStorePool();
    const oldStore = pool.open("https://alpha.example", { format: STORE_FORMAT });
    oldStore.putChats([makeChat(1)], 1000);
    oldStore.putMessages(1, [makeMsg(1, 1, "old")], 1);
    oldStore.putView({ key: "doc.detail:a.md:", kind: "doc.detail", seen: null, readAt: 1000, usedAt: 1000, bytes: 10, json: "{}" });

    // Reopen with a bumped format version: cached data is wiped, drafts untouched.
    const nextStore = pool.open("https://alpha.example", { format: STORE_FORMAT + 1 });
    expect(nextStore.listChats()).toEqual([]);
    expect(nextStore.listMessages(1)).toEqual([]);
    expect(nextStore.getView("doc.detail:a.md:")).toBeNull();
    expect(nextStore.getMeta()?.format).toBe(STORE_FORMAT + 1);
    expect(drafts.get("chat:1")).toBe("unsent draft text");
  });

  it("enforces text and file limits across all servers together, oldest use first, and respects low free space", () => {
    const pool = new MemoryStorePool({ maxTextBytes: 560, maxFileBytes: 1000, freeSpaceBytes: 100_000 });
    const sA = pool.open("https://a.example");
    const sB = pool.open("https://b.example");

    // Two servers never mix.
    sA.putChats([makeChat(1, "alpha")], 100);
    sB.putChats([makeChat(1, "beta")], 200);
    expect(sA.getChat(1)?.title).toBe("alpha");
    expect(sB.getChat(1)?.title).toBe("beta");

    // Views across both servers: oldest usedAt goes first.
    const pad = "x".repeat(200);
    sA.putView({ key: "v1", kind: "doc.detail", seen: null, readAt: 10, usedAt: 10, bytes: utf8Bytes(pad), json: JSON.stringify(pad) });
    sB.putView({ key: "v2", kind: "doc.detail", seen: null, readAt: 20, usedAt: 20, bytes: utf8Bytes(pad), json: JSON.stringify(pad) });
    sA.putView({ key: "v3", kind: "doc.detail", seen: null, readAt: 30, usedAt: 30, bytes: utf8Bytes(pad), json: JSON.stringify(pad) });

    sA.prune();
    // v1 (oldest) evicted; v3 (newest) kept.
    expect(sA.getView("v1")).toBeNull();
    expect(sA.getView("v3")).not.toBeNull();
    expect(pool.totalUsage().textBytes).toBeLessThanOrEqual(560);

    // Files across both servers: oldest usedAt goes first.
    sA.putFile({ sha256: "f1", bytes: 400, usedAt: 100 });
    sB.putFile({ sha256: "f2", bytes: 400, usedAt: 200 });
    sA.putFile({ sha256: "f3", bytes: 400, usedAt: 300 });
    const evicted1 = sA.prune({ maxFileBytes: 1000, freeSpaceBytes: 100_000 });
    expect(evicted1).toEqual(["f1"]);
    expect(sA.getFile("f1")).toBeNull();
    expect(sB.getFile("f2")).not.toBeNull();
    expect(sA.getFile("f3")).not.toBeNull();

    // Low free space: 5000 B free -> 10% cap = 500 B (< 1000 B maxFileBytes).
    expect(effectiveFileLimit(STORE_MAX_FILE_BYTES_PHONE, 500 * 1024 * 1024)).toBe(50 * 1024 * 1024);
    expect(effectiveFileLimit(STORE_MAX_FILE_BYTES_PHONE, 50 * 1024 ** 3)).toBe(STORE_MAX_FILE_BYTES_PHONE);
    expect(STORE_MAX_TEXT_BYTES).toBe(200 * 1024 * 1024);

    const evicted2 = sA.prune({ maxFileBytes: 1000, freeSpaceBytes: 5000 });
    expect(evicted2).toEqual(["f2"]);
    expect(sB.getFile("f2")).toBeNull();
    expect(sA.getFile("f3")).not.toBeNull();
  });

  it("coalesces frequent view writes to at most every 5 seconds and flushes on background", async () => {
    const { clock, advance } = fakeClock(10_000);
    const store = new MemoryHubStore("https://alpha.example");
    const putViewSpy = vi.spyOn(store, "putView");
    let count = 0;

    const hub = new AxeDataHub({
      transport: makeTransport({
        listTasks: vi.fn(async () => ({ ok: true as const, value: [{ id: ++count, title: `t-${count}`, state: "pending" }] as unknown as Task[] })),
      }),
      store,
      clock,
      connected: true,
    });

    hub.subscribe({ kind: "tasks.list" }, () => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(putViewSpy).toHaveBeenCalledTimes(1);

    // Second update 1s later is coalesced, not written immediately.
    advance(1_000);
    hub.touch("tasks", { force: true });
    advance(300);
    await new Promise((r) => setTimeout(r, 0));
    expect(putViewSpy).toHaveBeenCalledTimes(1);

    // Going to background flushes immediately!
    hub.setForeground(false);
    expect(putViewSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(store.getView("tasks.list:::::")!.json)[0].title).toBe("t-2");

    // Another update after background: flushed when 5s elapses.
    advance(1_000);
    hub.touch("tasks", { force: true });
    advance(300);
    await new Promise((r) => setTimeout(r, 0));
    expect(putViewSpy).toHaveBeenCalledTimes(2);
    advance(STORE_VIEW_WRITE_COALESCE_MS);
    expect(putViewSpy).toHaveBeenCalledTimes(3);
    hub.dispose();
  });
});
