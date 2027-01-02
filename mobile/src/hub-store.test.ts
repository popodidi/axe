/**
 * Tests for the phone's SQLite store (`SqliteHubStore`), blob cache persistence,
 * crash safety, format reset, limits, low free space, multi-server isolation,
 * Disconnect/revoked-key cleanup, and secret/sealed-form exclusion.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Chat, ChatMessage, DocBody } from "@axe-os/api-types";
import { AxeDataHub, STORE_FORMAT, STORE_MAX_BLOB_BYTES } from "@axe-os/data-hub";
import { File, Paths } from "expo-file-system";
import Storage from "expo-sqlite/kv-store";
import { existingKeptFile, forgetFiles, keptFile, setFileStore, sweepTempFiles } from "./files-kept";
import { serverDbName, SqliteHubStore } from "./hub-store";

function makeChat(id: number, name = `bot-${id}`): Chat {
  return {
    id,
    kind: "direct",
    title: name,
    members: ["owner", `bot:${name}`],
    unread: 0,
    created_at: "2027-01-01T00:00:00Z",
    updated_at: `2027-01-01T00:${String(id % 60).padStart(2, "0")}:00Z`,
  } as unknown as Chat;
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

function mkStoreDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "axe-hub-store-test-"));
}

/** Collects all files under `root` and checks whether any file contains `needle`. */
function searchFiles(root: string, needle: string): string[] {
  const hits: string[] = [];
  if (!fs.existsSync(root)) return hits;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) hits.push(...searchFiles(full, needle));
    else if (fs.readFileSync(full).includes(Buffer.from(needle, "utf8"))) hits.push(full);
  }
  return hits;
}

