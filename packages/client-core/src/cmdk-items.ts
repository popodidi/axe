/**
 * What a search finds and in which order: Desktop's ⌘K and the phone's search
 * ask the server the same (`cmdkAsks`) and list the same rows (`cmdkResults`).
 * Overviews are found by the same words in both; each client lists those it can
 * open. What only Desktop opens (settings, commands) is added there.
 */
import { botsOf, isReadOnly, isThread, type BotSummary, type Chat, type ChatSearchKind, type SearchFacet, type SearchItem, type SearchKind } from "@axe-os/api-types";
import { botState, chatTitle, cleanDisplayTitle, type BotState } from "./chat-list";
import { formatTaskStateLabel } from "./text";
import { WIDGETS, type NamedWidgetId } from "./widgets";
import { matchesStoreWidget, type StoreWidgetSummary } from "./store-widgets";
import { CMDK_FILTER_MAP, parseResourceSearchQuery, type CmdkFilter, type CmdkResourceKind } from "./cmdk-filters";

/** What a found row is. */
export type CmdkResultKind = "bot" | "thread" | "readonly" | "task" | "doc" | "blob" | "browser" | "overview" | "widget";

/** A chat (and thread) to show, a bot (`bot`) whose chat to open first,
 * a global resource (`task`, `doc`, `blob`), a web address (`browser`), a
 * built-in widget opened by name (`overview`) or a bot-made one (`widget`, its
 * manifest doc as `resource`). */
export type CmdkResult = {
  id: string;
  kind: CmdkResultKind;
  label: string;
  /** Accessible / tooltip metadata (e.g. `Bot`, `Thread · cos`, `Task · #412 · In progress`). */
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
  /** Optional validated `http:`/`https:` URL for `browser` items. */
  url?: string;
  /** The built-in widget an `overview` item opens. */
  overview?: NamedWidgetId;
  /** True for read-only bot-to-bot chats/threads. */
  readonly?: boolean;
  /** The sort key: -1 shell action, 0 writable (yours) / exact ref, 1 resources, 2 read-only (bot-to-bot). */
  rank: number;
  /** The bot's activity here, unread messages, the last activity. */
  state: BotState;
  unread: number;
  at: string | null;
};

/** Chats per page. */
export const CMDK_PAGE = 50;
/** The pause after typing before the server is asked. */
export const CMDK_DEBOUNCE_MS = 200;

export const CMDK_PLACEHOLDER = "Search chats, tasks, docs, and blobs…";
/** What the list says when it has no rows, or not all of them. */
export const CMDK_WORDS = {
  loading: "Loading…",
  loadingMore: "Loading more…",
  clearFilter: "Clear filter",
  chatsFailed: (error: string) => `Could not load chats: ${error}`,
  resourcesFailed: (error: string) => `Could not search resources: ${error}`,
};

/** The server writes a task as `#412 · in_progress`; its state reads as everywhere else. */
function taskDetail(subtitle: string): string {
  const [id, state, ...more] = subtitle.split(" · ");
  return [id, state && formatTaskStateLabel(state), ...more].filter(Boolean).join(" · ");
}

