/**
 * Local device store interface and in-memory reference implementation for
 * `@axe-os/data-hub`. Zero platform dependencies: SQLite adapters on phone
 * (`expo-sqlite`) and Desktop (`node:sqlite`) implement `HubStore` using the
 * shared schema and constants below.
 */
import type { Chat, ChatMessage } from "@axe-os/api-types";
import type { ViewSpec } from "./types";

/** Bump whenever the on-disk schema or serialized shape changes incompatibly. */
export const STORE_FORMAT = 1;

/** Device-wide limits (shared across all servers on the device). */
export const STORE_MAX_TEXT_BYTES = 200 * 1024 * 1024;
export const STORE_MAX_FILE_BYTES_PHONE = 1024 * 1024 * 1024;
export const STORE_MAX_FILE_BYTES_DESKTOP = 2 * 1024 * 1024 * 1024;
export const STORE_MAX_BLOB_BYTES = 50 * 1024 * 1024;
export const STORE_FREE_SPACE_RATIO = 0.1;

/** Coalescing window for writing frequently changing view snapshots. */
export const STORE_VIEW_WRITE_COALESCE_MS = 5_000;

/**
 * Shared SQLite DDL from the local store design.
 * Full records are always the server's JSON; columns exist only for lookup,
 * ordering, and eviction.
 */
