/**
 * The chat list, as every client shows it: which chats, in which order, and
 * in which words. Each client draws the rows its own way.
 */
import { botsOf, chatWith, isReadOnly, isThread, renameableBot, type BotSummary, type Chat } from "@axe-os/api-types";

export type BotState = "working" | "waiting" | "idle" | "archived";

export const STATE_LABEL: Record<BotState, string> = {
  working: "Working…",
  waiting: "Waiting to start",
  idle: "Idle",
  archived: "Archived",
};

/** `queued` (a wake not yet delivered) reads as waiting. */
export function botState(status: string | null | undefined): BotState {
  if (status === "working") return "working";
  if (status === "queued") return "waiting";
  if (status === "archived") return "archived";
  return "idle";
}

/** "now", "5m", "3h", "2d": how long ago, short. */
export function ago(at: string | null, now = Date.now()): string {
  const t = at ? Date.parse(at) : NaN;
  if (Number.isNaN(t)) return "";
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** Strips inline/prefix markdown syntax from display titles without mutating
 * stored content, while preserving plain/explicit titles (including snake_case
 * identifiers, math expressions, and punctuation). */
export function cleanDisplayTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  let s = trimmed;
  s = s.replace(/^(?:>\s*)+/, "");
  s = s.replace(/^#{1,6}\s+/, "");
  s = s.replace(/!?\[([^\]]+)\]\([^)]*\)?/g, "$1");
  for (let pass = 0; pass < 2; pass++) {
    s = s.replace(/`([^`]+)`/g, "$1");
    s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
    s = s.replace(/(^|[\s([{"'“‘])__([^_\s](?:[^_]*[^_\s])?)__(?=$|[\s.,;:!?)\]}"'”’])/g, "$1$2");
    s = s.replace(/~~([^~]+)~~/g, "$1");
    s = s.replace(/(^|[\s([{"'“‘])\*([^*\s](?:[^*]*[^*\s])?)\*(?=$|[\s.,;:!?)\]}"'”’])/g, "$1$2");
    s = s.replace(/(^|[\s([{"'“‘])_([^_\s](?:[^_]*[^_\s])?)_(?=$|[\s.,;:!?)\]}"'”’])/g, "$1$2");
  }
  // Unclosed trailing bold/code markers from 80-char auto-derived truncation.
  s = s.replace(/(^|[\s([{"'“‘])\*\*([^*\s][^*]*)$/, "$1$2");
  s = s.replace(/(^|[\s([{"'“‘])`([^`\s][^`]*)$/, "$1$2");
  s = s.replace(/\s+/g, " ").trim();
  return s || trimmed;
}

export function displayThreadTitle(t: Pick<Chat, "id" | "title">): string {
  const cleaned = t.title ? cleanDisplayTitle(t.title) : "";
  return cleaned || `Thread #${t.id}`;
}

export function chatTitle(chat: Chat, me: string) {
  const bots = botsOf(chat);
  if (isReadOnly(chat, me) && bots.length >= 2) return `${bots[0]} ↔ ${bots[1]}`;
  return bots[0] ?? chat.title ?? `chat ${chat.id}`;
}

/** Derives 1–2 uppercase initials deterministically from a bot or chat name. */
export function botInitials(raw: string): string {
  const cleaned = raw.trim().replace(/^bot:/i, "").trim();
  if (!cleaned) return "?";
  const parts = cleaned
    .split(/[-_\s./:]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0]!)[0] ?? "";
    const b = Array.from(parts[1]!)[0] ?? "";
    return (a + b).toLocaleUpperCase();
  }
  const token = parts[0] ?? cleaned;
  // Split camelCase if a single token has internal uppercase boundaries (e.g. "axeOs" -> "AO").
  const camel = token.match(/[A-Z][a-z0-9]*|[a-z0-9]+|[^\x00-\x7F]+/g);
  if (camel && camel.length >= 2) {
    const a = Array.from(camel[0])[0] ?? "";
    const b = Array.from(camel[1]!)[0] ?? "";
    return (a + b).toLocaleUpperCase();
  }
  const chars = Array.from(token);
  return chars.slice(0, 2).join("").toLocaleUpperCase() || "?";
}