/** Converts deduplicated `search.resources` items (`task`, `doc`, `blob`) into ⌘K rows. */
export function cmdkResourceItems(items: SearchItem[], query = "", exactPrefix: CmdkResourceKind | null = null): CmdkResult[] {
  const out: CmdkResult[] = [];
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
      const detail = taskDetail(item.subtitle) || `#${item.id}`;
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

const activity = (c: Chat) => ({ state: botState(c.status), unread: c.unread, at: c.updated_at });

/** Writable items first, read-only ones after, each rank in the order
 * given: `chats` in the server's order (it ranks the same way, then last
 * activity), then `fresh`, bots without a primary chat (`unchatted`), last
 * among the writable. When `filter` is set, enforces the type client-side as
 * defense-in-depth for older servers without `?kind=`. */
export function cmdkItems(chats: Chat[], me: string, fresh: BotSummary[] = [], filter: CmdkFilter | null = null): CmdkResult[] {
  if (filter !== null && filter !== "bot" && filter !== "thread") return [];
  const out: CmdkResult[] = [];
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

/** What the server is asked for `q` under `filter`: chats, resources, both, or neither. */
export type CmdkAsks = {
  chats: { q: string; kind: ChatSearchKind | undefined } | null;
  resources: { q: string; kinds: SearchKind[]; exactPrefix: CmdkResourceKind | null } | null;
};

export function cmdkAsks(q: string, filter: CmdkFilter | null): CmdkAsks {
  const def = filter ? CMDK_FILTER_MAP[filter] : null;
  const chats = def === null || def.source === "chat";
  const resources = def?.source === "resource" || (def === null && q.trim().length > 0);
  return {
    chats: chats ? { q: q.trim(), kind: def?.chatKind } : null,
    resources: resources ? parseResourceSearchQuery(q, def?.resourceKind ?? null) : null,
  };
}

/** The chats that came last, and what was asked for them: they stay while the next ones load. */
export type CmdkChats = { q: string; chatKind: ChatSearchKind | null; chats: Chat[]; next: string | null; loaded: boolean; error: string | null };
/** The resources that came last, and what was asked for them (`kindsKey`: the kinds, joined with a comma). */
export type CmdkResources = { q: string; kindsKey: string; items: SearchItem[]; facets: Record<string, SearchFacet>; loaded: boolean; error: string | null };

/** Whether the resources answer what is asked now; an older answer is not shown for newer words. */
export const cmdkAnswers = (asks: CmdkAsks, got: CmdkResources): boolean =>
  asks.resources !== null && got.loaded && !got.error && got.kindsKey === asks.resources.kinds.join(",") && got.q.trim().toLowerCase() === asks.resources.q.trim().toLowerCase();

/** The filter the listed chats were asked under. */
export const cmdkSettledFilter = (asks: CmdkAsks, chats: CmdkChats): CmdkFilter | null =>
  asks.chats === null ? null : chats.chatKind === "direct" ? "bot" : chats.chatKind === "thread" ? "thread" : null;

/** The rows for `filter`: chats, then by rank the resources that answer the same words. `fresh`: bots with no chat yet. */
export function cmdkResults(s: { filter: CmdkFilter | null; asks: CmdkAsks; me: string; fresh: BotSummary[]; chats: CmdkChats; resources: CmdkResources }): CmdkResult[] {
  const { filter, asks, chats, resources } = s;
  const found = cmdkAnswers(asks, resources) ? cmdkResourceItems(resources.items, asks.resources!.q, asks.resources!.exactPrefix) : [];
  if (asks.chats === null) return found.filter((item) => item.kind === filter);
  const settled = cmdkSettledFilter(asks, chats);
  // Bots with no chat come after the last page, matched as the server
  // matches a bot member (excluded when filtering to threads).
  const term = chats.q.toLowerCase();
  const done = chats.loaded && chats.next === null && chats.error === null;
  const bots = done && settled !== "thread" ? s.fresh.filter((b) => b.name.toLowerCase().includes(term)) : [];
  const items = cmdkItems(chats.chats, s.me, bots, settled);
  if (filter === null && settled === null) items.push(...found);
  return items.sort((a, b) => a.rank - b.rank);
}

/** The row that opens a typed web address. */
export const cmdkWebItem = (target: { url: string; display: string }): CmdkResult => ({
  id: "open-browser-url",
  kind: "browser",
  label: target.display,
  hint: "Web page",
  meta: "Web page",
  chat: 0,
  thread: null,
  bot: null,
  url: target.url,
  rank: 0,
  state: "idle",
  unread: 0,
  at: null,
});

/** The built-in widgets that open by name: the overviews and Terminal. */
export const CMDK_OVERVIEWS: readonly { overview: NamedWidgetId; label: string; hint: string; words: string }[] = WIDGETS.flatMap((w) =>
  "search" in w ? [{ overview: w.id, label: w.title, ...w.search }] : [],
);

/** Whether every token of `raw` is a word of `words` or a prefix of one of at least 4 characters
 * (case-insensitive), so a bot named `cos` never offers "Cost & Usage". */
export function matchesOverviewQuery(raw: string, words: string): boolean {
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const list = words.split(" ");
  return tokens.every((tok) => list.some((w) => w === tok || (tok.length >= 4 && w.startsWith(tok))));
}

const overviewItem = (v: (typeof CMDK_OVERVIEWS)[number]): CmdkResult => ({
  id: `open-${v.overview.slice("axe.".length)}-view`,
  kind: "overview",
  label: v.label,
  hint: v.hint,
  meta: v.hint,
  chat: 0,
  thread: null,
  bot: null,
  overview: v.overview,
  rank: 0,
  state: "idle",
  unread: 0,
  at: null,
});

/** The overviews `query` names, before the other results. */
export const cmdkOverviewItems = (query: string): CmdkResult[] => CMDK_OVERVIEWS.filter((v) => matchesOverviewQuery(query, v.words)).map(overviewItem);

/** The overviews under the Widgets filter: all of them for an empty `query`,
 * else matched as store widgets are; "Built-in" sets the rows apart. */
export const cmdkBundledWidgetItems = (query = ""): CmdkResult[] =>
  CMDK_OVERVIEWS.filter((v) => matchesStoreWidget({ id: v.overview, title: `${v.label} ${v.words}` }, query)).map((v) => ({ ...overviewItem(v), meta: `Built-in · ${v.hint}` }));

/** Bot-made widgets matching `query` as rows; picking one opens its
 * `widget:<id>` ref, which mounts the widget . */
export function cmdkWidgetItems(widgets: StoreWidgetSummary[], query = ""): CmdkResult[] {
  const qNorm = query.trim().toLowerCase();
  return widgets
    .filter((c) => matchesStoreWidget(c, query))
    .map((c) => ({
      id: `widget-${c.id}`,
      kind: "widget" as const,
      label: c.title || c.id,
      hint: `Widget · ${c.id} · v${c.version}`,
      meta: `Widget · ${c.id}`,
      chat: 0,
      thread: null,
      bot: null,
      resource: { ref: `widget:${c.id}`, kind: "doc" as const, id: c.path },
      rank: qNorm && (c.id === qNorm || c.title.toLowerCase() === qNorm) ? 0 : 1,
      state: "idle" as const,
      unread: 0,
      at: c.updatedAt || null,
    }));
}

/** What an empty list says; `q`: the words that were asked. */
export function cmdkEmptyMessage(filter: CmdkFilter | null, q: string, asks: CmdkAsks, resources: CmdkResources): string {
  const facets = Object.values(resources.facets);
  const answered = asks.resources !== null && resources.loaded && resources.kindsKey === asks.resources.kinds.join(",") && !resources.error;
  if (answered && facets.length > 0 && facets.every((f) => f.status === "denied")) return "No accessible matches";
  return filter ? CMDK_FILTER_MAP[filter].emptyMessage(q.trim()) : "No matches";
}
