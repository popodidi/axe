/**
 * The global ⌘K hot search: one list ranked by a sort key, writable first
 * (bots' primary chats, threads, bots with no chat yet: picking one opens
 * it), read-only bot-to-bot chats after; last activity (newest first)
 * orders within a rank.
 *
 * Small documented query grammar (`parseCmdkQuery`):
 * - `bot:` / `bot:alex` / `bot: alex` restricts to bot/direct chats (including
 *   unchatted bots).
 * - `thread:` / `thread:canvas` / `thread: canvas` restricts to threads
 *   (matching thread title, parent bot or parent chat title).
 * - Prefixes are case-insensitive and only recognized at the start of the
 *   query. Ordinary text (including URLs like `https://...`, `error: 500`, or
 *   unsupported prefixes like `task:3927`) is searched literally as unprefixed
 *   text. Repeated or combined prefixes (e.g. `bot: thread:foo`) apply the
 *   first scope and keep the remainder literally as the search term without
 *   silently dropping tokens.
 *
 * The list is the server's (`GET /api/chats?q=&kind=&cursor=&limit=`): the
 * first page on open (or on bare `bot:` / `thread:`), the next as the list
 * nears its end, and a new search ~200 ms after typing stops (stale replies
 * dropped). For backward compatibility with older servers that ignore `kind`,
 * `cmdkItems` also enforces the active filter client-side and auto-pages while
 * the viewport is unfilled.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  botsOf,
  isReadOnly,
  isThread,
  type BotSummary,
  type Chat,
  type ChatSearchKind,
  type SearchItem,
  type SearchKind,
} from "../../shared/api-types";
import { useHubChatSearch, useHubResourceSearch } from "../hub-client";
import { botState, WorkingGlyph, type BotState } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import { chatTitle } from "./chat-surface";
import styles from "./cmdk.module.css";

/** Supported ⌘K scope filters. */
export type CmdkFilter = "bot" | "thread";

/** Parsed ⌘K query: optional single leading scope prefix + remaining search term. */
export type ParsedCmdkQuery = {
  filter: CmdkFilter | null;
  chatKind: ChatSearchKind | undefined;
  term: string;
};

const PREFIX_RE = /^\s*(bot|thread):(?:\s*(.*))?$/is;

/** Parses a ⌘K input string into an optional leading `bot:`/`thread:` filter
 * and trimmed search term. Colons in ordinary text, URLs, or unknown prefixes
 * are never treated as operators, and repeated/combined prefixes preserve the
 * remainder literally as the search term. */
