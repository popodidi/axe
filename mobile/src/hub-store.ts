/**
 * SQLite-backed `HubStore` for iPhone and Android using `expo-sqlite`.
 *
 * - Text (chats, messages, views) lives in the app's own folder
 *   (`Paths.document/axe-store`), excluded from iOS backups via `NoBackup`
 *   and from Android backups via `allowBackup: false` in `app.config.ts`.
 * - Each server URL gets its own database file (`store-<hash>.db`) so two
 *   servers never mix.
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

export class SqliteHubStore implements HubStore {
  readonly server: string;
  readonly dbName: string;
  readonly dirPath: string;
  private db: SQLiteDatabase | null;
  private readonly defaultLimits: StoreLimits;

  private constructor(server: string, dbName: string, dirPath: string, db: SQLiteDatabase, limits: StoreLimits) {
    this.server = server;
    this.dbName = dbName;
    this.dirPath = dirPath;
    this.db = db;
    this.defaultLimits = limits;
  }

  static open(server: string, opts?: { dirPath?: string; limits?: StoreLimits; format?: number }): SqliteHubStore {
    const dirPath = opts?.dirPath ?? storeDirectoryPath();
    const dbName = serverDbName(server);
    const targetFormat = opts?.format ?? STORE_FORMAT;
    let db = openDatabaseSync(dbName, { useNewConnection: true }, dirPath);
    db.execSync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");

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
      db.execSync("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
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

  getMeta(): StoreMeta | null {
    if (!this.db) return null;
    const row = this.db.getFirstSync<MetaRow>("SELECT server, boot_id, format, message_at FROM meta LIMIT 1");
    if (!row) return null;
    return { server: row.server, bootId: row.boot_id, format: row.format, messageAt: row.message_at };
  }

  setMeta(patch: Partial<Pick<StoreMeta, "bootId" | "messageAt">>): void {
    const db = this.conn();
    db.withTransactionSync(() => {
      if (patch.bootId !== undefined) {
        const cur = db.getFirstSync<{ boot_id: string | null }>("SELECT boot_id FROM meta LIMIT 1");
        const bootChanged = cur !== null && cur.boot_id !== patch.bootId;
        db.runSync("UPDATE meta SET boot_id = ?", [patch.bootId]);
        if (bootChanged) {
          db.runSync("UPDATE views SET seen = NULL");
        }
      }
      if (patch.messageAt !== undefined) {
        db.runSync("UPDATE meta SET message_at = ?", [patch.messageAt]);
      }
    });
  }

  listChats(): Chat[] {
    if (!this.db) return [];
    const rows = this.db.getAllSync<{ json: string }>("SELECT json FROM chats ORDER BY last_at DESC, id DESC");
    return rows.map((r) => JSON.parse(r.json) as Chat);
  }

  getChat(id: number): Chat | null {
    if (!this.db) return null;
    const row = this.db.getFirstSync<{ json: string }>("SELECT json FROM chats WHERE id = ?", [id]);
    return row ? (JSON.parse(row.json) as Chat) : null;
  }

  putChats(chats: readonly Chat[], now: number): void {
    if (chats.length === 0 || !this.db) return;
    const db = this.db;
    db.withTransactionSync(() => {
      for (const c of chats) {
        const json = JSON.stringify(c);
        const lastAt = c.updated_at ?? c.created_at ?? null;
        db.runSync(
          `INSERT INTO chats (id, parent_id, last_at, opened_at, json)
           VALUES (?, ?, ?, COALESCE((SELECT opened_at FROM chats WHERE id = ?), ?), ?)
           ON CONFLICT(id) DO UPDATE SET
             parent_id = excluded.parent_id,
             last_at = excluded.last_at,
             json = excluded.json`,
          [c.id, c.parent_chat_id ?? null, lastAt, c.id, now, json],
        );
      }
    });
  }

  deleteChat(id: number): void {
    if (!this.db) return;
    const db = this.db;
    db.withTransactionSync(() => {
      db.runSync("DELETE FROM messages WHERE chat_id = ?", [id]);
      db.runSync("DELETE FROM chats WHERE id = ?", [id]);
    });
  }

  touchChatOpened(chatId: number, now: number): void {
    if (!this.db) return;
    this.db.runSync("UPDATE chats SET opened_at = ? WHERE id = ?", [now, chatId]);
  }

  listMessages(chatId: number, opts?: { before?: number; limit?: number }): ChatMessage[] {
    if (!this.db) return [];
    const limit = opts?.limit ?? 100;
    const rows =
      opts?.before !== undefined
        ? this.db.getAllSync<{ json: string }>(
            "SELECT json FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
            [chatId, opts.before, limit],
          )
        : this.db.getAllSync<{ json: string }>(
            "SELECT json FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?",
            [chatId, limit],
          );
    rows.reverse();
    return rows.map((r) => JSON.parse(r.json) as ChatMessage);
  }

  putMessages(chatId: number, messages: readonly ChatMessage[], messageAt?: number): void {
    if ((messages.length === 0 && messageAt === undefined) || !this.db) return;
    const db = this.db;
    // Rule 1: messages and meta.message_at are saved in ONE atomic transaction.
    // Only advance meta.message_at when the caller explicitly passes the global
    // stream cursor `messageAt` (never from a single-chat REST history fetch).
    db.withTransactionSync(() => {
      for (const m of messages) {
        db.runSync("INSERT OR REPLACE INTO messages (chat_id, id, json) VALUES (?, ?, ?)", [chatId, m.id, JSON.stringify(m)]);
      }
      if (messageAt !== undefined && messageAt > 0) {
        db.runSync("UPDATE meta SET message_at = MAX(message_at, ?)", [messageAt]);
      }
    });
  }

  deleteMessage(chatId: number, id: number): void {
    if (!this.db) return;
    this.db.runSync("DELETE FROM messages WHERE chat_id = ? AND id = ?", [chatId, id]);
  }

  getView(key: string): StoredView | null {
    if (!this.db) return null;
    const row = this.db.getFirstSync<ViewRow>(
      "SELECT key, kind, seen, read_at, used_at, bytes, json FROM views WHERE key = ?",
      [key],
    );
    return row ? toStoredView(row) : null;
  }

  findLatestView(kind: string, match: (key: string) => boolean): StoredView | null {
    if (!this.db) return null;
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
    this.db.runSync(
      "INSERT OR REPLACE INTO views (key, kind, seen, read_at, used_at, bytes, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [view.key, view.kind, view.seen, view.readAt, view.usedAt, view.bytes, view.json],
    );
  }

  touchViewUsed(key: string, usedAt: number): void {
    if (!this.db) return;
    this.db.runSync("UPDATE views SET used_at = ? WHERE key = ?", [usedAt, key]);
  }

  deleteView(key: string): void {
    if (!this.db) return;
    this.db.runSync("DELETE FROM views WHERE key = ?", [key]);
  }

  getFile(sha256: string): StoredFile | null {
    if (!this.db) return null;
    const row = this.db.getFirstSync<FileRow>("SELECT sha256, bytes, used_at FROM files WHERE sha256 = ?", [sha256]);
    return row ? { sha256: row.sha256, bytes: row.bytes, usedAt: row.used_at } : null;
  }

  putFile(file: StoredFile): void {
    if (!this.db) return;
    this.db.runSync("INSERT OR REPLACE INTO files (sha256, bytes, used_at) VALUES (?, ?, ?)", [
      file.sha256,
      file.bytes,
      file.usedAt,
    ]);
  }

  touchFileUsed(sha256: string, usedAt: number): void {
    if (!this.db) return;
    this.db.runSync("UPDATE files SET used_at = ? WHERE sha256 = ?", [usedAt, sha256]);
  }

  deleteFile(sha256: string): void {
    if (!this.db) return;
    this.db.runSync("DELETE FROM files WHERE sha256 = ?", [sha256]);
  }

  usage(): StoreUsage {
    if (!this.db) return { textBytes: 0, fileBytes: 0, totalBytes: 0 };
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
            textTotal -= c.bytes;
          } else {
            c.db.runSync("DELETE FROM messages WHERE chat_id = ?", [c.chatId]);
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
    if (!this.db) return [];
    const db = this.db;
    const evicted = db.getAllSync<{ sha256: string }>("SELECT sha256 FROM files").map((r) => r.sha256);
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
    return evicted;
  }

  destroy(): string[] {
    const db = this.db;
    let evicted: string[] = [];
    if (db) {
      try {
        evicted = db.getAllSync<{ sha256: string }>("SELECT sha256 FROM files").map((r) => r.sha256);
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
    return evicted;
  }

  close(): void {
    if (!this.db) return;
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
