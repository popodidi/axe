/**
 * The global ⌘K hot search: one list ranked by a sort key, writable first
 * (bots' primary chats, threads, bots with no chat yet: picking one opens
 * it), read-only bot-to-bot chats after; last activity (newest first)
 * orders within a rank.
 *
 * Shared filter registry (`cmdk-filters.ts`):
 * - Primary suggestions: Bots (`bot:`/`bots:`), Threads (`thread:`/`threads:`),
 *   Tasks (`task:`/`tasks:`).
 * - Additional searchable kinds in keyboard-accessible More: Docs
 *   (`doc:`/`docs:`), Blobs (`blob:`/`blobs:`), and Widgets
 *   (`widget:`/`widgets:`: the bundled overviews, then the store's
 *   `widgets/<id>/manifest.json` docs; picking one mounts it in a canvas
 *   pane).
 * - Selecting a suggestion or typing a recognized prefix at filter position
 *   commits an atomic filter pill plus an independent free-text query.
 *   Backspace at caret position 0 removes the pill in one press while
 *   preserving the query.
 *
 * All queries go through Main's `AxeDataHub` (`chats.search` and
 * `search.resources`): the first page on open (or on an empty filter pill),
 * the next as the list nears its end, and a new search ~200 ms after typing
 * stops (stale replies dropped).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  botsOf,
  isReadOnly,
  isThread,
  type BotSummary,
  type Chat,
  type ChatSearchKind,
  type SearchItem,
} from "../../shared/api-types";
import { normalizeCmdkBrowserUrl } from "../../shared/browser";
import { SETTINGS_SECTIONS } from "../../shared/settings-sections";
import { matchesStoreWidget, type StoreWidgetSummary } from "../../shared/canvas/store-widgets";
import { commandList, type CommandId } from "../../shared/commands";
import { commandOff, isRunnable } from "../commands";
import { useLayouts } from "../layouts";
import { WorkspaceContext } from "../workspace-store";
import type { SettingsSection } from "../../shared/ipc";
import { shortcutKeycap } from "../../shared/shortcuts";
import { useStoreWidgets } from "../canvas/store-widgets";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { itemMenu } from "../link-menu";
import { linkOptions, type LinkPlace, type OverviewWidgetId } from "../link-router";
import { useHubChatSearch, useHubResourceSearch } from "../hub-client";
import { botState, WorkingGlyph, type BotState } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import { chatTitle } from "./chat-surface";
import {
  CMDK_FILTER_MAP,
  CMDK_FILTERS,
  matchLeadingCmdkPrefix,
  MORE_CMDK_FILTERS,
  parseCmdkQuery,
  parseResourceSearchQuery,
  PRIMARY_CMDK_FILTERS,
  type CmdkFilter,
  type CmdkFilterDef,
  type CmdkResourceKind,
  type ParsedCmdkQuery,
} from "./cmdk-filters";
import styles from "./cmdk.module.css";
import { usePrivacyActions } from "../privacy";

export {
  CMDK_FILTER_MAP,
  CMDK_FILTERS,
  matchLeadingCmdkPrefix,
  MORE_CMDK_FILTERS,
  parseCmdkQuery,
  parseResourceSearchQuery,
  PRIMARY_CMDK_FILTERS,
  type CmdkFilter,
  type CmdkFilterDef,
  type CmdkResourceKind,
  type ParsedCmdkQuery,
};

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
export type CmdkItemKind =
  | "bot"
  | "thread"
  | "readonly"
  | "task"
  | "doc"
  | "blob"
  | "widget"
  | "browser"
  | "action"
  | "board"
  | "cost"
  | "runs"
  | "attention"
  | "services"
  | "fleet"
  | "goals"
  | "pulse"
  | "terminal"
  | "settings";

/** A chat (and thread) to show, a bot (`bot`) whose chat to open first,
 * a global resource (`task`, `doc`, `blob`), a store widget (`widget`,
 * its manifest doc as `resource`), a validated browser URL (`browser`),
 * or a shell command (`action`). */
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
  /** Optional validated `http:`/`https:` URL for `browser` items. */
  url?: string;
  /** True for the built-in Control Plane entry (`axe.browser` authenticated session). */
  controlPlane?: boolean;
  /** A bundled overview pane to open (`board`: "Tasks", `cost`: "Cost & Usage", `runs`: "Runs", `attention`: "Attention", `services`, `fleet`, `goals`, `terminal`). */
  overview?: OverviewWidgetId;
  /** True for read-only bot-to-bot chats/threads. */
  readonly?: boolean;
  /** Optional shell action ("take_over" for ⌘., "settings" for ⌘, "report", or a `command` of shared/commands.ts). */
  action?: "take_over" | "settings" | "report" | "command";
  command?: CommandId;
  /** The saved layout a `layouts.open` command opens. */
  layout?: string;
  /** The section a `settings` action opens; without one, the section shown last. */
  section?: SettingsSection;
  /** The sort key: -1 shell action, 0 writable (yours) / exact ref, 1 resources, 2 read-only (bot-to-bot). */
  rank: number;
  /** The bot's activity here, unread messages, the last activity. */
  state: BotState;
  unread: number;
  at: string | null;
};

