/**
 * Shared ⌘K search filter registry and query grammar.
 *
 * Every entry corresponds to an actually searchable primitive backed by the
 * existing DataHub views (`chats.search`, `search.resources`, or the
 * bundled overviews plus the `widgets/` doc listing for widgets). No speculative kinds.
 */
import type { ChatSearchKind, SearchKind } from "@axe-os/api-types";

/** The kinds a search can filter to. */
export const SEARCH_FILTERS = ["bot", "thread", "task", "doc", "blob", "widget"] as const;

/** Supported ⌘K kind filters across chat and global resource search. */
export type CmdkFilter = (typeof SEARCH_FILTERS)[number];

/** Backing DataHub view family for a filter. */
export type CmdkFilterSource = "chat" | "resource" | "widget";

/** Resource kinds searchable via `GET /api/search` in ⌘K. */
export type CmdkResourceKind = Extract<SearchKind, "task" | "doc" | "blob">;

export type CmdkFilterDef = {
  /** Canonical kind identifier. */
  id: CmdkFilter;
  /** Readable label rendered in pills and filter suggestions. */
  label: string;
  /** Canonical singular prefix (e.g. `bot:`, `task:`). */
  prefix: `${CmdkFilter}:`;
  /** Case-insensitive prefix tokens (without colon) that commit this filter. */
  aliases: readonly string[];
  /** Primary suggestions sit in the quiet filter row; others live in More. */
  tier: "primary" | "more";
  /** Backing DataHub query source. */
  source: CmdkFilterSource;
  /** Chat kind sent to `chats.search` when `source === "chat"`. */
  chatKind?: ChatSearchKind;
  /** Resource kind sent to `search.resources` when `source === "resource"`. */
  resourceKind?: CmdkResourceKind;
  /** Contextual placeholder while this filter pill is active. */
  placeholder: string;
  /** Honest empty-state message tied to this active filter. */
  emptyMessage: (query: string) => string;
};

/** Ordered registry of all actually searchable ⌘K kind filters. */
export const CMDK_FILTERS: readonly CmdkFilterDef[] = [
  {
    id: "bot",
    label: "Bots",
    prefix: "bot:",
    aliases: ["bot", "bots"],
    tier: "primary",
    source: "chat",
    chatKind: "direct",
    placeholder: "Search bots…",
    emptyMessage: (q) => (q ? `No bots matching “${q}”` : "No bots found"),
  },
  {
    id: "thread",
    label: "Threads",
    prefix: "thread:",
    aliases: ["thread", "threads"],
    tier: "primary",
    source: "chat",
    chatKind: "thread",
    placeholder: "Search threads…",
    emptyMessage: (q) => (q ? `No threads matching “${q}”` : "No threads found"),
  },
  {
    id: "task",
    label: "Tasks",
    prefix: "task:",
    aliases: ["task", "tasks"],
    tier: "primary",
    source: "resource",
    resourceKind: "task",
    placeholder: "Search tasks or #id…",
    emptyMessage: (q) => (q ? `No tasks matching “${q}”` : "No tasks found"),
  },
  {
    id: "doc",
    label: "Docs",
    prefix: "doc:",
    aliases: ["doc", "docs"],
    tier: "more",
    source: "resource",
    resourceKind: "doc",
    placeholder: "Search docs…",
    emptyMessage: (q) => (q ? `No docs matching “${q}”` : "No docs found"),
  },
  {
    id: "blob",
    label: "Blobs",
    prefix: "blob:",
    aliases: ["blob", "blobs"],
    tier: "more",
    source: "resource",
    resourceKind: "blob",
    placeholder: "Search blobs…",
    emptyMessage: (q) => (q ? `No blobs matching “${q}”` : "No blobs found"),
  },
  {
    id: "widget",
    label: "Widgets",
    prefix: "widget:",
    aliases: ["widget", "widgets"],
    tier: "more",
    source: "widget",
    placeholder: "Search widgets…",
    emptyMessage: (q) => (q ? `No widgets matching “${q}”` : "No widgets found"),
  },
] as const;

export const PRIMARY_CMDK_FILTERS: readonly CmdkFilterDef[] = CMDK_FILTERS.filter((f) => f.tier === "primary");
export const MORE_CMDK_FILTERS: readonly CmdkFilterDef[] = CMDK_FILTERS.filter((f) => f.tier === "more");