export const STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  server     TEXT NOT NULL,
  boot_id    TEXT,
  format     INTEGER NOT NULL,
  message_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id        INTEGER PRIMARY KEY,
  parent_id INTEGER,
  last_at   TEXT,
  opened_at INTEGER,
  json      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  chat_id INTEGER NOT NULL,
  id      INTEGER NOT NULL,
  json    TEXT NOT NULL,
  PRIMARY KEY (chat_id, id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS views (
  key     TEXT PRIMARY KEY,
  kind    TEXT NOT NULL,
  seen    INTEGER,
  read_at INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  bytes   INTEGER NOT NULL,
  json    TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS files (
  sha256  TEXT PRIMARY KEY,
  bytes   INTEGER NOT NULL,
  used_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

export type StoreMeta = {
  server: string;
  bootId: string | null;
  format: number;
  messageAt: number;
};

export type StoredView = {
  key: string;
  kind: string;
  /** Server topic change number from before the view was requested (null until step 3). */
  seen: number | null;
  /** When the server answered this view (ms since epoch). */
  readAt: number;
  /** Last time this view was read or written (ms since epoch), for LRU eviction. */
  usedAt: number;
  bytes: number;
  json: string;
};

export type StoredFile = {
  sha256: string;
  bytes: number;
  usedAt: number;
};

export type StoreUsage = {
  textBytes: number;
  fileBytes: number;
  totalBytes: number;
};

export type StoreLimits = {
  maxTextBytes?: number;
  maxFileBytes?: number;
  freeSpaceBytes?: number;
  freeSpaceRatio?: number;
};

export type HubStore = {
  readonly server: string;
  getMeta(): StoreMeta | null;
  setMeta(patch: Partial<Pick<StoreMeta, "bootId" | "messageAt">>): void;
  listChats(): Chat[];
  getChat(id: number): Chat | null;
  putChats(chats: readonly Chat[], now: number): void;
  deleteChat(id: number): void;
  touchChatOpened(chatId: number, now: number): void;
  listMessages(chatId: number, opts?: { before?: number; limit?: number }): ChatMessage[];
  /**
   * Rule 1: saves messages and advances `meta.message_at` in one atomic
   * transaction so a crash between writes can never leave a hole in a chat.
   */
  putMessages(chatId: number, messages: readonly ChatMessage[], messageAt?: number): void;
  deleteMessage(chatId: number, id: number): void;
  getView(key: string): StoredView | null;
  /** Finds the most recently read view of `kind` whose key matches `match`. */
  findLatestView(kind: string, match: (key: string) => boolean): StoredView | null;
  /**
   * Rule 2: `view.seen` is the change number from before the view was asked for
   * (null until server change numbers arrive in step 3).
   */
  putView(view: StoredView): void;
  touchViewUsed(key: string, usedAt: number): void;
  deleteView(key: string): void;
  getFile(sha256: string): StoredFile | null;
  putFile(file: StoredFile): void;
  touchFileUsed(sha256: string, usedAt: number): void;
  deleteFile(sha256: string): void;
  usage(): StoreUsage;
  /** Enforces text and file limits (oldest use first), returning evicted file sha256s. */
  prune(limits?: StoreLimits): string[];
  /** Clears cached server data (chats, messages, views, files) while leaving drafts untouched. */
  clear(): string[];
  /** Deletes the store completely (on Disconnect or revoked key). */
  destroy(): string[];
  /** Flushes any buffered asynchronous writes immediately (e.g. on background or dispose). */
  flush?(): void;
  close?(): void;
};

/** View kinds that are NEVER persisted to the local store. */
export function isNeverStoredView(spec: ViewSpec): boolean {
  switch (spec.kind) {
    case "form.detail":
    case "run.log":
    case "chats.search":
    case "search.resources":
      return true;
    case "chat.threads":
      return Boolean(spec.q && spec.q.trim());
    default:
      return false;
  }
}

const ISO_START_RE = /^\d{4}-\d{2}-\d{2}T/;

/**
 * Charts that ask "since the start of this day" use an ISO timestamp `since`
 * whose view key changes each day. Offline, fall back to the most recently
 * saved view of the same kind and parameters (differing only in `since`).
 */
export function statsFallbackMatcher(spec: ViewSpec): ((key: string) => boolean) | null {
  if (
    spec.kind !== "stats.cost" &&
    spec.kind !== "stats.history" &&
    spec.kind !== "stats.attention" &&
    spec.kind !== "stats.flow"
  ) {
    return null;
  }
  if (!spec.since || !ISO_START_RE.test(spec.since)) return null;
  const prefix = `${spec.kind}:`;
  let suffix: string;
  switch (spec.kind) {
    case "stats.cost":
      suffix = `:${spec.until ?? ""}:${spec.breakdown ?? ""}:${spec.stepDays ?? ""}`;
      break;
    case "stats.history":
    case "stats.flow":
      suffix = `:${spec.until ?? ""}`;
      break;
    case "stats.attention":
      suffix = `:${spec.until ?? ""}:${spec.bot ?? ""}:${spec.stepDays ?? ""}:${spec.tz ?? ""}:${spec.heatmapDays ?? ""}`;
      break;
  }
  return (key: string) => {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) return false;
    const mid = key.slice(prefix.length, key.length - suffix.length);
    return ISO_START_RE.test(mid);
  };
}

/** Exact UTF-8 byte length of a string (pure JS, no Buffer dependency). */
export function utf8Bytes(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Effective file cache cap: never over `maxFileBytes` and never over `ratio` of free space. */
export function effectiveFileLimit(
  maxFileBytes: number,
  freeSpaceBytes?: number,
  ratio = STORE_FREE_SPACE_RATIO,
): number {
  if (typeof freeSpaceBytes === "number" && Number.isFinite(freeSpaceBytes) && freeSpaceBytes >= 0) {
    return Math.max(0, Math.min(maxFileBytes, Math.floor(freeSpaceBytes * ratio)));
  }
  return Math.max(0, maxFileBytes);
}

type StoredChatRow = {
  id: number;
  parentId: number | null;
  lastAt: string | null;
  openedAt: number | null;
  json: string;
  bytes: number;
};

type StoredMessageRow = {
  chatId: number;
  id: number;
  json: string;
  bytes: number;
};

type EvictableText =
  | { kind: "view"; store: MemoryHubStore; key: string; usedAt: number; bytes: number }
  | { kind: "chat-messages"; store: MemoryHubStore; chatId: number; usedAt: number; bytes: number };

type EvictableFile = {
  store: MemoryHubStore;
  sha256: string;
  usedAt: number;
  bytes: number;
};

/**
 * Coordinates device-wide limits across multiple `MemoryHubStore` instances
 * (one per server) so tests can verify multi-server isolation and shared quotas.
 */
export class MemoryStorePool {
  readonly stores = new Map<string, MemoryHubStore>();
  private readonly defaultLimits: StoreLimits;

  constructor(defaultLimits: StoreLimits = {}) {
    this.defaultLimits = defaultLimits;
  }

  open(server: string, opts?: { format?: number; existingFormat?: number }): MemoryHubStore {
    const existing = this.stores.get(server);
    if (existing) {
      const targetFormat = opts?.format ?? STORE_FORMAT;
      if (existing.getMeta()?.format !== targetFormat) {
        existing.resetForFormat(targetFormat);
      }
      return existing;
    }
    const store = new MemoryHubStore(server, {
      pool: this,
      limits: this.defaultLimits,
      format: opts?.format ?? STORE_FORMAT,
    });
    this.stores.set(server, store);
    return store;
  }

  remove(server: string): void {
    this.stores.delete(server);
  }

  totalUsage(): StoreUsage {
    let textBytes = 0;
    let fileBytes = 0;
    for (const s of this.stores.values()) {
      const u = s.usage();
      textBytes += u.textBytes;
      fileBytes += u.fileBytes;
    }
    return { textBytes, fileBytes, totalBytes: textBytes + fileBytes };
  }

  pruneAll(limits?: StoreLimits): string[] {
    const merged = { ...this.defaultLimits, ...limits };
    const maxText = merged.maxTextBytes ?? STORE_MAX_TEXT_BYTES;
    const maxFiles = effectiveFileLimit(
      merged.maxFileBytes ?? STORE_MAX_FILE_BYTES_PHONE,
      merged.freeSpaceBytes,
      merged.freeSpaceRatio ?? STORE_FREE_SPACE_RATIO,
    );

    // 1. Evict text (views and chat messages) oldest use first across all servers.
    let textTotal = 0;
    const textCandidates: EvictableText[] = [];
    for (const store of this.stores.values()) {
      textTotal += store._textBytes();
      for (const c of store._textEvictionCandidates()) textCandidates.push(c);
    }
    if (textTotal > maxText) {
      textCandidates.sort((a, b) => a.usedAt - b.usedAt);
      for (const c of textCandidates) {
        if (textTotal <= maxText) break;
        if (c.kind === "view") {
          c.store.deleteView(c.key);
          textTotal -= c.bytes;
        } else {
          const freed = c.store._evictChatMessages(c.chatId);
          textTotal -= freed;
        }
      }
    }

    // 2. Evict files oldest use first across all servers.
    let fileTotal = 0;
    const fileCandidates: EvictableFile[] = [];
    for (const store of this.stores.values()) {
      for (const f of store._allFiles()) {
        fileTotal += f.bytes;
        fileCandidates.push({ store, sha256: f.sha256, usedAt: f.usedAt, bytes: f.bytes });
      }
    }
    const evictedFiles: string[] = [];
    if (fileTotal > maxFiles) {
      fileCandidates.sort((a, b) => a.usedAt - b.usedAt);
      for (const f of fileCandidates) {
        if (fileTotal <= maxFiles) break;
        f.store.deleteFile(f.sha256);
        fileTotal -= f.bytes;
        evictedFiles.push(f.sha256);
      }
    }
    return evictedFiles;
  }
}

/**
 * In-memory `HubStore` for tests. Supports format mismatch reset, atomic
 * message+messageAt commits, crash simulation hooks, and shared pool limits.
 */
export class MemoryHubStore implements HubStore {
  readonly server: string;
  private meta: StoreMeta | null;
  private chats = new Map<number, StoredChatRow>();
  private messages = new Map<number, Map<number, StoredMessageRow>>();
  private views = new Map<string, StoredView>();
  private files = new Map<string, StoredFile>();
  private readonly pool: MemoryStorePool | null;
  private readonly defaultLimits: StoreLimits;
  destroyed = false;

  constructor(
    server: string,
    opts?: { pool?: MemoryStorePool; limits?: StoreLimits; format?: number },
  ) {
    this.server = server;
    this.pool = opts?.pool ?? null;
    this.defaultLimits = opts?.limits ?? {};
    this.meta = {
      server,
      bootId: null,
      format: opts?.format ?? STORE_FORMAT,
      messageAt: 0,
    };
  }

  /** Simulates reopening the store when the on-disk format differs: wipes and recreates. */
  resetForFormat(format = STORE_FORMAT): void {
    this.chats.clear();
    this.messages.clear();
    this.views.clear();
    this.files.clear();
    this.destroyed = false;
    this.meta = { server: this.server, bootId: null, format, messageAt: 0 };
  }

  getMeta(): StoreMeta | null {
    return this.meta ? { ...this.meta } : null;
  }

  setMeta(patch: Partial<Pick<StoreMeta, "bootId" | "messageAt">>): void {
    if (!this.meta) return;
    const bootChanged = patch.bootId !== undefined && this.meta.bootId !== patch.bootId;
    if (patch.bootId !== undefined) this.meta.bootId = patch.bootId;
    if (patch.messageAt !== undefined) this.meta.messageAt = patch.messageAt;
    if (bootChanged) {
      for (const v of this.views.values()) v.seen = null;
    }
  }

  listChats(): Chat[] {
    return [...this.chats.values()]
      .sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "") || b.id - a.id)
      .map((r) => JSON.parse(r.json) as Chat);
  }

  getChat(id: number): Chat | null {
    const row = this.chats.get(id);
    return row ? (JSON.parse(row.json) as Chat) : null;
  }

  putChats(chats: readonly Chat[], now: number): void {
    for (const c of chats) {
      const prev = this.chats.get(c.id);
      const json = JSON.stringify(c);
      this.chats.set(c.id, {
        id: c.id,
        parentId: c.parent_chat_id ?? null,
        lastAt: c.updated_at ?? c.created_at ?? null,
        openedAt: prev?.openedAt ?? now,
        json,
        bytes: utf8Bytes(json),
      });
    }
  }

  deleteChat(id: number): void {
    this.chats.delete(id);
    this.messages.delete(id);
  }

  touchChatOpened(chatId: number, now: number): void {
    const row = this.chats.get(chatId);
    if (row) row.openedAt = now;
  }

  listMessages(chatId: number, opts?: { before?: number; limit?: number }): ChatMessage[] {
    const byId = this.messages.get(chatId);
    if (!byId || byId.size === 0) return [];
    let rows = [...byId.values()].sort((a, b) => a.id - b.id);
    if (opts?.before !== undefined) {
      rows = rows.filter((r) => r.id < opts.before!);
    }
    if (opts?.limit !== undefined && rows.length > opts.limit) {
      rows = rows.slice(rows.length - opts.limit);
    }
    return rows.map((r) => JSON.parse(r.json) as ChatMessage);
  }

  putMessages(chatId: number, messages: readonly ChatMessage[], messageAt?: number): void {
    if (messages.length === 0 && messageAt === undefined) return;
    // Stage into a snapshot so an exception leaves neither messages nor messageAt partially written.
    const prevMap = this.messages.get(chatId);
    const nextMap = new Map(prevMap);
    for (const m of messages) {
      const json = JSON.stringify(m);
      nextMap.set(m.id, { chatId, id: m.id, json, bytes: utf8Bytes(json) });
    }
    this.messages.set(chatId, nextMap);
    if (this.meta && messageAt !== undefined && messageAt > this.meta.messageAt) {
      this.meta.messageAt = messageAt;
    }
  }

  deleteMessage(chatId: number, id: number): void {
    this.messages.get(chatId)?.delete(id);
  }

  getView(key: string): StoredView | null {
    const v = this.views.get(key);
    return v ? { ...v } : null;
  }

  findLatestView(kind: string, match: (key: string) => boolean): StoredView | null {
    let best: StoredView | null = null;
    for (const v of this.views.values()) {
      if (v.kind !== kind || !match(v.key)) continue;
      if (!best || v.readAt > best.readAt) best = v;
    }
    return best ? { ...best } : null;
  }

  putView(view: StoredView): void {
    this.views.set(view.key, { ...view });
  }

  touchViewUsed(key: string, usedAt: number): void {
    const v = this.views.get(key);
    if (v) v.usedAt = usedAt;
  }

  deleteView(key: string): void {
    this.views.delete(key);
  }

  getFile(sha256: string): StoredFile | null {
    const f = this.files.get(sha256);
    return f ? { ...f } : null;
  }

  putFile(file: StoredFile): void {
    this.files.set(file.sha256, { ...file });
  }

  touchFileUsed(sha256: string, usedAt: number): void {
    const f = this.files.get(sha256);
    if (f) f.usedAt = usedAt;
  }

  deleteFile(sha256: string): void {
    this.files.delete(sha256);
  }

  usage(): StoreUsage {
    const textBytes = this._textBytes();
    let fileBytes = 0;
    for (const f of this.files.values()) fileBytes += f.bytes;
    return { textBytes, fileBytes, totalBytes: textBytes + fileBytes };
  }

  prune(limits?: StoreLimits): string[] {
    if (this.pool) return this.pool.pruneAll(limits);
    const merged = { ...this.defaultLimits, ...limits };
    const maxText = merged.maxTextBytes ?? STORE_MAX_TEXT_BYTES;
    const maxFiles = effectiveFileLimit(
      merged.maxFileBytes ?? STORE_MAX_FILE_BYTES_PHONE,
      merged.freeSpaceBytes,
      merged.freeSpaceRatio ?? STORE_FREE_SPACE_RATIO,
    );

    let textTotal = this._textBytes();
    if (textTotal > maxText) {
      const candidates = this._textEvictionCandidates().sort((a, b) => a.usedAt - b.usedAt);
      for (const c of candidates) {
        if (textTotal <= maxText) break;
        if (c.kind === "view") {
          this.deleteView(c.key);
          textTotal -= c.bytes;
        } else {
          textTotal -= this._evictChatMessages(c.chatId);
        }
      }
    }

    let fileTotal = 0;
    for (const f of this.files.values()) fileTotal += f.bytes;
    const evicted: string[] = [];
    if (fileTotal > maxFiles) {
      const ordered = [...this.files.values()].sort((a, b) => a.usedAt - b.usedAt);
      for (const f of ordered) {
        if (fileTotal <= maxFiles) break;
        this.files.delete(f.sha256);
        fileTotal -= f.bytes;
        evicted.push(f.sha256);
      }
    }
    return evicted;
  }

  clear(): string[] {
    const evicted = [...this.files.keys()];
    this.chats.clear();
    this.messages.clear();
    this.views.clear();
    this.files.clear();
    if (this.meta) {
      this.meta = { ...this.meta, bootId: null, messageAt: 0 };
    }
    return evicted;
  }

  destroy(): string[] {
    const evicted = this.clear();
    this.meta = null;
    this.destroyed = true;
    this.pool?.remove(this.server);
    return evicted;
  }

  /** @internal */
  _textBytes(): number {
    let total = 0;
    for (const c of this.chats.values()) total += c.bytes;
    for (const mMap of this.messages.values()) {
      for (const m of mMap.values()) total += m.bytes;
    }
    for (const v of this.views.values()) total += v.bytes;
    return total;
  }

  /** @internal */
  _textEvictionCandidates(): EvictableText[] {
    const out: EvictableText[] = [];
    for (const v of this.views.values()) {
      out.push({ kind: "view", store: this, key: v.key, usedAt: v.usedAt, bytes: v.bytes });
    }
    for (const [chatId, mMap] of this.messages) {
      if (mMap.size === 0) continue;
      let bytes = 0;
      for (const m of mMap.values()) bytes += m.bytes;
      const usedAt = this.chats.get(chatId)?.openedAt ?? 0;
      out.push({ kind: "chat-messages", store: this, chatId, usedAt, bytes });
    }
    return out;
  }

  /** @internal */
  _evictChatMessages(chatId: number): number {
    const mMap = this.messages.get(chatId);
    if (!mMap) return 0;
    let bytes = 0;
    for (const m of mMap.values()) bytes += m.bytes;
    this.messages.delete(chatId);
    return bytes;
  }

  /** @internal */
  _allFiles(): StoredFile[] {
    return [...this.files.values()];
  }

  /** Snapshot helper for crash-testing: clones the current committed state. */
  cloneCommitted(): MemoryHubStore {
    const copy = new MemoryHubStore(this.server, { limits: this.defaultLimits, format: this.meta?.format ?? STORE_FORMAT });
    copy.meta = this.meta ? { ...this.meta } : null;
    for (const [id, c] of this.chats) copy.chats.set(id, { ...c });
    for (const [cid, mMap] of this.messages) {
      const next = new Map<number, StoredMessageRow>();
      for (const [mid, m] of mMap) next.set(mid, { ...m });
      copy.messages.set(cid, next);
    }
    for (const [k, v] of this.views) copy.views.set(k, { ...v });
    for (const [h, f] of this.files) copy.files.set(h, { ...f });
    return copy;
  }
}