/** Converts deduplicated `search.resources` items (`task`, `doc`, `blob`) into ⌘K rows. */
export function cmdkResourceItems(items: SearchItem[], query = "", exactPrefix: CmdkResourceKind | null = null): CmdkItem[] {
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

/** Store widgets matching `query` as ⌘K rows; picking one opens its
 * `widget:<id>` ref, which mounts the widget (as a chat ref ⌘-click does). */
export function cmdkWidgetItems(widgets: StoreWidgetSummary[], query = ""): CmdkItem[] {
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
  if (filter !== null && filter !== "bot" && filter !== "thread") return [];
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
    case "widget":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <rect x="2.75" y="2.75" width="4.5" height="4.5" rx="1.25" />
          <rect x="8.75" y="2.75" width="4.5" height="4.5" rx="1.25" />
          <rect x="2.75" y="8.75" width="4.5" height="4.5" rx="1.25" />
          <rect x="8.75" y="8.75" width="4.5" height="4.5" rx="2.25" />
        </svg>
      );
    case "browser":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.75 8h10.5M8 2.5c1.65 1.55 2.5 3.4 2.5 5.5S9.65 11.95 8 13.5C6.35 11.95 5.5 10.1 5.5 8S6.35 4.05 8 2.5Z" />
        </svg>
      );
    case "action":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M8.75 2.25 4.25 9h3.75l-.75 4.75L11.75 7H8l.75-4.75Z" />
        </svg>
      );
    case "board":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M6.5 4.25h6.75M6.5 8h6.75M6.5 11.75h6.75" />
          <path d="M2.75 4.25 3.5 5l1.25-1.5M2.75 8l.75.75L4.75 7.25M2.75 11.75l.75.75 1.25-1.5" />
        </svg>
      );
    case "cost":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M2.75 13.25h10.5" />
          <path d="M4.25 13.25v-4M7.25 13.25v-7M10.25 13.25v-5M13.25 13.25V3.5" />
        </svg>
      );
    case "runs":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M1.75 8h2.5l1.5-4 3 8 1.75-4h3.75" />
        </svg>
      );
    case "attention":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M8 2.25a4 4 0 0 0-4 4v2.5l-1.25 2.5h10.5L12 8.75v-2.5a4 4 0 0 0-4-4Z" />
          <path d="M6.5 13.25a1.5 1.5 0 0 0 3 0" />
        </svg>
      );
    case "services":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <rect x="2.75" y="2.75" width="10.5" height="4.25" rx="1.25" />
          <rect x="2.75" y="9" width="10.5" height="4.25" rx="1.25" />
          <path d="M5.25 4.875h.5M5.25 11.125h.5" />
        </svg>
      );
    case "fleet":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <circle cx="8" cy="3.75" r="1.75" />
          <circle cx="3.75" cy="12.25" r="1.75" />
          <circle cx="12.25" cy="12.25" r="1.75" />
          <path d="M7.2 5.35 4.6 10.65M8.8 5.35l2.6 5.3M5.5 12.25h5" />
        </svg>
      );
    case "goals":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <circle cx="8" cy="8" r="5.5" />
          <circle cx="8" cy="8" r="2.5" />
        </svg>
      );
    case "pulse":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <circle cx="3.5" cy="4" r="1.5" />
          <circle cx="3.5" cy="12" r="1.5" />
          <circle cx="12.5" cy="8" r="1.75" />
          <path d="M5 4c3 0 2.5 4 5.75 4M5 12c3 0 2.5-4 5.75-4" />
        </svg>
      );
    case "terminal":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
          <path d="m4.75 6 2 2-2 2M8.5 10.25h2.75" />
        </svg>
      );
    case "settings":
      return (
        <svg className={styles.glyph} viewBox="0 0 16 16">
          <path d="M2.75 5h5.5M11.75 5h1.5M2.75 11h1.5M7.75 11h5.5" />
          <circle cx="10" cy="5" r="1.75" />
          <circle cx="6" cy="11" r="1.75" />
        </svg>
      );
  }
}