/** Maximum inline threads shown beneath an expanded chat in the sidebar. */
export const INLINE_THREAD_LIMIT = 4;

export type ChatRailItem = {
  id: string;
  label: string;
  chatId: number | null;
  bot: string | null;
  /** The bot that renaming this chat renames, if it has one. */
  renames?: string | null;
  readOnly: boolean;
  state: BotState;
  /** The bot starts nothing until it is resumed. */
  paused?: boolean;
  unread: number;
  threadTotal: number;
  threadUnread: number;
  threadWorking: number;
  at: string | null;
};

export function pluralThreads(n: number): string {
  return n === 1 ? "1 thread" : `${n} threads`;
}

/** The row under a chat's few threads that opens the page of all of them. */
export const allThreadsLabel = (n: number) => `All ${pluralThreads(n)} · Filter…`;

/** What the page of all threads says when it lists none. */
export const noThreads = (query: string) => (query.trim() ? `No threads matching "${query.trim()}"` : "No threads yet");

/** Threads on one page of that list. */
export const THREAD_PAGE_SIZE = 50;

/** Whether a person may archive (or rename) a thread. */
export const canManageThread = (t: Chat, me: string) => !isReadOnly(t, me) && !t.archived_at;

/** Honest second-line context subtitle derived strictly from real chat/thread metadata. */
export function chatSubtitle(item: ChatRailItem): string {
  if (item.bot !== null) return item.paused ? "Paused" : "Start a chat";
  const working = item.state === "working" || item.threadWorking > 0;
  if (item.threadTotal > 0) {
    if (working) return `Working… · ${pluralThreads(item.threadTotal)}`;
    if (item.paused) return `${pluralThreads(item.threadTotal)} · Paused`;
    if (item.threadUnread > 0) return `${pluralThreads(item.threadTotal)} · ${item.threadUnread} unread`;
    return `${pluralThreads(item.threadTotal)} · Idle`;
  }
  if (working) return "Working…";
  if (item.paused) return "Paused";
  if (item.state === "waiting") return "Waiting to start";
  return "Idle";
}

/**
 * Stable activity comparator for threads:
 * 1. Unread (`unread > 0`) first — or the currently active thread whose
 *    read-induced reorder is temporarily deferred until navigation away
 *    (`retainedUnreadThreadId`).
 * 2. Last active time descending (`updated_at DESC`).
 * 3. Stable ID tiebreak (`id DESC`).
 * Never promotes an already-read thread based on selection or focus.
 */
export function compareThreadsByActivity(
  a: Chat,
  b: Chat,
  retainedUnreadThreadId: number | null = null,
): number {
  const aUnread = a.unread > 0 || (retainedUnreadThreadId !== null && a.id === retainedUnreadThreadId) ? 1 : 0;
  const bUnread = b.unread > 0 || (retainedUnreadThreadId !== null && b.id === retainedUnreadThreadId) ? 1 : 0;
  if (aUnread !== bUnread) return bUnread - aUnread;
  return b.updated_at.localeCompare(a.updated_at) || b.id - a.id;
}

/**
 * Shared thread filtering and ordering for both inline thread sublayers and
 * the full-sidebar thread browser page:
 * - Genuine removal, archive exclusion, and filter exclusion always win over
 *   temporary read-sort retention (never leaves ghost rows).
 * - Unread first (plus at most one active `retainedUnreadThreadId`), then
 *   last-active descending, with stable ID tiebreak.
 */