export function parseCmdkQuery(raw: string): ParsedCmdkQuery {
  const m = PREFIX_RE.exec(raw);
  if (!m) return { filter: null, chatKind: undefined, term: raw.trim() };
  const filter = m[1].toLowerCase() as CmdkFilter;
  const term = (m[2] ?? "").trim();
  return { filter, chatKind: filter === "bot" ? "direct" : "thread", term };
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

/** Visual item kind for leading icon and metadata treatment. */
export type CmdkItemKind = "bot" | "thread" | "readonly" | "task" | "doc" | "blob" | "action";

/** A chat (and thread) to show, a bot (`bot`) whose chat to open first,
 * a global resource (`task`, `doc`, `blob`), or a shell command (`action`). */
export type CmdkItem = {
  id: string;
  kind: CmdkItemKind;
  label: string;
  /** Accessible / tooltip metadata (e.g. `Bot`, `Thread · cos`, `Task · #412 · in_progress`). */
  hint: string;
  /** Compact inline metadata shown in the row (parent bot for threads, kind/id/path/mime for resources). */
  meta: string;
  chat: number;
  thread: number | null;
  bot: string | null;
  /** Optional global resource metadata for `task`, `doc`, `blob` items. */
  resource?: {
    ref: string;
    kind: "task" | "doc" | "blob";
    id: string;
    name?: string;
  };
  /** True for read-only bot-to-bot chats/threads. */
  readonly?: boolean;
  /** Optional shell action (e.g. "take_over" for ⌘. in global search). */
  action?: "take_over";
  /** The sort key: -1 shell action, 0 writable (yours) / exact ref, 1 resources, 2 read-only (bot-to-bot). */
  rank: number;
  /** The bot's activity here, unread messages, the last activity. */
  state: BotState;
  unread: number;
  at: string | null;
};

const RESOURCE_KINDS: SearchKind[] = ["task", "doc", "blob"];
const RESOURCE_PREFIX_RE = /^(task|doc|blob):(?:\s*(.*))?$/is;
const HASH_TASK_RE = /^#(\d+)$/;

/** Parses an unprefixed ⌘K search term for global resource lookup (`GET /api/search`),
 * supporting both plain text and identifier lookups (`task:3927`, `#3927`, `doc:path`, `blob:sha`). */
export function parseResourceSearchQuery(term: string): {
  q: string;
  kinds: SearchKind[];
  exactPrefix: "task" | "doc" | "blob" | null;
} {
  const trimmed = term.trim();
  const m = RESOURCE_PREFIX_RE.exec(trimmed);
  if (m) {
    const kind = m[1].toLowerCase() as "task" | "doc" | "blob";
    return { q: (m[2] ?? "").trim(), kinds: [kind], exactPrefix: kind };
  }
  const h = HASH_TASK_RE.exec(trimmed);
  if (h) {
    return { q: h[1], kinds: ["task"], exactPrefix: "task" };
  }
  return { q: trimmed, kinds: RESOURCE_KINDS, exactPrefix: null };
}

/** Converts deduplicated `search.resources` items (`task`, `doc`, `blob`) into ⌘K rows. */
export function cmdkResourceItems(items: SearchItem[], query = "", exactPrefix: "task" | "doc" | "blob" | null = null): CmdkItem[] {
  const out: CmdkItem[] = [];
  const seen = new Set<string>();
  const qNorm = query.trim().toLowerCase();
  for (const item of items) {
    if (item.kind !== "task" && item.kind !== "doc" && item.kind !== "blob") continue;
    if (seen.has(item.ref)) continue;
    seen.add(item.ref);
    const exactId =
      qNorm.length > 0 &&
      (item.id.toLowerCase() === qNorm ||
        item.path_or_id.toLowerCase() === qNorm ||
        item.ref.toLowerCase() === qNorm ||
        exactPrefix === item.kind);
    if (item.kind === "task") {
      const label = cleanDisplayTitle(item.title) || `Task #${item.id}`;
      const detail = item.subtitle || `#${item.id}`;
      const meta = `Task · ${detail}`;
      out.push({
        id: `r-${encodeURIComponent(item.ref)}`,
        kind: "task",
        label,
        hint: meta,
        meta,
        chat: 0,
        thread: null,
        bot: null,
        resource: { ref: item.ref, kind: "task", id: item.id },
        rank: exactId ? 0 : 1,
        state: "idle",
        unread: 0,
        at: item.updated_at || null,
      });
    } else if (item.kind === "doc") {
      const label = item.title || item.path_or_id;
      const path = item.path_or_id || item.id;
      const meta = path && path !== label ? `Doc · ${path}` : "Doc";
      out.push({
        id: `r-${encodeURIComponent(item.ref)}`,
        kind: "doc",
        label,
        hint: path ? `Doc · ${path}` : "Doc",
        meta,
        chat: 0,
        thread: null,
        bot: null,
        resource: { ref: item.ref, kind: "doc", id: item.id },
        rank: exactId ? 0 : 1,
        state: "idle",
        unread: 0,
        at: item.updated_at || null,
      });
    } else {
      const label = item.title || item.id.slice(0, 12);
      const detail = item.subtitle || item.id.slice(0, 12);
      const meta = `Blob · ${detail}`;
      out.push({
        id: `r-${encodeURIComponent(item.ref)}`,
        kind: "blob",
        label,
        hint: meta,
        meta,
        chat: 0,
        thread: null,
        bot: null,
        resource: { ref: item.ref, kind: "blob", id: item.id, ...(item.title ? { name: item.title } : {}) },
        rank: exactId ? 0 : 1,
        state: "idle",
        unread: 0,
        at: item.updated_at || null,
      });
    }
  }
  return out;
}

/** Chats per page. */
export const CMDK_PAGE = 50;
/** The pause after typing before the server is asked. */
export const CMDK_DEBOUNCE_MS = 200;
/** Within this many px of the list's end, the next page loads. */
const NEAR_END_PX = 120;
/** ↓ within this many rows of the end loads the next page too. */
const NEAR_END_ROWS = 5;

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

const activity = (c: Chat) => ({ state: botState(c.status), unread: c.unread, at: c.updated_at });

/** Writable items first, read-only ones after, each rank in the order
 * given: `chats` in the server's order (it ranks the same way, then last
 * activity), then `fresh`, bots without a primary chat (`unchatted`), last
 * among the writable. When `filter` is set, enforces the type client-side as
 * defense-in-depth for older servers without `?kind=`. */
export function cmdkItems(chats: Chat[], me: string, fresh: BotSummary[] = [], filter: CmdkFilter | null = null): CmdkItem[] {
  const out: CmdkItem[] = [];
  for (const c of chats) {
    if (c.archived_at) continue;
    if (isThread(c)) {
      if (filter === "bot") continue;
      // Opened and never written in (task 3826): not a thread yet.
      if (!c.parent_chat_id || c.last_message == null) continue;
      const parent = chatTitle(c, me);
      const ro = isReadOnly(c, me);
      const title = c.title ? cleanDisplayTitle(c.title) : `Thread ${c.id}`;
      out.push({
        id: `t${c.id}`,
        kind: "thread",
        label: title,
        hint: ro ? `Thread · ${parent} · Read-only` : `Thread · ${parent}`,
        meta: ro ? `${parent} · Read-only` : parent,
        chat: c.parent_chat_id,
        thread: c.id,
        bot: null,
        readonly: ro,
        rank: ro ? 2 : 0,
        ...activity(c),
      });
    } else if (isReadOnly(c, me)) {
      if (filter === "thread") continue;
      if (botsOf(c).length < 2) continue;
      out.push({
        id: `c${c.id}`,
        kind: "readonly",
        label: chatTitle(c, me),
        hint: "Read-only",
        meta: "Read-only",
        chat: c.id,
        thread: null,
        bot: null,
        readonly: true,
        rank: 2,
        ...activity(c),
        unread: 0,
      });
    } else if (c.kind === "direct") {
      if (filter === "thread") continue;
      out.push({
        id: `c${c.id}`,
        kind: "bot",
        label: chatTitle(c, me),
        hint: "Bot",
        meta: "Bot",
        chat: c.id,
        thread: null,
        bot: null,
        rank: 0,
        ...activity(c),
      });
    }
  }
  if (filter !== "thread") {
    for (const b of fresh) {
      out.push({
        id: `b${b.name}`,
        kind: "bot",
        label: b.name,
        hint: "Start a chat",
        meta: "Start a chat",
        chat: 0,
        thread: null,
        bot: b.name,
        rank: 0,
        state: b.live_run !== null ? "working" : "idle",
        unread: 0,
        at: null,
      });
    }
  }
  // Stable: each rank keeps the order above.
  return out.sort((a, b) => a.rank - b.rank);
}

/** Distinct geometric glyphs per item type (non-mascot, recognizable without color). */
function KindGlyph({ kind }: { kind: CmdkItemKind }) {
  switch (kind) {
    case "bot":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2.75" />
          <path d="M5.75 10.25 8 5.25l2.25 5M6.5 8.75h3" />
        </svg>
      );
    case "thread":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M4.25 3.25v5.5a2 2 0 0 0 2 2h5.5" />
          <path d="M9.5 8.5 11.75 10.75 9.5 13" />
        </svg>
      );
    case "readonly":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M2.5 8s2.25-3.5 5.5-3.5S13.5 8 13.5 8s-2.25 3.5-5.5 3.5S2.5 8 2.5 8Z" />
          <circle cx="8" cy="8" r="1.5" />
        </svg>
      );
    case "task":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2.25" />
          <path d="M5.5 8.25 7.25 10 10.75 6" />
        </svg>
      );
    case "doc":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M4.25 2.5h5l3 3v8a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
          <path d="M9.25 2.5v3h3M5.75 8.25h4.5M5.75 10.75h3" />
        </svg>
      );
    case "blob":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M10.75 4.75 6.5 9a1.5 1.5 0 0 0 2.12 2.12l4.25-4.25a3 3 0 1 0-4.24-4.24L4.25 7a4.5 4.5 0 0 0 6.36 6.36l3.14-3.14" />
        </svg>
      );
    case "action":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M8.75 2.25 4.25 9h3.75l-.75 4.75L11.75 7H8l.75-4.75Z" />
        </svg>
      );
  }
}

