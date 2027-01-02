/**
 * SQLite-backed `HubStore` for iPhone and Android using `expo-sqlite`.
 *
 * - Text (chats, messages, views) lives in the app's own folder
 *   (`Paths.document/axe-store`), excluded from iOS backups via `NoBackup`
 *   and from Android backups via `allowBackup: false` in `app.config.ts`.
 * - Each server URL gets its own database file (`store-<hash>.db`) so two
 *   servers never mix.
 * - Hot-path writes (`putChats`, `putMessages`, `putView`, `touch*`, deletes)
 *   are deduplicated in memory, coalesced over a short window, and flushed off
 *   the JS thread in one atomic `withExclusiveTransactionAsync` so scrolling,
 *   typing, and WebSocket bursts never stall the UI thread.
 * - Limits (200 MB text, 1 GB files, never over 10% of free space) apply
 *   across all servers together, oldest use first.
 * - Format mismatch deletes the database file and recreates it fresh; drafts
 *   and unsent messages live in `expo-sqlite/kv-store` and are never touched.
 */
import type { Chat, ChatMessage } from "@axe-os/api-types";
import {
  effectiveFileLimit,
  STORE_FORMAT,
  STORE_FREE_SPACE_RATIO,
  STORE_MAX_FILE_BYTES_PHONE,
  STORE_MAX_TEXT_BYTES,
  STORE_SCHEMA_SQL,
  type HubStore,
  type StoredFile,
  type StoredView,
  type StoreLimits,
  type StoreMeta,
  type StoreUsage,
} from "@axe-os/data-hub";
import { Directory, Paths } from "expo-file-system";
import { deleteDatabaseSync, openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { excludeFromBackup } from "../modules/no-backup";

const STORE_DIR_NAME = "axe-store";
const WRITE_COALESCE_MS = 50;
const MAX_MSG_DEDUP_ENTRIES = 2000;

const PUT_CHAT_SQL = `INSERT INTO chats (id, parent_id, last_at, opened_at, json)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    parent_id = excluded.parent_id,
    last_at = excluded.last_at,
    json = excluded.json`;

/** Deterministic 64-bit FNV-1a hex digest for server-scoped DB filenames (no hostname in filename). */
export function serverDbName(server: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < server.length; i++) {
    const c = server.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `store-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}.db`;
}

function storeDirectoryPath(): string {
  const dir = new Directory(Paths.document, STORE_DIR_NAME);
  try {
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  } catch {
    // Directory may already exist.
  }
  const fsPath = dir.uri.startsWith("file://") ? decodeURIComponent(dir.uri.slice("file://".length)) : dir.uri;
  excludeFromBackup(fsPath);
  return fsPath;
}

function availableFreeSpace(): number | undefined {
  try {
    const free = Paths.availableDiskSpace;
    return typeof free === "number" && Number.isFinite(free) && free >= 0 ? free : undefined;
  } catch {
    return undefined;
  }
}

function listOtherDbNames(dirPath: string, currentName: string): string[] {
  try {
    const dir = new Directory(Paths.document, STORE_DIR_NAME);
    if (!dir.exists) return [];
    const names: string[] = [];
    for (const entry of dir.list()) {
      const name = entry.name;
      if (name && /^store-[0-9a-f]+\.db$/.test(name) && name !== currentName) {
        names.push(name);
      }
    }
    return names;
  } catch {
    return [];
  }
}

type MetaRow = { server: string; boot_id: string | null; format: number; message_at: number };
type ViewRow = { key: string; kind: string; seen: number | null; read_at: number; used_at: number; bytes: number; json: string };
type FileRow = { sha256: string; bytes: number; used_at: number };

type PendingChat = { id: number; parentId: number | null; lastAt: string | null; now: number; json: string };
type PendingMessage = { chatId: number; id: number; json: string };

type PendingBatch = {
  bootId?: string | null;
  metaMessageAt?: number;
  chats: Map<number, PendingChat>;
  deletedChats: Set<number>;
  chatOpened: Map<number, number>;
  messages: Map<string, PendingMessage>;
  deletedMessages: Set<string>;
  maxMessageAt: number;
  views: Map<string, StoredView>;
  deletedViews: Set<string>;
  viewUsed: Map<string, number>;
  files: Map<string, StoredFile>;
  deletedFiles: Set<string>;
  fileUsed: Map<string, number>;
};

function emptyBatch(): PendingBatch {
  return {
    chats: new Map(),
    deletedChats: new Set(),
    chatOpened: new Map(),
    messages: new Map(),
    deletedMessages: new Set(),
    maxMessageAt: 0,
    views: new Map(),
    deletedViews: new Set(),
    viewUsed: new Map(),
    files: new Map(),
    deletedFiles: new Set(),
    fileUsed: new Map(),
  };
}

function batchEmpty(b: PendingBatch): boolean {
  return (
    b.bootId === undefined &&
    b.metaMessageAt === undefined &&
    b.chats.size === 0 &&
    b.deletedChats.size === 0 &&
    b.chatOpened.size === 0 &&
    b.messages.size === 0 &&
    b.deletedMessages.size === 0 &&
    b.maxMessageAt === 0 &&
    b.views.size === 0 &&
    b.deletedViews.size === 0 &&
    b.viewUsed.size === 0 &&
    b.files.size === 0 &&
    b.deletedFiles.size === 0 &&
    b.fileUsed.size === 0
  );
}

type SqlOp = { sql: string; params: (string | number | null)[] };

function batchToOps(b: PendingBatch): SqlOp[] {
  const ops: SqlOp[] = [];
  if (b.bootId !== undefined) {
    ops.push({
      sql: "UPDATE views SET seen = NULL WHERE EXISTS (SELECT 1 FROM meta WHERE boot_id IS NOT ?)",
      params: [b.bootId],
    });
    ops.push({ sql: "UPDATE meta SET boot_id = ?", params: [b.bootId] });
  }
  if (b.metaMessageAt !== undefined) {
    ops.push({ sql: "UPDATE meta SET message_at = ?", params: [b.metaMessageAt] });
  }
  for (const id of b.deletedChats) {
    ops.push({ sql: "DELETE FROM messages WHERE chat_id = ?", params: [id] });
    ops.push({ sql: "DELETE FROM chats WHERE id = ?", params: [id] });
  }
  for (const c of b.chats.values()) {
    ops.push({ sql: PUT_CHAT_SQL, params: [c.id, c.parentId, c.lastAt, c.now, c.json] });
  }
  for (const [chatId, now] of b.chatOpened) {
    ops.push({ sql: "UPDATE chats SET opened_at = ? WHERE id = ?", params: [now, chatId] });
  }
  for (const key of b.deletedMessages) {
    const sep = key.indexOf(":");
    const chatId = Number(key.slice(0, sep));
    const id = Number(key.slice(sep + 1));
    ops.push({ sql: "DELETE FROM messages WHERE chat_id = ? AND id = ?", params: [chatId, id] });
  }
  for (const m of b.messages.values()) {
    ops.push({ sql: "INSERT OR REPLACE INTO messages (chat_id, id, json) VALUES (?, ?, ?)", params: [m.chatId, m.id, m.json] });
  }
  if (b.maxMessageAt > 0) {
    ops.push({ sql: "UPDATE meta SET message_at = MAX(message_at, ?)", params: [b.maxMessageAt] });
  }
  for (const key of b.deletedViews) {
    ops.push({ sql: "DELETE FROM views WHERE key = ?", params: [key] });
  }
  for (const view of b.views.values()) {
    ops.push({
      sql: "INSERT OR REPLACE INTO views (key, kind, seen, read_at, used_at, bytes, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      params: [view.key, view.kind, view.seen, view.readAt, view.usedAt, view.bytes, view.json],
    });
  }
  for (const [key, usedAt] of b.viewUsed) {
    ops.push({ sql: "UPDATE views SET used_at = ? WHERE key = ?", params: [usedAt, key] });
  }
  for (const sha of b.deletedFiles) {
    ops.push({ sql: "DELETE FROM files WHERE sha256 = ?", params: [sha] });
  }
  for (const file of b.files.values()) {
    ops.push({
      sql: "INSERT OR REPLACE INTO files (sha256, bytes, used_at) VALUES (?, ?, ?)",
      params: [file.sha256, file.bytes, file.usedAt],
    });
  }
  for (const [sha, usedAt] of b.fileUsed) {
    ops.push({ sql: "UPDATE files SET used_at = ? WHERE sha256 = ?", params: [usedAt, sha] });
  }
  return ops;
}

export class SqliteHubStore implements HubStore {
  readonly server: string;
  readonly dbName: string;
  readonly dirPath: string;
  private db: SQLiteDatabase | null;
  private readonly defaultLimits: StoreLimits;
  private pending: PendingBatch = emptyBatch();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private chatJsonById = new Map<number, string>();
  private msgJsonByKey = new Map<string, string>();
  private viewSigByKey = new Map<string, string>();
  private lastMessageAt = 0;
  private _writeCount = 0;

  private constructor(server: string, dbName: string, dirPath: string, db: SQLiteDatabase, limits: StoreLimits) {
    this.server = server;
    this.dbName = dbName;
    this.dirPath = dirPath;
    this.db = db;
    this.defaultLimits = limits;
  }

  /** Total SQL write statements executed (for tests and benchmarks). */
  get writeCount(): number {
    return this._writeCount;
  }

  static open(server: string, opts?: { dirPath?: string; limits?: StoreLimits; format?: number }): SqliteHubStore {
    const dirPath = opts?.dirPath ?? storeDirectoryPath();
    const dbName = serverDbName(server);
    const targetFormat = opts?.format ?? STORE_FORMAT;
    let db = openDatabaseSync(dbName, { useNewConnection: true }, dirPath);
    db.execSync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");

    let needsRecreate = false;
    let hasMeta = false;
    try {
      const row = db.getFirstSync<MetaRow>("SELECT server, boot_id, format, message_at FROM meta LIMIT 1");
      if (row) {
        hasMeta = true;
        if (row.format !== targetFormat || row.server !== server) {
          needsRecreate = true;
        }
      }
    } catch {
      // Table does not exist yet (fresh DB) or corrupt schema.
      try {
        const tbl = db.getFirstSync<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'");
        if (tbl) needsRecreate = true;
      } catch {
        needsRecreate = true;
      }
    }

    if (needsRecreate) {
      try {
        db.closeSync();
      } catch {
        // Ignore close error before delete.
      }
      try {
        deleteDatabaseSync(dbName, dirPath);
      } catch {
        // Ignore if already deleted.
      }
      db = openDatabaseSync(dbName, { useNewConnection: true }, dirPath);
      db.execSync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
      hasMeta = false;
    }

    db.execSync(STORE_SCHEMA_SQL);
    if (!hasMeta) {
      db.runSync("INSERT INTO meta (server, boot_id, format, message_at) VALUES (?, NULL, ?, 0)", [server, targetFormat]);
    }

    return new SqliteHubStore(server, dbName, dirPath, db, opts?.limits ?? {});
  }

  private conn(): SQLiteDatabase {
    if (!this.db) throw new Error("SqliteHubStore is closed");
    return this.db;
  }

  private rememberMsg(key: string, json: string): void {
    if (this.msgJsonByKey.size >= MAX_MSG_DEDUP_ENTRIES && !this.msgJsonByKey.has(key)) {
      const oldest = this.msgJsonByKey.keys().next().value;
      if (oldest !== undefined) this.msgJsonByKey.delete(oldest);
    }
    this.msgJsonByKey.set(key, json);
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null || !this.db || batchEmpty(this.pending)) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.drainAsync();
    }, WRITE_COALESCE_MS);
  }

  private cancelTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private takeOps(): SqlOp[] {
    if (batchEmpty(this.pending)) return [];
    const batch = this.pending;
    this.pending = emptyBatch();
    return batchToOps(batch);
  }

  private drainAsync(): void {
    const db = this.db;
    if (!db) return;
    const ops = this.takeOps();
    if (ops.length === 0) return;
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.db !== db) return;
        await db.withExclusiveTransactionAsync(async (txn) => {
          for (const op of ops) {
            await txn.runAsync(op.sql, op.params);
          }
        });
        this._writeCount += ops.length;
      })
      .catch(() => {
        // Non-fatal: cache write failure leaves in-memory state intact.
      });
  }

  /** Synchronously drains any buffered writes in one atomic transaction. */
  flush(): void {
    this.cancelTimer();
    const db = this.db;
    if (!db) return;
    const ops = this.takeOps();
    if (ops.length === 0) return;
    db.withTransactionSync(() => {
      for (const op of ops) {
        db.runSync(op.sql, op.params);
      }
    });
    this._writeCount += ops.length;
  }

  /** Triggers an async drain if any writes are buffered and resolves once committed. */
  async whenFlushed(): Promise<void> {
    this.cancelTimer();
    this.drainAsync();
    await this.writeChain;
  }

  getMeta(): StoreMeta | null {
    if (!this.db) return null;
    this.flush();
    const row = this.db.getFirstSync<MetaRow>("SELECT server, boot_id, format, message_at FROM meta LIMIT 1");
    if (!row) return null;
    this.lastMessageAt = Math.max(this.lastMessageAt, row.message_at);
    return { server: row.server, bootId: row.boot_id, format: row.format, messageAt: row.message_at };
  }

  setMeta(patch: Partial<Pick<StoreMeta, "bootId" | "messageAt">>): void {
    this.conn();
    if (patch.bootId !== undefined) {
      if (this.pending.bootId !== patch.bootId) {
        for (const v of this.pending.views.values()) v.seen = null;
      }
      this.pending.bootId = patch.bootId;
    }
    if (patch.messageAt !== undefined) {
      this.pending.metaMessageAt = patch.messageAt;
      this.pending.maxMessageAt = 0;
      this.lastMessageAt = patch.messageAt;
    }
    this.scheduleFlush();
  }

  listChats(): Chat[] {
    if (!this.db) return [];
    this.flush();
    const rows = this.db.getAllSync<{ id: number; json: string }>("SELECT id, json FROM chats ORDER BY last_at DESC, id DESC");
    const out: Chat[] = [];
    for (const r of rows) {
      this.chatJsonById.set(r.id, r.json);
      out.push(JSON.parse(r.json) as Chat);
    }
    return out;
  }

  getChat(id: number): Chat | null {
    if (!this.db) return null;
    this.flush();
    const row = this.db.getFirstSync<{ json: string }>("SELECT json FROM chats WHERE id = ?", [id]);
    if (!row) return null;
    this.chatJsonById.set(id, row.json);
    return JSON.parse(row.json) as Chat;
  }

  putChats(chats: readonly Chat[], now: number): void {
    if (chats.length === 0 || !this.db) return;
    let queued = false;
    for (const c of chats) {
      const json = JSON.stringify(c);
      if (this.chatJsonById.get(c.id) === json && !this.pending.deletedChats.has(c.id)) continue;
      this.chatJsonById.set(c.id, json);
      this.pending.deletedChats.delete(c.id);
      this.pending.chats.set(c.id, {
        id: c.id,
        parentId: c.parent_chat_id ?? null,
        lastAt: c.updated_at ?? c.created_at ?? null,
        now,
        json,
      });
      queued = true;
    }
    if (queued) this.scheduleFlush();
  }

  deleteChat(id: number): void {
    if (!this.db) return;
    this.chatJsonById.delete(id);
    this.pending.chats.delete(id);
    this.pending.chatOpened.delete(id);
    this.pending.deletedChats.add(id);
    const prefix = `${id}:`;
    for (const k of this.pending.messages.keys()) if (k.startsWith(prefix)) this.pending.messages.delete(k);
    for (const k of this.msgJsonByKey.keys()) if (k.startsWith(prefix)) this.msgJsonByKey.delete(k);
    this.scheduleFlush();
  }

  touchChatOpened(chatId: number, now: number): void {
    if (!this.db) return;
    this.pending.chatOpened.set(chatId, now);
    this.scheduleFlush();
  }

  listMessages(chatId: number, opts?: { before?: number; limit?: number }): ChatMessage[] {
    if (!this.db) return [];
    this.flush();
    const limit = opts?.limit ?? 100;
    const rows =
      opts?.before !== undefined
        ? this.db.getAllSync<{ id: number; json: string }>(
            "SELECT id, json FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
            [chatId, opts.before, limit],
          )
        : this.db.getAllSync<{ id: number; json: string }>(
            "SELECT id, json FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?",
            [chatId, limit],
          );
    rows.reverse();
    const out: ChatMessage[] = [];
    for (const r of rows) {
      this.rememberMsg(`${chatId}:${r.id}`, r.json);
      out.push(JSON.parse(r.json) as ChatMessage);
    }
    return out;
  }

  putMessages(chatId: number, messages: readonly ChatMessage[], messageAt?: number): void {
    if ((messages.length === 0 && messageAt === undefined) || !this.db) return;
    let queued = false;
    for (const m of messages) {
      const key = `${chatId}:${m.id}`;
      const json = JSON.stringify(m);
      if (this.msgJsonByKey.get(key) === json && !this.pending.deletedMessages.has(key)) continue;
      this.rememberMsg(key, json);
      this.pending.deletedMessages.delete(key);
      this.pending.messages.set(key, { chatId, id: m.id, json });
      queued = true;
    }
    // Rule 1: only advance meta.message_at when the caller explicitly passes
    // the global stream cursor `messageAt` (never from single-chat REST reads).
    if (messageAt !== undefined && messageAt > 0 && messageAt > this.lastMessageAt && messageAt > this.pending.maxMessageAt) {
      this.pending.maxMessageAt = messageAt;
      this.lastMessageAt = messageAt;
      queued = true;
    }
    if (queued) this.scheduleFlush();
  }

  deleteMessage(chatId: number, id: number): void {
    if (!this.db) return;
    const key = `${chatId}:${id}`;
    this.msgJsonByKey.delete(key);
    this.pending.messages.delete(key);
    this.pending.deletedMessages.add(key);
    this.scheduleFlush();
  }

  getView(key: string): StoredView | null {
    if (!this.db) return null;
    this.flush();
    const row = this.db.getFirstSync<ViewRow>(
      "SELECT key, kind, seen, read_at, used_at, bytes, json FROM views WHERE key = ?",
      [key],
    );
    if (!row) return null;
    this.viewSigByKey.set(key, `${row.read_at}:${row.seen ?? ""}:${row.json}`);
    return toStoredView(row);
  }

  findLatestView(kind: string, match: (key: string) => boolean): StoredView | null {
    if (!this.db) return null;
    this.flush();
    const rows = this.db.getAllSync<ViewRow>(
      "SELECT key, kind, seen, read_at, used_at, bytes, json FROM views WHERE kind = ? ORDER BY read_at DESC",
      [kind],
    );
    for (const row of rows) {
      if (match(row.key)) return toStoredView(row);
    }
    return null;
  }

  putView(view: StoredView): void {
    if (!this.db) return;
    const sig = `${view.readAt}:${view.seen ?? ""}:${view.json}`;
    if (this.viewSigByKey.get(view.key) === sig && !this.pending.deletedViews.has(view.key)) return;
    this.viewSigByKey.set(view.key, sig);
    this.pending.deletedViews.delete(view.key);
    this.pending.views.set(view.key, view);
    this.scheduleFlush();
  }

  touchViewUsed(key: string, usedAt: number): void {
    if (!this.db) return;
    this.pending.viewUsed.set(key, usedAt);
    this.scheduleFlush();
  }

  deleteView(key: string): void {
    if (!this.db) return;
    this.viewSigByKey.delete(key);
    this.pending.views.delete(key);
    this.pending.viewUsed.delete(key);
    this.pending.deletedViews.add(key);
    this.scheduleFlush();
  }

  getFile(sha256: string): StoredFile | null {
    if (!this.db) return null;
    this.flush();
    const row = this.db.getFirstSync<FileRow>("SELECT sha256, bytes, used_at FROM files WHERE sha256 = ?", [sha256]);
    return row ? { sha256: row.sha256, bytes: row.bytes, usedAt: row.used_at } : null;
  }

  putFile(file: StoredFile): void {
    if (!this.db) return;
    this.pending.deletedFiles.delete(file.sha256);
    this.pending.files.set(file.sha256, file);
    this.scheduleFlush();
  }

  touchFileUsed(sha256: string, usedAt: number): void {
    if (!this.db) return;
    this.pending.fileUsed.set(sha256, usedAt);
    this.scheduleFlush();
  }

  deleteFile(sha256: string): void {
    if (!this.db) return;
    this.pending.files.delete(sha256);
    this.pending.fileUsed.delete(sha256);
    this.pending.deletedFiles.add(sha256);
    this.scheduleFlush();
  }

  usage(): StoreUsage {
    if (!this.db) return { textBytes: 0, fileBytes: 0, totalBytes: 0 };
    this.flush();
    const own = dbUsage(this.db);
    let textBytes = own.textBytes;
    let fileBytes = own.fileBytes;
    for (const otherName of listOtherDbNames(this.dirPath, this.dbName)) {
      let other: SQLiteDatabase | null = null;
      try {
        other = openDatabaseSync(otherName, { useNewConnection: true }, this.dirPath);
        const u = dbUsage(other);
        textBytes += u.textBytes;
        fileBytes += u.fileBytes;
      } catch {
        // Ignore unreadable sibling DB.
      } finally {
        try {
          other?.closeSync();
        } catch {
          // ignore
        }
      }
    }
    return { textBytes, fileBytes, totalBytes: textBytes + fileBytes };
  }

  prune(limits?: StoreLimits): string[] {
    if (!this.db) return [];
    this.flush();
    const merged = { ...this.defaultLimits, ...limits };
    const maxText = merged.maxTextBytes ?? STORE_MAX_TEXT_BYTES;
    const freeSpace = merged.freeSpaceBytes ?? availableFreeSpace();
    const maxFiles = effectiveFileLimit(
      merged.maxFileBytes ?? STORE_MAX_FILE_BYTES_PHONE,
      freeSpace,
      merged.freeSpaceRatio ?? STORE_FREE_SPACE_RATIO,
    );

    const handles: { db: SQLiteDatabase; owned: boolean }[] = [{ db: this.db, owned: false }];
    for (const otherName of listOtherDbNames(this.dirPath, this.dbName)) {
      try {
        handles.push({ db: openDatabaseSync(otherName, { useNewConnection: true }, this.dirPath), owned: true });
      } catch {
        // Ignore unreadable sibling DB.
      }
    }

    const evictedFiles: string[] = [];
    try {
      // 1. Text eviction across all servers, oldest use first.
      let textTotal = 0;
      const textCandidates: (
        | { kind: "view"; db: SQLiteDatabase; key: string; usedAt: number; bytes: number }
        | { kind: "chat-messages"; db: SQLiteDatabase; chatId: number; usedAt: number; bytes: number }
      )[] = [];
      for (const { db } of handles) {
        textTotal += dbUsage(db).textBytes;
        for (const v of db.getAllSync<{ key: string; used_at: number; bytes: number }>(
          "SELECT key, used_at, bytes FROM views",
        )) {
          textCandidates.push({ kind: "view", db, key: v.key, usedAt: v.used_at, bytes: v.bytes });
        }
        for (const c of db.getAllSync<{ chat_id: number; opened_at: number | null; bytes: number }>(
          `SELECT m.chat_id, c.opened_at, SUM(LENGTH(CAST(m.json AS BLOB))) AS bytes
           FROM messages m LEFT JOIN chats c ON c.id = m.chat_id
           GROUP BY m.chat_id`,
        )) {
          textCandidates.push({
            kind: "chat-messages",
            db,
            chatId: c.chat_id,
            usedAt: c.opened_at ?? 0,
            bytes: c.bytes ?? 0,
          });
        }
      }
      if (textTotal > maxText) {
        textCandidates.sort((a, b) => a.usedAt - b.usedAt);
        for (const c of textCandidates) {
          if (textTotal <= maxText) break;
          if (c.kind === "view") {
            c.db.runSync("DELETE FROM views WHERE key = ?", [c.key]);
            if (c.db === this.db) this.viewSigByKey.delete(c.key);
            textTotal -= c.bytes;
          } else {
            c.db.runSync("DELETE FROM messages WHERE chat_id = ?", [c.chatId]);
            if (c.db === this.db) {
              const prefix = `${c.chatId}:`;
              for (const k of this.msgJsonByKey.keys()) if (k.startsWith(prefix)) this.msgJsonByKey.delete(k);
            }
            textTotal -= c.bytes;
          }
        }
      }

      // 2. File eviction across all servers, oldest use first.
      let fileTotal = 0;
      const fileCandidates: { db: SQLiteDatabase; sha256: string; usedAt: number; bytes: number }[] = [];
      for (const { db } of handles) {
        for (const f of db.getAllSync<FileRow>("SELECT sha256, bytes, used_at FROM files")) {
          fileTotal += f.bytes;
          fileCandidates.push({ db, sha256: f.sha256, usedAt: f.used_at, bytes: f.bytes });
        }
      }
      if (fileTotal > maxFiles) {
        fileCandidates.sort((a, b) => a.usedAt - b.usedAt);
        for (const f of fileCandidates) {
          if (fileTotal <= maxFiles) break;
          f.db.runSync("DELETE FROM files WHERE sha256 = ?", [f.sha256]);
          fileTotal -= f.bytes;
          evictedFiles.push(f.sha256);
        }
      }
    } finally {
      for (const h of handles) {
        if (h.owned) {
          try {
            h.db.closeSync();
          } catch {
            // ignore
          }
        }
      }
    }
    return evictedFiles;
  }

  clear(): string[] {
    this.cancelTimer();
    const pendingFiles = [...this.pending.files.keys()];
    this.pending = emptyBatch();
    this.chatJsonById.clear();
    this.msgJsonByKey.clear();
    this.viewSigByKey.clear();
    this.lastMessageAt = 0;
    if (!this.db) return pendingFiles;
    const db = this.db;
    const evicted = new Set(db.getAllSync<{ sha256: string }>("SELECT sha256 FROM files").map((r) => r.sha256));
    for (const sha of pendingFiles) evicted.add(sha);
    db.withTransactionSync(() => {
      db.runSync("DELETE FROM messages");
      db.runSync("DELETE FROM chats");
      db.runSync("DELETE FROM views");
      db.runSync("DELETE FROM files");
      db.runSync("UPDATE meta SET boot_id = NULL, message_at = 0");
    });
    try {
      db.execSync("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Non-fatal.
    }
    return [...evicted];
  }

  destroy(): string[] {
    this.cancelTimer();
    const pendingFiles = [...this.pending.files.keys()];
    this.pending = emptyBatch();
    this.chatJsonById.clear();
    this.msgJsonByKey.clear();
    this.viewSigByKey.clear();
    this.lastMessageAt = 0;
    const db = this.db;
    const evicted = new Set<string>(pendingFiles);
    if (db) {
      try {
        for (const r of db.getAllSync<{ sha256: string }>("SELECT sha256 FROM files")) {
          evicted.add(r.sha256);
        }
      } catch {
        // ignore
      }
      try {
        db.closeSync();
      } catch {
        // ignore
      }
      this.db = null;
    }
    try {
      deleteDatabaseSync(this.dbName, this.dirPath);
    } catch {
      // ignore if already removed
    }
    return [...evicted];
  }

  close(): void {
    if (!this.db) return;
    try {
      this.flush();
    } catch {
      // ignore
    }
    try {
      this.db.closeSync();
    } catch {
      // ignore
    }
    this.db = null;
  }
}

function toStoredView(row: ViewRow): StoredView {
  return {
    key: row.key,
    kind: row.kind,
    seen: row.seen,
    readAt: row.read_at,
    usedAt: row.used_at,
    bytes: row.bytes,
    json: row.json,
  };
}

function dbUsage(db: SQLiteDatabase): { textBytes: number; fileBytes: number } {
  const chats = db.getFirstSync<{ b: number | null }>("SELECT SUM(LENGTH(CAST(json AS BLOB))) AS b FROM chats")?.b ?? 0;
  const msgs = db.getFirstSync<{ b: number | null }>("SELECT SUM(LENGTH(CAST(json AS BLOB))) AS b FROM messages")?.b ?? 0;
  const views = db.getFirstSync<{ b: number | null }>("SELECT SUM(bytes) AS b FROM views")?.b ?? 0;
  const files = db.getFirstSync<{ b: number | null }>("SELECT SUM(bytes) AS b FROM files")?.b ?? 0;
  return { textBytes: chats + msgs + views, fileBytes: files };
}