export function rankSidebarThreads(
  threads: Chat[],
  parentChatId: number,
  options: {
    query?: string;
    includeArchived?: boolean;
    limit?: number;
    retainedUnreadThreadId?: number | null;
  } = {},
): Chat[] {
  const { query = "", includeArchived = false, limit, retainedUnreadThreadId = null } = options;
  const term = query.trim().toLowerCase();
  const byId = new Map<number, Chat>();
  for (const t of threads) {
    if (t.parent_chat_id !== parentChatId) continue;
    if (!includeArchived && t.archived_at) continue;
    if (t.last_message == null) continue;
    if (term && !displayThreadTitle(t).toLowerCase().includes(term)) continue;
    byId.set(t.id, t);
  }
  const sorted = [...byId.values()].sort((a, b) => compareThreadsByActivity(a, b, retainedUnreadThreadId));
  return limit !== undefined ? sorted.slice(0, limit) : sorted;
}

/**
 * Ranks up to `limit` (`K = 4`) inline threads for a parent chat:
 * - Non-archived, non-empty threads belonging to `parentChatId`.
 * - Unread first (respecting deferred read-sort retention for an active
 *   previously-unread thread), then last-active descending, with stable ID tiebreak.
 * - Never injects or promotes an already-read selected/focused thread.
 */
export function rankInlineThreads(
  threads: Chat[],
  parentChatId: number,
  _activeThread?: Chat | null,
  limit = INLINE_THREAD_LIMIT,
  retainedUnreadThreadId: number | null = null,
): Chat[] {
  return rankSidebarThreads(threads, parentChatId, {
    includeArchived: false,
    limit,
    retainedUnreadThreadId,
  });
}

/**
 * Local-only presentation state that defers read-induced reordering for an
 * active thread that was unread when opened, until the user navigates away
 * (or the thread is archived / profile switches). Never persisted.
 */
export type RetainedUnreadThread = {
  profileId: string | undefined;
  threadId: number;
  parentChatId: number | null;
};

export function sameRetainedUnread(a: RetainedUnreadThread | null, b: RetainedUnreadThread | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.profileId === b.profileId && a.threadId === b.threadId && a.parentChatId === b.parentChatId;
}

export function nextRetainedUnreadThread(
  prev: RetainedUnreadThread | null,
  params: {
    profileId: string | undefined;
    activeThread: Chat | null;
    chats: Chat[];
  },
): RetainedUnreadThread | null {
  const { profileId, activeThread, chats } = params;
  const scopedPrev = prev && prev.profileId === profileId ? prev : null;
  if (!activeThread) return null;

  const live = chats.find((c) => c.id === activeThread.id) ?? activeThread;
  if (live.archived_at) return null;

  const parentChatId = live.parent_chat_id ?? activeThread.parent_chat_id ?? null;
  if (scopedPrev && scopedPrev.threadId === activeThread.id) {
    return scopedPrev.parentChatId === parentChatId
      ? scopedPrev
      : { profileId, threadId: activeThread.id, parentChatId };
  }

  if (live.unread > 0 || activeThread.unread > 0) {
    return { profileId, threadId: activeThread.id, parentChatId };
  }
  return null;
}

/**
 * Writable primary chats first (unread first, then last-active descending,
 * stable ID tiebreak), then unchatted bots, then read-only bot-to-bot chats
 * (last-active descending, stable ID tiebreak).
 */