/** The server's chats for `query` (and optional `chatKind`), page by page,
 * hosted in Main's data hub: the first page at once when the term is empty
 * (including bare `bot:` / `thread:`), else after `CMDK_DEBOUNCE_MS` of no
 * typing; `more()` loads the next. */
export function useChatPages(query: string, chatKind?: ChatSearchKind) {
  return useHubChatSearch(query, CMDK_DEBOUNCE_MS, CMDK_PAGE, chatKind);
}

/** The panel follows its content's height: set it in px (so it can ease),
 * from the content's natural height, on every change. The first height is
 * set at once. */
function useFitHeight() {
  const panel = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = panel.current;
    const c = content.current;
    if (!p || !c) return;
    // The panel's own border on top (its height is border-box).
    const fit = () => p.style.setProperty("--cmdk-height", `${c.offsetHeight + p.offsetHeight - p.clientHeight}px`);
    fit();
    // Ease only after the first height is on screen.
    const frame = requestAnimationFrame(() => p.setAttribute("data-fit", ""));
    if (typeof ResizeObserver !== "function") return () => cancelAnimationFrame(frame);
    const ro = new ResizeObserver(fit);
    ro.observe(c);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, []);
  return { panel, content };
}

function filterFromChatKind(kind: ChatSearchKind | null): CmdkFilter | null {
  if (kind === "direct") return "bot";
  if (kind === "thread") return "thread";
  return null;
}

