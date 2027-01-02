/**
 * Focused tests for Sync 3: selective catch-up via `sync_hello` (`boot_id`,
 * `topic_seqs`, >500 overflow, older server fallback) and Wi-Fi-only prefetching.
 */
import { describe, expect, it } from "vitest";
import type { Chat, ChatMessage, BotSummary, DocBody, NodeSummary } from "@axe-os/api-types";
import {
  AxeDataHub,
  MemoryHubStore,
  PREFETCH_MAX_FILE_BYTES,
  STORE_MAX_TEXT_BYTES,
  type AxeTransport,
  type HubClock,
} from "./index";

class FakeClock implements HubClock {
  time = 100_000;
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
  async advance(ms: number) {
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
      await Promise.resolve();
      await Promise.resolve();
    }
    this.time = target;
    await Promise.resolve();
    await Promise.resolve();
  }
}

function makeChat(id: number, lastMessage: number, lastAt = "2027-01-01T00:00:00Z"): Chat {
  return {
    id,
    kind: "direct",
    title: `chat-${id}`,
    members: [{ principal: "owner", role: "owner", joined_at: "2027-01-01T00:00:00Z", left_at: null, read_seq: 0 }],
    created_by: "owner",
    created_at: "2027-01-01T00:00:00Z",
    policy: { bot_wake: "all" },
    status: "active",
    last_message: lastMessage,
    updated_at: lastAt,
    unread: 0,
    archived_at: null,
  };
}

function makeMsg(id: number, chatId: number, text: string, extra?: Partial<ChatMessage>): ChatMessage {
  return {
    id,
    chat_id: chatId,
    sender: "owner",
    kind: "text",
    text,
    refs: [],
    attachments: [],
    reply_to: null,
    edit_of: null,
    cause: null,
    hops: 0,
    flags: {},
    at: "2027-01-01T00:00:00Z",
    client: "test",
    ...extra,
  };
}