export const CMDK_FILTER_MAP: Readonly<Record<CmdkFilter, CmdkFilterDef>> = Object.fromEntries(
  CMDK_FILTERS.map((f) => [f.id, f]),
) as Record<CmdkFilter, CmdkFilterDef>;

const ALIAS_TO_FILTER = new Map<string, CmdkFilterDef>();
for (const def of CMDK_FILTERS) {
  for (const alias of def.aliases) {
    ALIAS_TO_FILTER.set(alias.toLowerCase(), def);
  }
}

export const RESOURCE_KINDS: readonly CmdkResourceKind[] = CMDK_FILTERS.filter(
  (f): f is CmdkFilterDef & { resourceKind: CmdkResourceKind } => f.source === "resource" && f.resourceKind !== undefined,
).map((f) => f.resourceKind);

/** Parsed ⌘K query: optional single leading scope prefix + remaining search term. */
export type ParsedCmdkQuery = {
  filter: CmdkFilter | null;
  chatKind: ChatSearchKind | undefined;
  resourceKind: CmdkResourceKind | undefined;
  term: string;
};

/**
 * Matches a single leading `<word>:` token at the start of the query.
 * Only ASCII letters before the colon are candidates; URLs (`https://...`),
 * unknown prefixes (`error: timeout`), and mid-query tokens (`foo bot:alex`)
 * never match a registered filter.
 */
const LEADING_TOKEN_RE = /^\s*([a-z]+):(.*)$/is;
const HASH_TASK_RE = /^#(\d+)$/;

/**
 * Checks whether `raw` starts with a recognized filter prefix at filter
 * position (index 0, ignoring leading whitespace). Preserves the remainder
 * after the colon and any immediate leading spaces without re-parsing nested
 * prefixes (so `bot: thread:canvas` commits `bot` with remainder `thread:canvas`).
 */
export function matchLeadingCmdkPrefix(raw: string): { filter: CmdkFilter; rest: string } | null {
  const m = LEADING_TOKEN_RE.exec(raw);
  if (!m) return null;
  const def = ALIAS_TO_FILTER.get(m[1]!.toLowerCase());
  if (!def) return null;
  // Do not treat `scheme://` as a filter prefix even if a scheme ever matched.
  const afterColon = m[2] ?? "";
  if (afterColon.startsWith("//")) return null;
  return { filter: def.id, rest: afterColon.replace(/^\s+/, "") };
}

/**
 * Parses a raw ⌘K string into an optional single leading filter (singular or
 * plural alias from `CMDK_FILTERS`) and trimmed search term.
 */
export function parseCmdkQuery(raw: string): ParsedCmdkQuery {
  const matched = matchLeadingCmdkPrefix(raw);
  if (!matched) {
    return { filter: null, chatKind: undefined, resourceKind: undefined, term: raw.trim() };
  }
  const def = CMDK_FILTER_MAP[matched.filter];
  return {
    filter: def.id,
    chatKind: def.chatKind,
    resourceKind: def.resourceKind,
    term: matched.rest.trim(),
  };
}

/**
 * Parses an unprefixed or resource-filtered ⌘K term for global resource lookup
 * (`GET /api/search`), supporting plain text, plural/singular prefixes, and
 * `#<id>` task lookups.
 */
export function parseResourceSearchQuery(
  term: string,
  activeResourceKind: CmdkResourceKind | null = null,
): {
  q: string;
  kinds: SearchKind[];
  exactPrefix: CmdkResourceKind | null;
} {
  const trimmed = term.trim();
  if (activeResourceKind !== null) {
    if (activeResourceKind === "task") {
      const h = HASH_TASK_RE.exec(trimmed);
      if (h) return { q: h[1]!, kinds: ["task"], exactPrefix: "task" };
    }
    return { q: trimmed, kinds: [activeResourceKind], exactPrefix: activeResourceKind };
  }
  const matched = matchLeadingCmdkPrefix(trimmed);
  if (matched) {
    const def = CMDK_FILTER_MAP[matched.filter];
    if (def.source === "resource" && def.resourceKind) {
      return { q: matched.rest.trim(), kinds: [def.resourceKind], exactPrefix: def.resourceKind };
    }
  }
  const h = HASH_TASK_RE.exec(trimmed);
  if (h) {
    return { q: h[1]!, kinds: ["task"], exactPrefix: "task" };
  }
  return { q: trimmed, kinds: [...RESOURCE_KINDS], exactPrefix: null };
}