/** Bundled overview panes, and Terminal, reachable from ⌘K by name (shown when the query matches one of `words`). */
export const CMDK_OVERVIEWS: readonly {
  id: string;
  overview: OverviewWidgetId;
  kind: "board" | "cost" | "runs" | "attention" | "services" | "fleet" | "goals" | "pulse" | "terminal";
  label: string;
  hint: string;
  words: string;
}[] = [
  { id: "open-tasks-view", overview: "axe.tasks", kind: "board", label: "Tasks", hint: "Task board", words: "tasks task board progress overview" },
  { id: "open-cost-view", overview: "axe.cost", kind: "cost", label: "Cost & Usage", hint: "Spend and usage", words: "cost & usage spend tokens stats" },
  { id: "open-runs-view", overview: "axe.runs", kind: "runs", label: "Runs", hint: "Task and bot runs", words: "runs run running activity live sessions" },
  {
    id: "open-attention-view",
    overview: "axe.attention",
    kind: "attention",
    label: "Attention",
    hint: "Escalations and asks",
    words: "attention escalations escalated asks inbox waiting queue",
  },
  {
    id: "open-services-view",
    overview: "axe.services",
    kind: "services",
    label: "Services",
    hint: "Long-running and scheduled services",
    words: "services service daemons cron scheduled logs",
  },
  {
    id: "open-fleet-view",
    overview: "axe.fleet",
    kind: "fleet",
    label: "Fleet",
    hint: "Nodes and runtimes",
    words: "fleet nodes node machines runtimes logins load metrics",
  },
  { id: "open-goals-view", overview: "axe.goals", kind: "goals", label: "Goals", hint: "Goals and routines", words: "goals goal routines routine okr" },
  {
    id: "open-pulse-view",
    overview: "axe.pulse",
    kind: "pulse",
    label: "Pulse",
    hint: "Live work across bots and nodes",
    words: "pulse live overview graph health status dashboard",
  },
  { id: "open-terminal", overview: "axe.terminal", kind: "terminal", label: "Terminal", hint: "A shell on this computer", words: "terminal shell console command line" },
];

/** Whether every token of `raw` is a word of `words` or a prefix of one of at least 4 characters
 * (case-insensitive), so a bot named `cos` never offers "Cost & Usage". */
export function matchesOverviewQuery(raw: string, words: string): boolean {
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const list = words.split(" ");
  return tokens.every((tok) => list.some((w) => w === tok || (tok.length >= 4 && w.startsWith(tok))));
}