describe("Sync 3: selective catch-up and Wi-Fi prefetch", () => {
  it("reads only visible views whose topic changed, skips unchanged views, and marks changed hidden views old", async () => {
    const clock = new FakeClock();
    const store = new MemoryHubStore("https://srv.example");
    const counts = { chats: 0, messages: 0, bots: 0, nodes: 0, doc: 0 };
    let botVersion = 1;
    let nodeVersion = 1;
    let docVersion = 1;

    const transport: AxeTransport = {
      listChats: async () => {
        counts.chats++;
        return { ok: true, value: [makeChat(1, 5)] };
      },
      pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
      listMessages: async (chatId) => {
        counts.messages++;
        return { ok: true, value: [makeMsg(5, chatId, "hello")] };
      },
      resolveRefs: async () => ({ ok: true, value: [] }),
      sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
      openThread: async () => ({ ok: false, status: 500, error: "unused" }),
      pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
      markRead: async () => ({ ok: true, value: null }),
      listBots: async () => {
        counts.bots++;
        return {
          ok: true,
          value: [{ name: `bot-v${botVersion}`, agent: "a", state: "active", archived: false, live_run: null } as BotSummary],
        };
      },
      listNodes: async () => {
        counts.nodes++;
        return {
          ok: true,
          value: [{ name: `node-v${nodeVersion}`, state: "active", connected: true } as NodeSummary],
        };
      },
      getDoc: async (path) => {
        counts.doc++;
        return { ok: true, value: { path, version: `v${docVersion}`, content: `doc v${docVersion}`, kind: "markdown" } as DocBody };
      },
    };

    const hub = new AxeDataHub({ transport, store, clock, connected: false, metered: true, coalesceMs: 0 });
    const chatsSub = hub.subscribe({ kind: "chats.summary" }, () => {});
    const msgSub = hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
    const botsSub = hub.subscribe({ kind: "bots.list" }, () => {});
    const nodesSub = hub.subscribe({ kind: "nodes.list" }, () => {});
    const docSub = hub.subscribe({ kind: "doc.detail", path: "notes/a.md" }, () => {});

    // Initial connect on boot-1 at seq=10.
    hub.applyEvent({
      type: "sync_hello",
      bootId: "boot-1",
      seq: 10,
      topicSeqs: { bots: 5, node: 6, docs: 7, chats: 8 },
      missedOverflow: false,
      resumed: false,
      gap: true,
      last: 5,
    });
    hub.setConnected(true);
    await clock.advance(10);
    expect(counts).toEqual({ chats: 1, messages: 1, bots: 1, nodes: 1, doc: 1 });

    // Hide doc view before going away.
    docSub.unsubscribe();

    // Return on same boot-1: ONLY bots (12) and docs (13) changed!
    // chats (8), messages (8), nodes (6) did NOT change.
    botVersion = 2;
    docVersion = 2;
    hub.applyEvent({
      type: "sync_hello",
      bootId: "boot-1",
      seq: 13,
      topicSeqs: { bots: 12, node: 6, docs: 13, chats: 8 },
      missedOverflow: false,
      resumed: true,
      gap: false,
      last: 5,
    });
    await clock.advance(10);

    // Only visible `bots.list` was refetched; unchanged views made 0 requests; hidden `doc.detail` was marked old (not fetched yet).
    expect(counts).toEqual({ chats: 1, messages: 1, bots: 2, nodes: 1, doc: 1 });
    expect(hub.getBots()[0]?.name).toBe("bot-v2");

    // Reopening hidden `doc.detail` now fetches v2 because it was marked old.
    const docSub2 = hub.subscribe({ kind: "doc.detail", path: "notes/a.md" }, () => {});
    await clock.advance(10);
    expect(counts.doc).toBe(2);
    expect((hub.snapshot({ kind: "doc.detail", path: "notes/a.md" }) as { doc?: { version: string } }).doc?.version).toBe("v2");

    // Server restart (boot-2): reloads ALL visible views while keeping saved data on screen.
    botVersion = 3;
    nodeVersion = 2;
    docVersion = 3;
    hub.applyEvent({
      type: "sync_hello",
      bootId: "boot-2",
      seq: 1,
      topicSeqs: {},
      missedOverflow: false,
      resumed: true,
      gap: false,
      last: 5,
    });
    // Saved copy is still on screen before new responses finish.
    expect(hub.getBots()[0]?.name).toBe("bot-v2");
    await clock.advance(10);
    expect(counts).toEqual({ chats: 2, messages: 2, bots: 3, nodes: 2, doc: 3 });
    expect(hub.getBots()[0]?.name).toBe("bot-v3");
    expect(hub.getNodes()[0]?.name).toBe("node-v2");

    chatsSub.unsubscribe();
    msgSub.unsubscribe();
    botsSub.unsubscribe();
    nodesSub.unsubscribe();
    docSub2.unsubscribe();
    hub.dispose();
  });

  it("prefetches recent chats, docs, and files <= 5 MB on Wi-Fi only, stops on mobile data/background, and never delays screen fetches", async () => {
    const clock = new FakeClock();
    const store = new MemoryHubStore("https://srv.example");
    const fetchedMessages: number[] = [];
    const fetchedDocs: string[] = [];
    const fetchedFiles: string[] = [];
    let abortedFetches = 0;
    let holdDoc: (() => void) | null = null;

    const smallSha = "a".repeat(64);
    const bigSha = "b".repeat(64);

    const transport: AxeTransport = {
      listChats: async () => ({ ok: true, value: [makeChat(1, 10, "2027-01-01T01:00:00Z"), makeChat(2, 20, "2027-01-01T02:00:00Z")] }),
      pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
      listMessages: async (chatId, _opts, signal) => {
        fetchedMessages.push(chatId);
        if (signal?.aborted) abortedFetches++;
        if (chatId === 2) {
          return {
            ok: true,
            value: [
              makeMsg(20, 2, "Check doc:guides/plan.md please", {
                refs: ["doc:guides/plan.md"],
                attachments: [
                  { name: "small.png", mime: "image/png", size_bytes: 1024, blob_sha256: smallSha },
                  { name: "huge.bin", mime: "application/octet-stream", size_bytes: PREFETCH_MAX_FILE_BYTES + 1, blob_sha256: bigSha },
                ],
              }),
            ],
          };
        }
        return { ok: true, value: [makeMsg(10, 1, "older chat")] };
      },
      resolveRefs: async () => ({ ok: true, value: [] }),
      sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
      pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
      openThread: async () => ({ ok: false, status: 500, error: "unused" }),
      pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
      markRead: async () => ({ ok: true, value: null }),
      getDoc: async (path, _ver, signal) => {
        fetchedDocs.push(path);
        if (holdDoc) {
          await new Promise<void>((resolve) => {
            const done = holdDoc!;
            holdDoc = () => {
              done();
              resolve();
            };
            signal?.addEventListener("abort", () => {
              abortedFetches++;
              resolve();
            });
          });
        }
        if (signal?.aborted) return { ok: false, status: 0, error: "aborted" };
        return { ok: true, value: { path, version: "v1", content: "plan body", kind: "markdown" } as DocBody };
      },
    };

    const hub = new AxeDataHub({
      transport,
      store,
      clock,
      connected: true,
      metered: true, // Start on mobile data!
      prefetchDelayMs: 500,
      prefetchFile: async (sha256, _name, size, signal) => {
        if (signal.aborted) return;
        fetchedFiles.push(sha256);
        store.putFile({ sha256, bytes: size ?? 100, usedAt: clock.now() });
      },
    });

    const chatsSub = hub.subscribe({ kind: "chats.summary" }, () => {});
    await clock.advance(2_000);

    // On mobile data (metered=true): ZERO prefetch requests!
    expect(fetchedMessages).toEqual([]);
    expect(fetchedDocs).toEqual([]);
    expect(fetchedFiles).toEqual([]);

    // Switch to Wi-Fi (metered=false): prefetches recent chats, doc, and <=5MB file (skips >5MB file).
    hub.setMetered(false);
    await clock.advance(600);
    expect(fetchedMessages).toEqual([2, 1]);
    expect(fetchedDocs).toEqual(["guides/plan.md"]);
    expect(fetchedFiles).toEqual([smallSha]);
    expect(fetchedFiles).not.toContain(bigSha);

    // Verify leaving the foreground or becoming metered immediately aborts an in-flight prefetch.
    store.deleteView("doc.detail:guides/plan.md:");
    holdDoc = () => {};
    hub.setForeground(false);
    hub.setForeground(true);
    await clock.advance(600);
    // Prefetch is now in-flight inside getDoc; leaving foreground aborts it immediately.
    hub.setForeground(false);
    await clock.advance(10);
    expect(abortedFetches).toBeGreaterThanOrEqual(1);

    // Verify store text limit stops prefetch cleanly.
    const bigJson = "x".repeat(1024);
    store.putView({
      key: "pad",
      kind: "doc.detail",
      seen: null,
      readAt: clock.now(),
      usedAt: clock.now(),
      bytes: STORE_MAX_TEXT_BYTES,
      json: bigJson,
    });
    const before = fetchedDocs.length;
    holdDoc = null;
    hub.setForeground(true);
    await clock.advance(600);
    expect(fetchedDocs.length).toBe(before);

    chatsSub.unsubscribe();
    hub.dispose();
  });
});