export function Cmdk({
  me,
  fresh = [],
  activeDriver = null,
  splitIntent = null,
  onTakeOver,
  onPick,
  onClose,
}: {
  me: string;
  fresh?: BotSummary[];
  activeDriver?: { bot: string } | null;
  splitIntent?: { position: "right" | "bottom" } | null;
  onTakeOver?: () => void;
  onPick: (i: CmdkItem) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const { panel, content } = useFitHeight();
  const parsed = useMemo(() => parseCmdkQuery(q), [q]);
  const pages = useChatPages(parsed.term, parsed.chatKind);
  const resourceEnabled = parsed.filter === null && parsed.term.length > 0;
  const resQuery = useMemo(() => parseResourceSearchQuery(parsed.term), [parsed.term]);
  const resources = useHubResourceSearch({
    enabled: resourceEnabled,
    q: resQuery.q,
    kinds: resQuery.kinds,
    debounceMs: CMDK_DEBOUNCE_MS,
    allowEmpty: resQuery.exactPrefix !== null,
  });
  const settledFilter = filterFromChatKind(pages.chatKind);
  const done = pages.loaded && pages.next === null && pages.error === null;
  const resourceQueryMatches =
    resourceEnabled &&
    resources.loaded &&
    !resources.error &&
    !resources.unsupported &&
    resources.q.trim().toLowerCase() === resQuery.q.trim().toLowerCase();
  const shown = useMemo(() => {
    // Bots with no chat come after the last page, matched as the server
    // matches a bot member (excluded when filtering to threads).
    const term = pages.q.toLowerCase();
    const bots = done && settledFilter !== "thread" ? fresh.filter((b) => b.name.toLowerCase().includes(term)) : [];
    const items = cmdkItems(pages.chats, me, bots, settledFilter);
    if (resourceQueryMatches && settledFilter === null) {
      items.push(...cmdkResourceItems(resources.items, resQuery.q, resQuery.exactPrefix));
      items.sort((a, b) => a.rank - b.rank);
    }
    // Preserve global RC takeover action only in unfiltered search so it is
    // never misclassified as a bot or thread result.
    if (settledFilter === null && activeDriver && onTakeOver) {
      const label = `Take over from ${activeDriver.bot}`;
      if (!term || label.toLowerCase().includes(term)) {
        items.unshift({
          id: "rc-take-over",
          kind: "action",
          label,
          hint: "⌘.",
          meta: "⌘.",
          chat: 0,
          thread: null,
          bot: null,
          action: "take_over",
          rank: -1,
          state: "idle",
          unread: 0,
          at: null,
        });
      }
    }
    return items;
  }, [
    pages.chats,
    pages.q,
    settledFilter,
    me,
    fresh,
    done,
    activeDriver,
    onTakeOver,
    resourceQueryMatches,
    resources.items,
    resQuery.q,
    resQuery.exactPrefix,
  ]);
  const { more: moreChats } = pages;
  const { more: moreResources } = resources;
  const more = useCallback(() => {
    moreChats();
    if (resourceEnabled) moreResources();
  }, [moreChats, moreResources, resourceEnabled]);
  /** Loads the next page when the list's end is in (or near) view: on
   * scroll, and after a page that does not fill the list. */
  const nearEnd = useCallback(() => {
    const el = list.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_END_PX) more();
  }, [more]);
  useEffect(nearEnd, [nearEnd, shown.length]);
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  const activeIndex = shown.length > 0 ? Math.min(sel, shown.length - 1) : -1;
  const active = activeIndex >= 0 ? shown[activeIndex] : undefined;
  useEffect(() => {
    if (active) document.getElementById(`cmdk-${active.id}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const pick = (i: CmdkItem | undefined) => {
    if (!i) return;
    if (i.action === "take_over") {
      onTakeOver?.();
      onClose();
      return;
    }
    onPick(i);
  };
  const applyPrefix = (prefix: "bot:" | "thread:") => {
    setQ(prefix);
    setSel(0);
    input.current?.focus();
  };
  const clearFilter = () => {
    setQ(parsed.term);
    setSel(0);
    input.current?.focus();
  };
  const allResourcesDenied =
    resourceEnabled &&
    resources.loaded &&
    !resources.unsupported &&
    !resources.error &&
    Object.keys(resources.facets).length > 0 &&
    Object.values(resources.facets).every((f) => f.status === "denied");
  const allLoaded = pages.loaded && (!resourceEnabled || resources.loaded);
  const anyLoading = !pages.loaded || pages.loading || (resourceEnabled && (!resources.loaded || resources.loading));
  const emptyMessage = useMemo(() => {
    if (settledFilter === "bot") {
      return pages.q ? `No bots matching “${pages.q}”` : "No bots found";
    }
    if (settledFilter === "thread") {
      return pages.q ? `No threads matching “${pages.q}”` : "No threads found";
    }
    if (resourceEnabled && resources.unsupported) {
      return "No matches · Tasks, docs, and blobs search requires a newer server";
    }
    if (allResourcesDenied) {
      return "No accessible matches";
    }
    return "No matches";
  }, [settledFilter, pages.q, resourceEnabled, resources.unsupported, allResourcesDenied]);
  const dialogLabel = splitIntent
    ? splitIntent.position === "right"
      ? "Split right: global search"
      : "Split down: global search"
    : "Global search";
  return (
    <div
      className={styles.scrim}
      data-axe-layer=""
      data-hud-layer=""
      data-scrim=""
      data-testid="cmdk"
      onMouseDown={(e) => {
        // A press on the scrim, not one that started in the panel: focus
        // stays put until the close gives it back.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={panel}
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label={dialogLabel}
        data-testid="cmdk-panel"
        data-split-intent={splitIntent?.position}
      >
        <div ref={content} className={styles.content}>
          <div className={styles.searchRow}>
            <input
              ref={input}
              className={styles.input}
              role="combobox"
              aria-expanded="true"
              aria-controls="cmdk-list"
              aria-activedescendant={active ? `cmdk-${active.id}` : undefined}
              placeholder="Search chats, tasks, docs, and blobs…"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setSel(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel((s) => Math.min(Math.min(s, Math.max(0, shown.length - 1)) + 1, Math.max(0, shown.length - 1)));
                  if (activeIndex + 1 >= shown.length - NEAR_END_ROWS) more();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel((s) => Math.max(Math.min(s, Math.max(0, shown.length - 1)) - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  pick(active);
                }
              }}
            />
            <div className={styles.searchAffordance}>
              {parsed.filter ? (
                <span className={styles.activeFilter} data-testid="cmdk-active-filter" data-filter={parsed.filter}>
                  <span className={styles.activeFilterIcon} aria-hidden="true">
                    <KindGlyph kind={parsed.filter} />
                  </span>
                  <span>{parsed.filter === "bot" ? "Bots" : "Threads"}</span>
                  <button type="button" className={styles.clearFilter} aria-label="Clear filter" onClick={clearFilter}>
                    ×
                  </button>
                </span>
              ) : (
                q.trim() === "" && (
                  <>
                    <button
                      type="button"
                      tabIndex={-1}
                      className={styles.filterHint}
                      title="Filter to bots (bot:)"
                      onClick={() => applyPrefix("bot:")}
                    >
                      bot:
                    </button>
                    <button
                      type="button"
                      tabIndex={-1}
                      className={styles.filterHint}
                      title="Filter to threads (thread:)"
                      onClick={() => applyPrefix("thread:")}
                    >
                      thread:
                    </button>
                  </>
                )
              )}
            </div>
          </div>
          <ul id="cmdk-list" ref={list} role="listbox" className={styles.list} aria-label="Results" aria-busy={anyLoading} onScroll={nearEnd}>
            {!allLoaded && pages.error === null && shown.length === 0 && (
              <li className={styles.empty} role="status">
                <span>Loading…</span>
              </li>
            )}
            {allLoaded && pages.error === null && (!resourceEnabled || resources.error === null) && shown.length === 0 && (
              <li className={styles.empty} data-testid="cmdk-empty">
                <span>{emptyMessage}</span>
                {parsed.filter && (
                  <button type="button" className={styles.emptyAction} onClick={clearFilter}>
                    Clear filter
                  </button>
                )}
              </li>
            )}
            {shown.map((i, n) => (
              <li
                key={i.id}
                id={`cmdk-${i.id}`}
                role="option"
                aria-selected={n === activeIndex}
                data-kind={i.kind}
                data-resource-ref={i.resource?.ref}
                data-unread={i.unread > 0 ? "" : undefined}
                data-readonly={i.readonly ? "" : undefined}
                className={styles.item}
                title={`${i.label} · ${i.hint}`}
                onMouseEnter={() => setSel(n)}
                onClick={() => pick(i)}
              >
                <span className={styles.main}>
                  {i.kind === "bot" ? (
                    <BotMonogram name={i.label} size="cmdk" working={i.state === "working"} selected={n === activeIndex} />
                  ) : (
                    <span className={styles.icon} data-kind={i.kind} aria-hidden="true">
                      <KindGlyph kind={i.kind} />
                    </span>
                  )}
                  <span className={styles.label} data-label="">
                    {i.label}
                  </span>
                </span>
                <span className={styles.side}>
                  {i.state === "working" && (
                    <span className={styles.working} aria-label="Working">
                      <WorkingGlyph />
                    </span>
                  )}
                  {i.unread > 0 && (
                    <span className={styles.unread} aria-label={`${i.unread} unread`}>
                      {i.unread}
                    </span>
                  )}
                  <span className={styles.hint} data-hint="" data-kind={i.kind}>
                    {i.meta}
                  </span>
                  {ago(i.at) && (
                    <time className={styles.ago} dateTime={i.at ?? undefined}>
                      {ago(i.at)}
                    </time>
                  )}
                </span>
              </li>
            ))}
            {(pages.loadingMore || (resourceEnabled && resources.loadingMore)) && (
              <li className={styles.empty} role="status">
                <span>Loading more…</span>
              </li>
            )}
            {pages.error !== null && <li className={styles.empty}>Could not load chats: {pages.error}</li>}
            {resourceEnabled && resources.error !== null && (
              <li className={styles.empty} data-testid="cmdk-resource-error">
                Could not search resources: {resources.error}
              </li>
            )}
          </ul>
        </div>
      </div>
    </div>
  );
}