const cmdkOverviewItem = (v: (typeof CMDK_OVERVIEWS)[number]): CmdkItem => ({
  id: v.id,
  kind: v.kind,
  label: v.label,
  hint: `Open ${v.label} in canvas`,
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

/** The bundled overviews under the Widgets filter: all of them for an empty
 * `query`, else matched as store widgets are; "Built-in" sets the rows apart. */
export function cmdkBundledWidgetItems(query = ""): CmdkItem[] {
  return CMDK_OVERVIEWS.filter((v) => matchesStoreWidget({ id: v.overview, title: `${v.label} ${v.words}` }, query)).map((v) => ({
    ...cmdkOverviewItem(v),
    meta: `Built-in · ${v.hint}`,
  }));
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** "Settings" and its sections matching `query`, typed words only: a section
 * by its title ("voice", "settings voice"), "Settings" alone for "settings"
 * or "preferences". Nothing for an empty query. Words match as the overviews'
 * do, and one of a title's must have at least 3 letters (not just the "to" of
 * Speech-to-Text). */
export function cmdkSettingsItems(query: string): CmdkItem[] {
  const typed = words(query);
  if (typed.length === 0) return [];
  const own = "settings preferences";
  const row = (id: string, label: string, meta: string, section?: SettingsSection): CmdkItem => ({
    id,
    kind: "settings",
    label,
    hint: section ? `Settings · ${label}` : `Open Settings (${meta})`,
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "settings",
    ...(section ? { section } : {}),
    rank: 0,
    state: "idle",
    unread: 0,
    at: null,
  });
  const out = matchesOverviewQuery(typed.join(" "), own) ? [row("open-settings", "Settings", shortcutKeycap("settings"))] : [];
  for (const [section, title] of SETTINGS_SECTIONS) {
    const named = words(title).join(" ");
    if (!matchesOverviewQuery(typed.join(" "), `${own} ${named}`)) continue;
    if (typed.some((w) => w.length >= 3 && matchesOverviewQuery(w, named))) out.push(row(`open-settings-${section}`, title, "Settings", section));
  }
  return out;
}

/** Words of commands that also begin many a chat's or a doc's name: alone they put no command first. */
const PLAIN = new Set(["chat", "canvas", "side", "full", "show", "hide", "list", "open", "save", "saved", "mode", "check", "change", "version"]);

/** The commands `query` finds, typed words only, and the saved layouts it names. `first`: they go before the results. */
export function cmdkCommandItems(query: string, layouts: readonly { name: string }[] = [], off: (id: CommandId) => boolean = () => false): { first: CmdkItem[]; last: CmdkItem[] } {
  const typed = words(query);
  const row = (id: string, label: string, meta: string, command: CommandId, layout?: string): CmdkItem => ({
    id,
    kind: "action",
    label,
    hint: meta || "Command",
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "command",
    command,
    ...(layout !== undefined ? { layout } : {}),
    rank: 0,
    state: "idle",
    unread: 0,
    at: null,
  });
  if (typed.join("").length < 3) return { first: [], last: [] };
  const found = commandList()
    .filter(([id, c]) => isRunnable(id) && c.words && matchesOverviewQuery(typed.join(" "), c.words) && !off(id))
    .map(([id, c]) => row(`command-${id.replace(".", "-")}`, c.title, c.keys ? shortcutKeycap(c.keys) : "Command", id));
  const q = query.trim().toLowerCase();
  const named = layouts.filter((l) => l.name.toLowerCase().includes(q)).map((l) => row(`layout-${encodeURIComponent(l.name)}`, l.name, "Canvas layout", "layouts.open", l.name));
  return typed.some((w) => !PLAIN.has(w)) ? { first: [...found, ...named], last: [] } : { first: named, last: found };
}

/** The server's chats for `query` (and optional `chatKind`), page by page,
 * hosted in Main's data hub: the first page at once when the term is empty
 * (including bare `bot:` / `thread:`), else after `CMDK_DEBOUNCE_MS` of no
 * typing; `more()` loads the next. */
export function useChatPages(query: string, chatKind?: ChatSearchKind, enabled = true) {
  return useHubChatSearch(query, CMDK_DEBOUNCE_MS, CMDK_PAGE, chatKind, enabled);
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

function matchesControlPlaneQuery(raw: string): boolean {
  const qNorm = raw.trim().toLowerCase();
  if (!qNorm) return true;
  if ("control plane".includes(qNorm) || "portal".includes(qNorm)) return true;
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((tok) => "control plane portal".includes(tok));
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
  newTabIntent = false,
  query = null,
  onTakeOver,
  onSettings,
  onCommand,
  onPick,
  onClose,
}: {
  me: string;
  fresh?: BotSummary[];
  activeDriver?: { bot: string } | null;
  splitIntent?: { position: "right" | "bottom" } | null;
  /** Opened by ⌘T / File → New Tab / tab rail +: every pick opens in a new canvas tab. */
  newTabIntent?: boolean;
  /** What to look for, as remote control asked; a new `n` types it again. */
  query?: { text: string; filter: CmdkFilter | null; n: number } | null;
  onTakeOver?: () => void;
  /** Opens Settings on a section, or on the one shown last. */
  onSettings?: (section?: SettingsSection) => void;
  /** Runs a command; `layout` is the saved layout to open. */
  onCommand?: (id: CommandId, layout?: string) => void;
  /** A result was picked, with the place its modifiers ask for (link-router.ts `linkOptions`). */
  onPick: (i: CmdkItem, place: LinkPlace) => void;
  onClose: () => void;
}) {
  const { report } = usePrivacyActions();
  const [activeFilter, setActiveFilter] = useState<CmdkFilter | null>(query?.filter ?? null);
  const [q, setQ] = useState(query?.text ?? "");
  const [asked, setAsked] = useState(query?.n);
  if (query && query.n !== asked) {
    setAsked(query.n);
    setActiveFilter(query.filter);
    setQ(query.text);
  }
  const [sel, setSel] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const preComposeQRef = useRef("");
  const { panel, content } = useFitHeight();

  const activeFilterDef = activeFilter ? CMDK_FILTER_MAP[activeFilter] : null;
  const isResourceFilter = activeFilterDef?.source === "resource";
  const isWidgetFilter = activeFilterDef?.source === "widget";
  const chatEnabled = !isResourceFilter && !isWidgetFilter;
  const pages = useChatPages(q, activeFilterDef?.chatKind, chatEnabled);
  const resQuery = useMemo(
    () => parseResourceSearchQuery(q, activeFilterDef?.resourceKind ?? null),
    [q, activeFilterDef?.resourceKind],
  );
  const resourceEnabled = isResourceFilter || (activeFilter === null && q.trim().length > 0);
  const requestedResourceKindsKey = resQuery.kinds.join(",");
  const resources = useHubResourceSearch({
    enabled: resourceEnabled,
    q: resQuery.q,
    kinds: resQuery.kinds,
    debounceMs: CMDK_DEBOUNCE_MS,
    allowEmpty: isResourceFilter || resQuery.exactPrefix !== null,
  });

  // Store widgets: the whole (small) `widgets/` listing, matched here.
  const widgetsEnabled = isWidgetFilter || (activeFilter === null && q.trim().length > 0);
  const store = useStoreWidgets(widgetsEnabled);

  const workspace = useContext(WorkspaceContext);
  const layouts = useLayouts(!!onCommand && activeFilter === null && q.trim().length >= 3);

  const settledChatFilter = chatEnabled ? filterFromChatKind(pages.chatKind) : null;
  const chatDone = chatEnabled && pages.loaded && pages.next === null && pages.error === null;
  const resourceKindsMatch = resources.kindsKey === requestedResourceKindsKey;
  const resourceQueryMatches =
    resourceEnabled &&
    resources.loaded &&
    !resources.error &&
    resourceKindsMatch &&
    resources.q.trim().toLowerCase() === resQuery.q.trim().toLowerCase();

  const browserTarget = useMemo(() => (activeFilter === null ? normalizeCmdkBrowserUrl(q) : null), [activeFilter, q]);

  const shown = useMemo(() => {
    if (isResourceFilter) {
      if (!resourceQueryMatches) return [];
      return cmdkResourceItems(resources.items, resQuery.q, resQuery.exactPrefix).filter((item) => item.kind === activeFilter);
    }
    if (isWidgetFilter) {
      // Bundled first, so the selection stays put when the store's rows arrive.
      return [...cmdkBundledWidgetItems(q), ...(store.loaded ? cmdkWidgetItems(store.widgets, q) : [])];
    }
    // Bots with no chat come after the last page, matched as the server
    // matches a bot member (excluded when filtering to threads).
    const term = pages.q.toLowerCase();
    const bots = chatDone && settledChatFilter !== "thread" ? fresh.filter((b) => b.name.toLowerCase().includes(term)) : [];
    const items = cmdkItems(pages.chats, me, bots, settledChatFilter);
    if (activeFilter === null && resourceQueryMatches && settledChatFilter === null) {
      items.push(...cmdkResourceItems(resources.items, resQuery.q, resQuery.exactPrefix));
      items.sort((a, b) => a.rank - b.rank);
    }
    if (activeFilter === null && settledChatFilter === null && widgetsEnabled && store.widgets.length > 0) {
      items.push(...cmdkWidgetItems(store.widgets, q));
      items.sort((a, b) => a.rank - b.rank);
    }
    if (activeFilter === null && settledChatFilter === null && !browserTarget) {
      const trimmedQ = q.trim();
      if (trimmedQ.length > 0 && matchesControlPlaneQuery(trimmedQ)) {
        items.unshift({
          id: "open-control-plane",
          kind: "browser",
          label: "Control Plane",
          hint: "Open Control Plane in canvas",
          meta: "Portal",
          chat: 0,
          thread: null,
          bot: null,
          controlPlane: true,
          rank: 0,
          state: "idle",
          unread: 0,
          at: null,
        });
      }
    }
    if (activeFilter === null && settledChatFilter === null && !browserTarget) {
      if (onSettings) items.unshift(...cmdkSettingsItems(q));
      if (onCommand && workspace && !splitIntent && !newTabIntent) {
        const found = cmdkCommandItems(q, layouts ?? [], (id) => isRunnable(id) && commandOff(id, { workspace }));
        items.unshift(...found.first);
        items.push(...found.last);
      }
      items.unshift(...CMDK_OVERVIEWS.filter((v) => matchesOverviewQuery(q, v.words)).map(cmdkOverviewItem));
    }
    if (activeFilter === null && browserTarget) {
      items.unshift({
        id: "open-browser-url",
        kind: "browser",
        label: browserTarget.display,
        hint: "Web page",
        meta: "Web page",
        chat: 0,
        thread: null,
        bot: null,
        url: browserTarget.url,
        rank: 0,
        state: "idle",
        unread: 0,
        at: null,
      });
    }
    // Preserve global RC takeover action only in unfiltered search so it is
    // never misclassified as a bot, thread, or resource result.
    if (activeFilter === null && settledChatFilter === null && activeDriver && onTakeOver) {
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
    // Only when asked for: it is no place to go to.
    if (activeFilter === null && settledChatFilter === null && term.length >= 3 && "report a problem".includes(term))
      items.push({
        id: "report-problem",
        kind: "action",
        label: "Report a problem",
        hint: "Command",
        meta: "",
        chat: 0,
        thread: null,
        bot: null,
        action: "report",
        rank: 3,
        state: "idle",
        unread: 0,
        at: null,
      });
    return items;
  }, [
    isResourceFilter,
    isWidgetFilter,
    widgetsEnabled,
    store.loaded,
    store.widgets,
    activeFilter,
    browserTarget,
    q,
    pages.chats,
    pages.q,
    settledChatFilter,
    me,
    fresh,
    chatDone,
    activeDriver,
    onTakeOver,
    onSettings,
    onCommand,
    splitIntent,
    newTabIntent,
    layouts,
    workspace,
    resourceQueryMatches,
    resources.items,
    resQuery.q,
    resQuery.exactPrefix,
  ]);

  const { more: moreChats } = pages;
  const { more: moreResources } = resources;
  const more = useCallback(() => {
    if (chatEnabled) moreChats();
    if (resourceEnabled) moreResources();
  }, [chatEnabled, moreChats, moreResources, resourceEnabled]);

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

  const updateMorePos = useCallback(() => {
    const btn = moreBtnRef.current;
    const host = scrimRef.current;
    if (!btn || !host) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = 184;
    const vw = typeof window !== "undefined" ? window.innerWidth : 800;
    const left = Math.max(8, Math.min(rect.left, vw - menuWidth - 8));
    host.style.setProperty("--cmdk-more-top", `${rect.bottom + 4}px`);
    host.style.setProperty("--cmdk-more-left", `${left}px`);
  }, []);

  useLayoutEffect(() => {
    if (!moreOpen) return;
    updateMorePos();
    const onResize = () => updateMorePos();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [moreOpen, updateMorePos]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (moreMenuRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [moreOpen]);

  const focusMoreItem = useCallback((index: number) => {
    requestAnimationFrame(() => {
      const items = moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
      if (!items || items.length === 0) return;
      const clamped = ((index % items.length) + items.length) % items.length;
      items[clamped]?.focus();
    });
  }, []);

  const openMoreMenu = useCallback(
    (focusFirst = false) => {
      updateMorePos();
      setMoreOpen(true);
      if (focusFirst) {
        const activeIdx = MORE_CMDK_FILTERS.findIndex((f) => f.id === activeFilter);
        focusMoreItem(activeIdx >= 0 ? activeIdx : 0);
      }
    },
    [activeFilter, focusMoreItem, updateMorePos],
  );

  const activeIndex = shown.length > 0 ? Math.min(sel, shown.length - 1) : -1;
  const active = activeIndex >= 0 ? shown[activeIndex] : undefined;
  useEffect(() => {
    if (active) document.getElementById(`cmdk-${active.id}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  const pick = (i: CmdkItem | undefined, e: LinkModifiers) => {
    if (!i) return;
    if (i.action === "take_over") {
      onTakeOver?.();
      onClose();
      return;
    }
    if (i.action === "command") {
      onClose();
      if (i.command) onCommand?.(i.command, i.layout);
      return;
    }
    if (i.action === "report") {
      onClose();
      report(null);
      return;
    }
    if (i.action === "settings") {
      onClose();
      onSettings?.(i.section);
      return;
    }
    onPick(i, linkOptions(e));
  };

  /** A row that opens something has the right-click menu of that thing; one that picks a place for a pane, or runs a command, has none. */
  const opens = (i: CmdkItem) => !splitIntent && !newTabIntent && !i.action;
  const linkOf = (i: CmdkItem) => (opens(i) && !i.controlPlane && i.kind !== "widget" ? (i.resource?.ref ?? i.url) : undefined);

  /** Commits a leading registered prefix (e.g. `bot:`, `tasks:`) into a filter
   * pill while keeping the independent free-text remainder intact. */
  const commitInput = useCallback(
    (nextRaw: string, prevRaw: string) => {
      const matched = matchLeadingCmdkPrefix(nextRaw);
      if (matched && (activeFilter === null || matchLeadingCmdkPrefix(prevRaw) === null)) {
        setActiveFilter(matched.filter);
        setQ(matched.rest);
        setSel(0);
        setMoreOpen(false);
        return;
      }
      setQ(nextRaw);
      setSel(0);
    },
    [activeFilter],
  );

  const selectFilter = useCallback((id: CmdkFilter) => {
    setActiveFilter((prev) => (prev === id ? null : id));
    setSel(0);
    setMoreOpen(false);
    input.current?.focus();
  }, []);

  const clearFilter = useCallback(() => {
    setActiveFilter(null);
    setSel(0);
    setMoreOpen(false);
    input.current?.focus();
  }, []);

  const allResourcesDenied =
    resourceEnabled &&
    resources.loaded &&
    resourceKindsMatch &&
    !resources.error &&
    Object.keys(resources.facets).length > 0 &&
    Object.values(resources.facets).every((f) => f.status === "denied");
  const allLoaded =
    (!chatEnabled || pages.loaded) &&
    (!resourceEnabled || (resources.loaded && resourceKindsMatch)) &&
    (!isWidgetFilter || store.loaded);
  const anyLoading =
    (chatEnabled && (!pages.loaded || pages.loading)) ||
    (resourceEnabled && (!resources.loaded || resources.loading || !resourceKindsMatch)) ||
    (isWidgetFilter && !store.loaded);
  const widgetError = isWidgetFilter ? store.error : null;

  const emptyMessage = useMemo(() => {
    if (allResourcesDenied) {
      return "No accessible matches";
    }
    if (activeFilterDef) {
      const settledQ = isWidgetFilter ? q.trim() : isResourceFilter ? resources.q.trim() : pages.q.trim();
      return activeFilterDef.emptyMessage(settledQ);
    }
    return "No matches";
  }, [activeFilterDef, isWidgetFilter, isResourceFilter, q, pages.q, resources.q, allResourcesDenied]);

  const dialogLabel = splitIntent
    ? splitIntent.position === "right"
      ? "Split right: global search"
      : "Split down: global search"
    : newTabIntent
      ? "New tab: global search"
      : "Global search";
  const moreFilterActive = activeFilterDef?.tier === "more";

  return (
    <div data-command="search.toggle"
      ref={scrimRef}
      className={styles.scrim}
      data-axe-layer=""
      data-hud-layer=""
      data-scrim=""
      data-testid="cmdk"
      onMouseDown={(e) => {
        // A press on the scrim, not one that started in the panel or More menu:
        // focus stays put until the close gives it back.
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        setMoreOpen(false);
        onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && moreOpen) {
          e.preventDefault();
          e.stopPropagation();
          setMoreOpen(false);
          moreBtnRef.current?.focus();
        }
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
        data-new-tab-intent={newTabIntent || undefined}
      >
        <div ref={content} className={styles.content}>
          <div className={styles.searchRow}>
            {activeFilterDef && (
              <span className={styles.activeFilter} data-testid="cmdk-active-filter" data-filter={activeFilterDef.id}>
                <span className={styles.activeFilterIcon} aria-hidden="true">
                  <KindGlyph kind={activeFilterDef.id} />
                </span>
                <span>{activeFilterDef.label}</span>
                <button data-command="search.query"
                  type="button"
                  className={styles.clearFilter}
                  aria-label={`Remove ${activeFilterDef.label} filter`}
                  title={`Remove ${activeFilterDef.label} filter`}
                  onClick={clearFilter}
                >
                  ×
                </button>
              </span>
            )}
            <input data-command="search.query"
              data-control="cmdk-input"
              ref={input}
              className={styles.input}
              role="combobox"
              aria-expanded="true"
              aria-controls="cmdk-list"
              aria-activedescendant={active ? `cmdk-${active.id}` : undefined}
              placeholder={activeFilterDef ? activeFilterDef.placeholder : "Search chats, tasks, docs, and blobs…"}
              value={q}
              onCompositionStart={() => {
                composingRef.current = true;
                preComposeQRef.current = q;
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                commitInput(e.currentTarget.value, preComposeQRef.current);
              }}
              onChange={(e) => {
                if (composingRef.current) {
                  setQ(e.target.value);
                  setSel(0);
                  return;
                }
                commitInput(e.target.value, q);
              }}
              onKeyDown={(e) => {
                if (e.key === "Backspace" && !e.nativeEvent.isComposing && !composingRef.current && activeFilter !== null) {
                  const el = e.currentTarget;
                  if (el.selectionStart === 0 && el.selectionEnd === 0) {
                    e.preventDefault();
                    setActiveFilter(null);
                    setSel(0);
                    return;
                  }
                }
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSel((s) => Math.min(Math.min(s, Math.max(0, shown.length - 1)) + 1, Math.max(0, shown.length - 1)));
                  if (activeIndex + 1 >= shown.length - NEAR_END_ROWS) more();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSel((s) => Math.max(Math.min(s, Math.max(0, shown.length - 1)) - 1, 0));
                } else if (e.key === "Enter") {
                  if (e.nativeEvent.isComposing || composingRef.current) return;
                  e.preventDefault();
                  pick(active, e);
                }
              }}
            />
          </div>
          <div className={styles.filterBar} role="group" aria-label="Search filters" data-testid="cmdk-filter-bar">
            {PRIMARY_CMDK_FILTERS.map((def) => {
              const pressed = activeFilter === def.id;
              return (
                <button data-command="search.query"
                  key={def.id}
                  type="button"
                  className={styles.filterChip}
                  aria-pressed={pressed}
                  data-filter-suggestion={def.id}
                  title={`Filter to ${def.label.toLowerCase()} (${def.prefix})`}
                  onClick={() => selectFilter(def.id)}
                >
                  <span className={styles.filterChipIcon} aria-hidden="true">
                    <KindGlyph kind={def.id} />
                  </span>
                  <span>{def.label}</span>
                </button>
              );
            })}
            <button data-command="search.query"
              ref={moreBtnRef}
              type="button"
              className={styles.filterChip}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-controls="cmdk-more-menu"
              data-active={moreFilterActive ? "true" : undefined}
              data-testid="cmdk-filter-more"
              title="More search filters (doc:, blob:, widget:)"
              onClick={() => {
                if (moreOpen) {
                  setMoreOpen(false);
                } else {
                  openMoreMenu(false);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openMoreMenu(true);
                }
              }}
            >
              <span>More</span>
              <span className={styles.moreChevron} aria-hidden="true">
                <svg viewBox="0 0 16 16">
                  <path d="M4.5 6.25 8 9.75l3.5-3.5" />
                </svg>
              </span>
            </button>
          </div>
          <ul id="cmdk-list" ref={list} role="listbox" className={styles.list} aria-label="Results" aria-busy={anyLoading} onScroll={nearEnd}>
            {!allLoaded && (!chatEnabled || pages.error === null) && (!resourceEnabled || resources.error === null) && widgetError === null && shown.length === 0 && (
              <li className={styles.empty} role="status">
                <span>Loading…</span>
              </li>
            )}
            {allLoaded && (!chatEnabled || pages.error === null) && (!resourceEnabled || resources.error === null) && widgetError === null && shown.length === 0 && (
              <li className={styles.empty} data-testid="cmdk-empty">
                <span>{emptyMessage}</span>
                {activeFilter && (
                  <button data-command="search.query" type="button" className={styles.emptyAction} onClick={clearFilter}>
                    Clear filter
                  </button>
                )}
              </li>
            )}
            {shown.map((i, n) => (
              <li data-command="search.pick"
                key={i.id}
                ref={itemMenu(opens(i) ? { open: () => pick(i, {}) } : {})}
                id={`cmdk-${i.id}`}
                data-link={linkOf(i)}
                role="option"
                data-control="cmdk-item"
                aria-selected={n === activeIndex}
                data-kind={i.kind}
                data-resource-ref={i.resource?.ref}
                data-url={i.url}
                data-unread={i.unread > 0 ? "" : undefined}
                data-readonly={i.readonly ? "" : undefined}
                className={styles.item}
                title={`${i.label} · ${i.hint}`}
                onMouseEnter={() => setSel(n)}
                onClick={(e) => pick(i, e)}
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
            {isWidgetFilter && !store.loaded && widgetError === null && shown.length > 0 && (
              <li className={styles.empty} role="status">
                <span>Loading store widgets…</span>
              </li>
            )}
            {((chatEnabled && pages.loadingMore) || (resourceEnabled && resources.loadingMore)) && (
              <li className={styles.empty} role="status">
                <span>Loading more…</span>
              </li>
            )}
            {chatEnabled && pages.error !== null && <li className={styles.empty}>Could not load chats: {pages.error}</li>}
            {resourceEnabled && resources.error !== null && (
              <li className={styles.empty} data-testid="cmdk-resource-error">
                Could not search resources: {resources.error}
              </li>
            )}
            {widgetError !== null && (
              <li className={styles.empty} data-testid="cmdk-widget-error">
                Could not list store widgets: {widgetError}
              </li>
            )}
          </ul>
          {active && (
            <div className={styles.footer} data-testid="cmdk-footer" aria-live="off">
              {active.action ? (
                <span>
                  <kbd className={styles.kbd}>↵</kbd> {active.action === "settings" ? "Open Settings" : active.layout !== undefined ? "Open layout" : "Run command"}
                </span>
              ) : splitIntent ? (
                <span>
                  <kbd className={styles.kbd}>↵</kbd> Split {splitIntent.position === "right" ? "right" : "down"}
                </span>
              ) : newTabIntent ? (
                <span>
                  <kbd className={styles.kbd}>↵</kbd> Open in new tab
                </span>
              ) : (
                <>
                  <span>
                    <kbd className={styles.kbd}>↵</kbd>{" "}
                    {active.overview || active.controlPlane || active.kind === "widget"
                      ? "Open in canvas"
                      : active.resource || active.url
                        ? "Preview"
                        : "Open in chat"}
                  </span>
                  {!active.overview && !active.controlPlane && active.kind !== "widget" && (
                    <span>
                      <kbd className={styles.kbd}>⌘↵</kbd> Canvas pane
                    </span>
                  )}
                  <span>
                    <kbd className={styles.kbd}>⌘⇧↵</kbd> New canvas tab
                  </span>
                  {active.url && (
                    <span>
                      <kbd className={styles.kbd}>⌥↵</kbd> Default browser
                    </span>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
      {moreOpen && (
        <div data-command="search.query"
          id="cmdk-more-menu"
          ref={moreMenuRef}
          role="menu"
          aria-label="More search filters"
          className={styles.moreMenu}
          data-testid="cmdk-more-menu"
          onKeyDown={(e) => {
            const items = Array.from(moreMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
            const idx = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              focusMoreItem(idx + 1);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              focusMoreItem(idx - 1);
            } else if (e.key === "Home") {
              e.preventDefault();
              focusMoreItem(0);
            } else if (e.key === "End") {
              e.preventDefault();
              focusMoreItem(items.length - 1);
            } else if (e.key === "Tab") {
              setMoreOpen(false);
            }
          }}
        >
          {MORE_CMDK_FILTERS.map((def) => {
            const checked = activeFilter === def.id;
            return (
              <button data-command="search.query"
                key={def.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                className={styles.moreItem}
                data-filter-suggestion={def.id}
                onClick={() => selectFilter(def.id)}
              >
                <span className={styles.moreItemMain}>
                  <span className={styles.moreItemIcon} aria-hidden="true">
                    <KindGlyph kind={def.id} />
                  </span>
                  <span>{def.label}</span>
                </span>
                <span className={styles.moreItemSide}>
                  <span className={styles.moreItemPrefix}>{def.prefix}</span>
                  {checked && (
                    <span className={styles.moreItemCheck} aria-hidden="true">
                      ✓
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