export function chatRailItems(
  chats: Chat[],
  me: string,
  fresh: BotSummary[] = [],
  retainedUnreadParentId: number | null = null,
): ChatRailItem[] {
  const writable: ChatRailItem[] = [];
  const readOnly: ChatRailItem[] = [];
  for (const c of chats) {
    if (c.archived_at || isThread(c)) continue;
    const rollup = c.thread_summary ?? { total: 0, unread: 0, working: 0 };
    if (isReadOnly(c, me)) {
      if (botsOf(c).length < 2) continue;
      readOnly.push({
        id: `c${c.id}`,
        label: chatTitle(c, me),
        chatId: c.id,
        bot: null,
        readOnly: true,
        state: botState(c.status),
        unread: 0,
        threadTotal: rollup.total,
        threadUnread: 0,
        threadWorking: rollup.working,
        at: c.updated_at,
      });
    } else {
      writable.push({
        id: `c${c.id}`,
        label: chatTitle(c, me),
        chatId: c.id,
        bot: null,
        renames: renameableBot(c, me),
        readOnly: false,
        state: botState(c.status),
        unread: c.unread,
        threadTotal: rollup.total,
        threadUnread: rollup.unread,
        threadWorking: rollup.working,
        at: c.updated_at,
      });
    }
  }
  writable.sort((a, b) => {
    const aUnread =
      a.unread + a.threadUnread > 0 || (retainedUnreadParentId !== null && a.chatId === retainedUnreadParentId) ? 1 : 0;
    const bUnread =
      b.unread + b.threadUnread > 0 || (retainedUnreadParentId !== null && b.chatId === retainedUnreadParentId) ? 1 : 0;
    if (aUnread !== bUnread) return bUnread - aUnread;
    const byAt = (b.at ?? "").localeCompare(a.at ?? "");
    if (byAt !== 0) return byAt;
    return (b.chatId ?? 0) - (a.chatId ?? 0);
  });
  readOnly.sort((a, b) => {
    const byAt = (b.at ?? "").localeCompare(a.at ?? "");
    if (byAt !== 0) return byAt;
    return (b.chatId ?? 0) - (a.chatId ?? 0);
  });
  const unchattedItems: ChatRailItem[] = fresh.map((b) => ({
    id: `b${b.name}`,
    label: b.name,
    chatId: null,
    bot: b.name,
    readOnly: false,
    state: b.live_run !== null ? "working" : "idle",
    unread: 0,
    threadTotal: 0,
    threadUnread: 0,
    threadWorking: 0,
    at: null,
  }));
  return [...writable, ...unchattedItems, ...readOnly];
}

/** The bot a row is about: the one its chat is with, or one without a chat yet. */
export const railBot = (item: ChatRailItem): string | null => item.renames ?? item.bot;

/**
 * The rows for `bots`: a paused bot's says so, and an archived bot's is left
 * out once it is read (it is brought back in Settings). Before the bots are known nothing is.
 */
export function withBots(items: readonly ChatRailItem[], bots: readonly BotSummary[] | undefined): ChatRailItem[] {
  if (!bots) return [...items];
  const by = new Map(bots.map((b) => [b.name, b]));
  return items.flatMap((i) => {
    const b = by.get(railBot(i) ?? "");
    if (b?.archived && i.unread + i.threadUnread === 0) return [];
    return [b?.state === "paused" ? { ...i, paused: true } : i];
  });
}

/** The bots that are not archived, in the order of those rows. */
export function botsInOrder(bots: readonly BotSummary[], chats: Chat[], me: string): BotSummary[] {
  const there = bots.filter((b) => !b.archived);
  const at = new Map<string, number>();
  for (const i of chatRailItems(chats, me, [...there])) {
    const name = railBot(i);
    if (name !== null && !at.has(name)) at.set(name, at.size);
  }
  return [...there].sort((a, b) => (at.get(a.name) ?? 0) - (at.get(b.name) ?? 0));
}

/** A bot New chat offers. `chatId` null: there is no chat with it yet. */
export type NewChatBot = { name: string; chatId: number | null; paused: boolean };

/**
 * The bots a chat can be started or gone on with: those without a chat first,
 * then the others in the chat list's order. `query` narrows them by name.
 */
export function newChatBots(bots: readonly BotSummary[], chats: Chat[], me: string, query = ""): NewChatBot[] {
  const term = query.trim().toLowerCase();
  const all = botsInOrder(bots, chats, me)
    .filter((b) => b.name.toLowerCase().includes(term))
    .map((b) => ({ name: b.name, chatId: chatWith(chats, b.name, me)?.id ?? null, paused: b.state === "paused" }));
  return [...all.filter((b) => b.chatId === null), ...all.filter((b) => b.chatId !== null)];
}

/** What a chat with nothing in it says. */
export const startWith = (bot: string) => `Start a conversation with ${bot}`;

/** What to tell when the server did not give a chat with `bot`. */
export const chatNotOpened = (bot: string, why: string) => `Could not open a chat with ${bot}: ${why}`;