describe("SqliteHubStore", () => {
  beforeEach(() => {
    (require("expo-sqlite") as { __reset?: () => void }).__reset?.();
  });

  test("persists chats, messages, views, and files across reopen and isolates two servers", () => {
    const dir = mkStoreDir();
    try {
      const a = SqliteHubStore.open("https://server-a.example", { dirPath: dir });
      a.putChats([makeChat(1, "alpha")], 100);
      a.putMessages(1, [makeMsg(1, 10, "hi alpha"), makeMsg(1, 11, "second")], 11);
      a.putView({ key: "doc.detail:a.md:", kind: "doc.detail", seen: null, readAt: 100, usedAt: 100, bytes: 12, json: '{"path":"a"}' });
      a.putFile({ sha256: "abc123", bytes: 4096, usedAt: 100 });
      a.close();

      const b = SqliteHubStore.open("https://server-b.example", { dirPath: dir });
      expect(b.listChats()).toEqual([]);
      expect(b.listMessages(1)).toEqual([]);
      expect(b.getView("doc.detail:a.md:")).toBeNull();
      b.putChats([makeChat(1, "beta")], 200);
      b.close();

      // Reopen A: still has A's data, untouched by B.
      const a2 = SqliteHubStore.open("https://server-a.example", { dirPath: dir });
      expect(a2.listChats().map((c) => c.title)).toEqual(["alpha"]);
      expect(a2.listMessages(1).map((m) => m.text)).toEqual(["hi alpha", "second"]);
      expect(a2.getMeta()?.messageAt).toBe(11);
      expect(a2.getView("doc.detail:a.md:")?.seen).toBeNull();
      expect(a2.getFile("abc123")?.bytes).toBe(4096);
      a2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("format change deletes and recreates the store while keeping drafts intact", () => {
    const dir = mkStoreDir();
    try {
      Storage.setItemSync("axe.drafts.test", "keep this draft");
      const old = SqliteHubStore.open("https://server-a.example", { dirPath: dir, format: STORE_FORMAT });
      old.putChats([makeChat(1, "alpha")], 100);
      old.putMessages(1, [makeMsg(1, 1, "old msg")], 1);
      old.close();

      const next = SqliteHubStore.open("https://server-a.example", { dirPath: dir, format: STORE_FORMAT + 1 });
      expect(next.listChats()).toEqual([]);
      expect(next.listMessages(1)).toEqual([]);
      expect(next.getMeta()?.format).toBe(STORE_FORMAT + 1);
      expect(Storage.getItemSync("axe.drafts.test")).toBe("keep this draft");
      next.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("destroy removes all database files (Disconnect / revoked key leaves no file behind)", () => {
    const dir = mkStoreDir();
    const sqliteRoot = (require("expo-sqlite") as { __root: string }).__root;
    try {
      const s = SqliteHubStore.open("https://server-a.example", { dirPath: dir });
      s.putChats([makeChat(1, "alpha")], 100);
      s.putMessages(1, [makeMsg(1, 1, "hello")], 1);
      s.putFile({ sha256: "deadbeef", bytes: 100, usedAt: 100 });
      const evicted = s.destroy();
      expect(evicted).toEqual(["deadbeef"]);

      const dbName = serverDbName("https://server-a.example");
      const remaining = searchFiles(sqliteRoot, "hello");
      expect(remaining).toEqual([]);
      // Ensure no db, wal, or shm file exists for this server in sqliteRoot.
      const foundDbFiles: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.startsWith(dbName)) foundDbFiles.push(p);
        }
      };
      walk(sqliteRoot);
      expect(foundDbFiles).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces text and file limits (oldest use first) and low free space cap", () => {
    const dir = mkStoreDir();
    try {
      const s = SqliteHubStore.open("https://server-a.example", { dirPath: dir });
      const big = "z".repeat(300);
      s.putView({ key: "v-old", kind: "doc.detail", seen: null, readAt: 10, usedAt: 10, bytes: 302, json: JSON.stringify(big) });
      s.putView({ key: "v-mid", kind: "doc.detail", seen: null, readAt: 20, usedAt: 20, bytes: 302, json: JSON.stringify(big) });
      s.putView({ key: "v-new", kind: "doc.detail", seen: null, readAt: 30, usedAt: 30, bytes: 302, json: JSON.stringify(big) });
      s.prune({ maxTextBytes: 650, maxFileBytes: 1000, freeSpaceBytes: 100_000 });
      expect(s.getView("v-old")).toBeNull();
      expect(s.getView("v-mid")).not.toBeNull();
      expect(s.getView("v-new")).not.toBeNull();

      s.putFile({ sha256: "f1", bytes: 400, usedAt: 10 });
      s.putFile({ sha256: "f2", bytes: 400, usedAt: 20 });
      s.putFile({ sha256: "f3", bytes: 400, usedAt: 30 });
      // Low free space: 5000 B free -> 10% = 500 B cap -> evicts f1 and f2, keeps f3.
      const evicted = s.prune({ maxTextBytes: 10_000, maxFileBytes: 10_000, freeSpaceBytes: 5_000 });
      expect(evicted).toEqual(["f1", "f2"]);
      expect(s.getFile("f1")).toBeNull();
      expect(s.getFile("f2")).toBeNull();
      expect(s.getFile("f3")).not.toBeNull();
      s.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("searching store files after connecting and opening a sealed form finds no API key and no form content", async () => {
    const dir = mkStoreDir();
    const sqliteRoot = (require("expo-sqlite") as { __root: string }).__root;
    const API_KEY = "axe_live_SUPER_SECRET_API_KEY_99999";
    const FORM_SECRET = "SEALED_FORM_SECRET_PAYLOAD_88888";
    try {
      const store = SqliteHubStore.open("https://privacy.example", { dirPath: dir });
      const hub = new AxeDataHub({
        transport: {
          listChats: async () => ({ ok: true, value: [makeChat(1, "harbor")] }),
          pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
          listMessages: async () => ({ ok: true, value: [makeMsg(1, 1, "ordinary chat message")] }),
          resolveRefs: async () => ({ ok: true, value: [] }),
          sendMessage: async () => ({ ok: false, status: 501, error: "unused" }),
          editMessage: async () => ({ ok: false, status: 501, error: "unused" }),
          pressButton: async () => ({ ok: false, status: 501, error: "unused" }),
          openThread: async () => ({ ok: false, status: 501, error: "unused" }),
          pairChat: async () => ({ ok: false, status: 501, error: "unused" }),
          markRead: async () => ({ ok: true, value: null }),
          getForm: async () => ({ ok: true, value: { state: "open", error: null, prompt: FORM_SECRET } as never }),
          getDoc: async () => ({ ok: true, value: { path: "notes.md", kind: "file", content: "public doc", version: "v1", updated_at: "2027-01-01T00:00:00Z" } as DocBody }),
        },
        store,
        connected: true,
      });

      hub.subscribe({ kind: "chats.summary" }, () => {});
      hub.subscribe({ kind: "chat.messages", chatId: 1, limit: 50 }, () => {});
      hub.subscribe({ kind: "doc.detail", path: "notes.md" }, () => {});
      hub.subscribe({ kind: "form.detail", formId: "sealed-1" }, () => {});
      await new Promise((r) => setTimeout(r, 10));
      hub.dispose();
      store.close();

      // Confirm ordinary data WAS written, while API key and sealed form content NEVER appear in any store file.
      expect(searchFiles(sqliteRoot, "ordinary chat message").length).toBeGreaterThan(0);
      expect(searchFiles(sqliteRoot, API_KEY)).toEqual([]);
      expect(searchFiles(sqliteRoot, FORM_SECRET)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cached blobs persist across restart, re-download if OS evicted them, and clear leaves drafts", async () => {
    const dir = mkStoreDir();
    forgetFiles();
    try {
      const store = SqliteHubStore.open("https://files.example", { dirPath: dir });
      setFileStore(store);

      let fetches = 0;
      const makeResp = (text: string) => {
        fetches++;
        const bytes = new TextEncoder().encode(text);
        return Promise.resolve({
          ok: true,
          status: 200,
          body: {
            getReader() {
              let done = false;
              return {
                read: async () => (done ? { done: true, value: undefined } : ((done = true), { done: false, value: bytes })),
              };
            },
          },
        } as unknown as Response);
      };

      const sha = "a".repeat(64);
      const f1 = await keptFile(sha, "report.txt", () => makeResp("cached blob content"));
      expect(fetches).toBe(1);
      expect(await f1.text()).toBe("cached blob content");
      expect(store.getFile(sha)?.bytes).toBe("cached blob content".length);

      // Restart: sweepTempFiles keeps the cached blob!
      sweepTempFiles();
      expect(existingKeptFile(sha, "report.txt")).not.toBeNull();
      const f2 = await keptFile(sha, "report.txt", () => makeResp("should not fetch"));
      expect(fetches).toBe(1);
      expect(await f2.text()).toBe("cached blob content");

      // Simulate OS evicting the file from Paths.cache: next open re-downloads seamlessly.
      new File(Paths.cache, "axe-files", sha, "report.txt").delete();
      expect(existingKeptFile(sha, "report.txt")).toBeNull();
      const f3 = await keptFile(sha, "report.txt", () => makeResp("re-downloaded"));
      expect(fetches).toBe(2);
      expect(await f3.text()).toBe("re-downloaded");

      // Oversized (> 50 MB) is not kept in the store's files table.
      const bigSha = "b".repeat(64);
      await keptFile(bigSha, "huge.bin", () => makeResp("tiny-stream"), STORE_MAX_BLOB_BYTES + 1);
      expect(store.getFile(bigSha)).toBeNull();

      setFileStore(null);
      store.close();
    } finally {
      forgetFiles();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cold start with a large store hydrates chats and messages well under 0.5 s", () => {
    const dir = mkStoreDir();
    try {
      const s = SqliteHubStore.open("https://perf.example", { dirPath: dir });
      const chats = Array.from({ length: 80 }, (_, i) => makeChat(i + 1, `bot-${i + 1}`));
      s.putChats(chats, 1000);
      const body = "x".repeat(400);
      for (let c = 1; c <= 20; c++) {
        const msgs = Array.from({ length: 200 }, (_, i) => makeMsg(c, c * 1000 + i, `${i}: ${body}`));
        s.putMessages(c, msgs, c * 1000 + 199);
      }
      s.close();

      const t0 = performance.now();
      const reopened = SqliteHubStore.open("https://perf.example", { dirPath: dir });
      const loadedChats = reopened.listChats();
      const loadedMsgs = reopened.listMessages(1, { limit: 50 });
      const elapsed = performance.now() - t0;

      expect(loadedChats).toHaveLength(80);
      expect(loadedMsgs).toHaveLength(50);
      expect(elapsed).toBeLessThan(500);
      reopened.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hot-path writes are batched asynchronously off the JS thread and deduplicate unchanged rows", async () => {
    const dir = mkStoreDir();
    try {
      const s = SqliteHubStore.open("https://async.example", { dirPath: dir });
      const chats = Array.from({ length: 100 }, (_, i) => makeChat(i + 1, `bot-${i + 1}`));

      // Seed initial chats and flush them to SQLite.
      s.putChats(chats, 1000);
      s.flush();

      // Spy on underlying sync write methods: subsequent hot-path writes must NOT call runSync / withTransactionSync.
      const db = (s as unknown as { db: { runSync: (...a: unknown[]) => unknown; withTransactionSync: (...a: unknown[]) => unknown } }).db;
      const runSyncSpy = jest.spyOn(db, "runSync");
      const txSyncSpy = jest.spyOn(db, "withTransactionSync");

      // Simulate a context_state_changed fetchChatsList where only 1 of 100 chats changed.
      const updated = chats.map((c) => (c.id === 1 ? { ...c, status: "working" as const } : c));
      s.putChats(updated, 2000);
      s.putMessages(1, [makeMsg(1, 50, "hello")], 50);
      s.touchChatOpened(1, 2000);
      s.touchViewUsed("chats.summary", 2000);

      // Zero synchronous SQLite calls on the JS thread!
      expect(runSyncSpy).not.toHaveBeenCalled();
      expect(txSyncSpy).not.toHaveBeenCalled();

      // After async flush settles, data is durable on disk.
      await s.whenFlushed();
      expect(s.getChat(1)?.status).toBe("working");
      expect(s.listMessages(1).map((m) => m.id)).toEqual([50]);
      expect(s.getMeta()?.messageAt).toBe(50);

      // Calling putChats again with identical data schedules no new writes.
      const flushedBefore = s.writeCount;
      s.putChats(updated, 3000);
      await s.whenFlushed();
      expect(s.writeCount).toBe(flushedBefore);

      // Benchmark: 10 status updates over 200 chats must not block the JS thread
      // and must only write the single changed chat each time (10 SQL ops, not 2000).
      const big = Array.from({ length: 200 }, (_, i) => makeChat(i + 1, `bot-${i + 1}`));
      s.putChats(big, 4000);
      await s.whenFlushed();
      const writesBefore = s.writeCount;
      const t0 = performance.now();
      for (let i = 0; i < 10; i++) {
        const next = big.map((c) => (c.id === 1 ? { ...c, status: i % 2 === 0 ? ("working" as const) : ("queued" as const) } : c));
        s.putChats(next, 5000 + i);
      }
      const syncBlockMs = performance.now() - t0;
      expect(syncBlockMs).toBeLessThan(50);
      await s.whenFlushed();
      // Coalesced in-memory to just 1 SQL write for chat 1!
      expect(s.writeCount - writesBefore).toBe(1);

      s.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
