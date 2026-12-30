/**
 * The global ⌘K hot search: one list ranked by a sort key, writable first
 * (bots' primary chats, threads, bots with no chat yet: picking one opens
 * it), read-only bot-to-bot chats after; last activity (newest first)
 * orders within a rank.
 *
 * Filters, ranking and words are client-core's (`cmdk-filters.ts`,
 * `cmdk-items.ts`), shared with the phone. The filters:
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
import {
  ago,
  CMDK_DEBOUNCE_MS,
  CMDK_FILTER_MAP,
  CMDK_PAGE,
  CMDK_PLACEHOLDER,
  CMDK_WORDS,
  cmdkAsks,
  cmdkBundledWidgetItems,
  cmdkEmptyMessage,
  cmdkOverviewItems,
  cmdkResults,
  cmdkSettledFilter,
  cmdkWebItem,
  matchesOverviewQuery,
  matchesStoreWidget,
  matchLeadingCmdkPrefix,
  MORE_CMDK_FILTERS,
  PRIMARY_CMDK_FILTERS,
  widgetOf,
  type CmdkFilter,
  type CmdkResult,
  type CmdkResultKind,
  type StoreWidgetSummary,
} from "@axe-os/client-core";
import { kindIcons } from "@axe-os/tokens";
import { IconShapes } from "@axe-os/ui";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotSummary, ChatSearchKind, NodeSummary } from "../../shared/api-types";
import { normalizeCmdkBrowserUrl } from "../../shared/browser";
import { SETTINGS_SECTIONS } from "../../shared/settings-sections";
import { commandList, type CommandId } from "../../shared/commands";
import { commandOff, isRunnable } from "../commands";
import { useLayouts } from "../layouts";
import { WorkspaceContext } from "../workspace-store";
import type { SettingsSection } from "../../shared/ipc";
import { BOT_PARTS, NODE_PARTS, type BotsPage, type NodesPage, type RoutingPage, type RuntimesPage, type SettingsPage } from "../../shared/settings-sections";
import { mineOf, titleAmong } from "../nodes-data";
import { menuOf, rowsOf, useRuntimes, type RuntimeRow } from "../runtimes-data";
import { shortcutKeycap } from "../../shared/shortcuts";
import { useStoreWidgets } from "../canvas/store-widgets";
import type { LinkModifiers } from "../../shared/canvas/contract";
import { itemMenu } from "../link-menu";
import { useLinkDispatch } from "../canvas/link-context";
import { linkOptions, type LinkPlace, type OverviewWidgetId } from "../link-router";
import { useHubBots, useHubChatSearch, useHubNodes, useHubResourceSearch } from "../hub-client";
import { WorkingGlyph } from "./bot-status";
import { BotMonogram } from "./bot-monogram";
import styles from "./cmdk.module.css";
import { usePrivacyActions } from "../privacy";

/** Visual item kind for leading icon and metadata treatment. */
export type CmdkItemKind = CmdkResultKind | "widget" | "action" | "settings";

/** A row of ⌘K: what every client's search finds, or what only Desktop opens: a
 * store widget (`widget`, its manifest doc as `resource`), a
 * settings section or a shell command (`action`). */
export type CmdkItem = Omit<CmdkResult, "kind"> & {
  kind: CmdkItemKind;
  /** True for the built-in Control Plane entry (`axe.browser` authenticated session). */
  controlPlane?: boolean;
  /** Optional shell action ("take_over" for ⌘., "settings" for ⌘, "report", or a `command` of shared/commands.ts). */
  action?: "take_over" | "settings" | "report" | "command";
  command?: CommandId;
  /** The saved layout a `layouts.open` command opens. */
  layout?: string;
  /** The section a `settings` action opens; without one, the section shown last. */
  section?: SettingsSection;
  /** The page of Bots, Nodes or Runtimes it opens. */
  page?: SettingsPage["page"];
};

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

/** Within this many px of the list's end, the next page loads. */
const NEAR_END_PX = 120;
/** ↓ within this many rows of the end loads the next page too. */
const NEAR_END_ROWS = 5;

/** Distinct geometric glyphs per item type (non-mascot, recognizable without color). */
function KindGlyph({ kind, overview }: { kind: CmdkItemKind; overview?: OverviewWidgetId }) {
  const icon = kind === "overview" ? widgetOf(overview ?? "")?.icon : kindIcons[kind];
  return (
    <svg className={styles.glyph} viewBox="0 0 16 16">
      {icon && <IconShapes icon={icon} />}
    </svg>
  );
}

const inCanvas = (i: CmdkItem): CmdkItem => ({ ...i, hint: `Open ${i.label} in canvas` });

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** "Settings" and its sections matching `query`, typed words only: a section
 * by its title ("voice", "settings voice"), "Settings" alone for "settings"
 * or "preferences". Nothing for an empty query. Words match as the overviews'
 * do, and one of a title's must have at least 3 letters. */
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

/** Runtimes and what can be done to them: the pages of Settings → Runtimes whose words `query` has, all of them typed words. */
export function cmdkRuntimeItems(query: string, rows: readonly RuntimeRow[]): CmdkItem[] {
  const typed = words(query);
  // A name alone is enough; "log in" or "runtime" lists them.
  if (!typed.some((w) => w.length >= 3)) return [];
  const item = (id: string, label: string, meta: string, page: RuntimesPage): CmdkItem => ({
    id: `runtime-${id}`,
    kind: "settings",
    label,
    hint: "Settings · Runtimes",
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "settings",
    section: "runtimes",
    page,
    rank: 1,
    state: "idle",
    unread: 0,
    at: null,
  });
  const has = (text: string) => {
    const own = words(text);
    return typed.every((w) => own.some((o) => o.startsWith(w)));
  };
  const out: CmdkItem[] = [];
  for (const row of rows) {
    const at = { name: row.r.name, node: row.node.name };
    const named = `${row.title} ${row.r.name} ${row.r.harness}`;
    const meta = [row.problem ?? "", row.node.title].filter(Boolean).join(" · ") || "Runtime";
    if (has(`${named} runtime runtimes settings`)) out.push(item(row.id, row.title, meta, { k: "detail", ...at }));
    if (row.group === "offline") continue;
    const can = menuOf(row);
    // "log in" lists those that need it; a working one is offered by its name.
    const byName = typed.some((w) => words(named).some((o) => o.startsWith(w)));
    if ((row.fix === "login" || (can.login && byName)) && has(`log in login sign ${named}`)) out.push(item(`login-${row.id}`, `Log in ${row.title}`, meta, { k: "login", ...at }));
    if ((row.fix === "switch" || can.switch) && has(`switch bots of ${named}`)) out.push(item(`switch-${row.id}`, `Switch bots of ${row.title}`, meta, { k: "switch", ...at }));
  }
  if (has("add new runtime")) out.push(item("add", "Add runtime", "Settings", { k: "add" }));
  return out;
}

/** Bots and what can be changed of them: the pages of Settings → Bots whose words `query` has, all of them typed words. */
export function cmdkBotItems(query: string, bots: readonly BotSummary[]): CmdkItem[] {
  const typed = words(query);
  if (!typed.some((w) => w.length >= 3)) return [];
  const item = (id: string, label: string, meta: string, page: BotsPage): CmdkItem => ({
    id: `bots-${id}`,
    kind: "settings",
    label,
    hint: "Settings · Bots",
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "settings",
    section: "bots",
    page,
    rank: 1,
    state: "idle",
    unread: 0,
    at: null,
  });
  const has = (text: string) => {
    const own = words(text);
    return typed.every((w) => own.some((o) => o.startsWith(w)));
  };
  const out: CmdkItem[] = [];
  if (has("new bot add make create")) out.push(item("new", "New bot", "Settings", { k: "new" }));
  for (const b of bots) {
    // A name finds its chat first: the pages come with a word of theirs.
    const byName = typed.some((w) => words(b.name).some((o) => o.startsWith(w)));
    if (!byName) continue;
    if (has(`${b.name} bot settings page manage`)) out.push(item(b.name, `${b.name} settings`, b.archived ? "Archived bot" : "Bot", { k: "detail", name: b.name }));
    if (b.archived) continue;
    for (const [part, title] of BOT_PARTS) {
      const named = `${title} ${part}`;
      if (typed.some((w) => w.length >= 3 && words(named).some((o) => o.startsWith(w))) && has(`${b.name} ${named} bot`)) out.push(item(`${b.name}-${part}`, `${title} of ${b.name}`, "Bot", { k: "part", name: b.name, part }));
    }
  }
  if (bots.some((b) => b.archived) && has("archived bots bring back")) out.push(item("archived", "Archived bots", "Settings", { k: "archived" }));
  return out;
}

/** Nodes and what can be done to them: the pages of Settings → Nodes whose words `query` has, all of them typed words. `mine`: this Mac's. */
export function cmdkNodeItems(query: string, nodes: readonly NodeSummary[], mine: string | null): CmdkItem[] {
  const typed = words(query);
  if (!typed.some((w) => w.length >= 3)) return [];
  const item = (id: string, label: string, meta: string, page: NodesPage): CmdkItem => ({
    id: `nodes-${id}`,
    kind: "settings",
    label,
    hint: "Settings · Nodes",
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "settings",
    section: "nodes",
    page,
    rank: 1,
    state: "idle",
    unread: 0,
    at: null,
  });
  const starts = (text: string, w: string) => words(text).some((o) => o.startsWith(w));
  const has = (text: string) => typed.every((w) => starts(text, w));
  const about = (text: string) => typed.some((w) => w.length >= 3 && starts(text, w));
  const out: CmdkItem[] = [];
  const pages = (node: string, title: string, named: string, meta: string, there: boolean, connected: boolean) => {
    if (has(`${named} node settings page manage`)) out.push(item(node || "here", title, meta, { k: "detail", node }));
    if (!there) return;
    for (const [part, label] of NODE_PARTS) {
      const words = `${label} ${part} ${part === "speech" ? "voice messages transcribe model" : ""}`;
      if (about(words) && has(`${named} node ${words}`)) out.push(item(`${node || "here"}-${part}`, `${label} on ${title}`, meta, { k: "part", node, part }));
    }
    if (about("move key") && has(`${named} node move bots`)) out.push(item(`${node || "here"}-move`, `Move bots from ${title}`, meta, { k: "move", node }));
    if (connected && about("move key") && has(`${named} node change key`)) out.push(item(`${node || "here"}-key`, `Change the key of ${title}`, meta, { k: "key", node }));
  };
  // An empty name is this Mac's node, also before it has one.
  const here = nodes.find((n) => n.name === mine);
  pages("", "This Mac", `this mac local ${here ? titleAmong(nodes, here.name) : ""}`, "This Mac's node", !!here, !!here?.connected);
  for (const n of nodes) {
    if (n === here) continue;
    const title = titleAmong(nodes, n.name);
    // "nodes" lists them; what a node has comes with its name.
    pages(n.name, title, title, n.connected ? "Node" : "Offline", typed.some((w) => starts(title, w)), n.connected);
  }
  if (has("add new node computer join")) out.push(item("add", "Add node", "Settings", { k: "add" }));
  return out;
}

/** Settings → Routing: what a bot runs on and why, a rule to add, a task to check. */
export function cmdkRoutingItems(query: string, bots: readonly BotSummary[]): CmdkItem[] {
  const typed = words(query);
  if (!typed.some((w) => w.length >= 3)) return [];
  const item = (id: string, label: string, meta: string, page: RoutingPage): CmdkItem => ({
    id: `routing-${id}`,
    kind: "settings",
    label,
    hint: "Settings · Routing",
    meta,
    chat: 0,
    thread: null,
    bot: null,
    action: "settings",
    section: "routing",
    page,
    rank: 1,
    state: "idle",
    unread: 0,
    at: null,
  });
  const starts = (text: string, w: string) => words(text).some((o) => o.startsWith(w));
  const has = (text: string) => typed.every((w) => starts(text, w));
  const out: CmdkItem[] = [];
  if (has("add new rule routing runtime fallback")) out.push(item("add", "Add rule", "Settings", { k: "add" }));
  if (has("check a task routing why explain rule runs on")) out.push(item("check", "Check what a task runs on", "Settings", { k: "check" }));
  const ABOUT = "routing why explain runs on";
  for (const b of bots) {
    if (b.archived || !typed.some((w) => starts(b.name, w)) || !typed.some((w) => w.length >= 3 && starts(ABOUT, w))) continue;
    if (has(`${b.name} bot ${ABOUT}`)) out.push(item(b.name, `Routing of ${b.name}`, "Bot", { k: "bot", name: b.name }));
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

export function Cmdk({
  me,
  fresh = [],
  activeDriver = null,
  splitIntent = null,
  newTabIntent = false,
  query = null,
  onTakeOver,
  onSettings,
  ownNode = null,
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
  /** The node the app enrolled for this server. */
  ownNode?: string | null;
  /** Opens Settings on a section, or on the one shown last. */
  onSettings?: (section?: SettingsSection, page?: SettingsPage["page"]) => void;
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
  const asks = useMemo(() => cmdkAsks(q, activeFilter), [q, activeFilter]);
  const resourceEnabled = asks.resources !== null;
  const requestedResourceKindsKey = asks.resources?.kinds.join(",") ?? "";
  const resources = useHubResourceSearch({
    enabled: resourceEnabled,
    q: asks.resources?.q ?? "",
    kinds: asks.resources?.kinds,
    debounceMs: CMDK_DEBOUNCE_MS,
    allowEmpty: isResourceFilter || !!asks.resources?.exactPrefix,
  });

  // Store widgets: the whole (small) `widgets/` listing, matched here.
  const widgetsEnabled = isWidgetFilter || (activeFilter === null && q.trim().length > 0);
  const store = useStoreWidgets(widgetsEnabled);

  const workspace = useContext(WorkspaceContext);
  const layouts = useLayouts(!!onCommand && activeFilter === null && q.trim().length >= 3);

  const runtimesEnabled = !!onSettings && activeFilter === null && q.trim().length >= 3;
  const runtimes = useRuntimes("", true, runtimesEnabled);
  const bots = useHubBots(runtimesEnabled).data;
  const nodes = useHubNodes(runtimesEnabled).data;

  const { q: chatsQ, chatKind, chats, next, loaded: chatsLoaded, error: chatsError } = pages;
  const gotChats = useMemo(() => ({ q: chatsQ, chatKind, chats, next, loaded: chatsLoaded, error: chatsError }), [chatsQ, chatKind, chats, next, chatsLoaded, chatsError]);
  const { q: resourcesQ, kindsKey, items: found, facets, loaded: resourcesLoaded, error: resourcesError } = resources;
  const gotResources = useMemo(
    () => ({ q: resourcesQ, kindsKey, items: found, facets, loaded: resourcesLoaded, error: resourcesError }),
    [resourcesQ, kindsKey, found, facets, resourcesLoaded, resourcesError],
  );
  const settledChatFilter = cmdkSettledFilter(asks, gotChats);
  const resourceKindsMatch = resources.kindsKey === requestedResourceKindsKey;

  const browserTarget = useMemo(() => (activeFilter === null ? normalizeCmdkBrowserUrl(q) : null), [activeFilter, q]);

  const shown = useMemo(() => {
    if (isWidgetFilter) {
      // Bundled first, so the selection stays put when the store's rows arrive.
      return [...cmdkBundledWidgetItems(q).map(inCanvas), ...(store.loaded ? cmdkWidgetItems(store.widgets, q) : [])];
    }
    const items: CmdkItem[] = cmdkResults({ filter: activeFilter, asks, me, fresh, chats: gotChats, resources: gotResources });
    if (isResourceFilter) return items;
    const term = chatsQ.toLowerCase();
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
      if (onSettings) {
        items.unshift(...cmdkSettingsItems(q));
        items.push(...cmdkBotItems(q, bots ?? []));
        items.push(...cmdkNodeItems(q, nodes ?? [], mineOf(nodes ?? [], ownNode)?.name ?? null));
        items.push(...cmdkRoutingItems(q, bots ?? []));
        items.push(...cmdkRuntimeItems(q, rowsOf(runtimes.nodes, bots)));
      }
      if (onCommand && workspace && !splitIntent && !newTabIntent) {
        const found = cmdkCommandItems(q, layouts ?? [], (id) => isRunnable(id) && commandOff(id, { workspace }));
        items.unshift(...found.first);
        items.push(...found.last);
      }
      items.unshift(...cmdkOverviewItems(q).map(inCanvas));
    }
    if (activeFilter === null && browserTarget) {
      items.unshift(cmdkWebItem(browserTarget));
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
    asks,
    chatsQ,
    gotChats,
    gotResources,
    settledChatFilter,
    me,
    fresh,
    activeDriver,
    onTakeOver,
    onSettings,
    runtimes,
    nodes,
    ownNode,
    bots,
    onCommand,
    splitIntent,
    newTabIntent,
    layouts,
    workspace,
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
  const links = useLinkDispatch();
  const browser = active?.url && links?.prefersBrowser?.(active.url);
  const plainWebAction = browser && /^https:/i.test(active?.url ?? "") ? "Default browser" : "Preview";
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
      onSettings?.(i.section, i.page);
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

  const allLoaded =
    (!chatEnabled || pages.loaded) &&
    (!resourceEnabled || (resources.loaded && resourceKindsMatch)) &&
    (!isWidgetFilter || store.loaded);
  const anyLoading =
    (chatEnabled && (!pages.loaded || pages.loading)) ||
    (resourceEnabled && (!resources.loaded || resources.loading || !resourceKindsMatch)) ||
    (isWidgetFilter && !store.loaded);
  const widgetError = isWidgetFilter ? store.error : null;

  const emptyMessage = cmdkEmptyMessage(activeFilter, isWidgetFilter ? q : isResourceFilter ? resources.q : pages.q, asks, gotResources);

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
              placeholder={activeFilterDef ? activeFilterDef.placeholder : CMDK_PLACEHOLDER}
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
                <span>{CMDK_WORDS.loading}</span>
              </li>
            )}
            {allLoaded && (!chatEnabled || pages.error === null) && (!resourceEnabled || resources.error === null) && widgetError === null && shown.length === 0 && (
              <li className={styles.empty} data-testid="cmdk-empty">
                <span>{emptyMessage}</span>
                {activeFilter && (
                  <button data-command="search.query" type="button" className={styles.emptyAction} onClick={clearFilter}>
                    {CMDK_WORDS.clearFilter}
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
                      <KindGlyph kind={i.kind} overview={i.overview} />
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
                <span>{CMDK_WORDS.loadingMore}</span>
              </li>
            )}
            {chatEnabled && pages.error !== null && <li className={styles.empty}>{CMDK_WORDS.chatsFailed(pages.error)}</li>}
            {resourceEnabled && resources.error !== null && (
              <li className={styles.empty} data-testid="cmdk-resource-error">
                {CMDK_WORDS.resourcesFailed(resources.error)}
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
                        ? plainWebAction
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
                      <kbd className={styles.kbd}>⌥↵</kbd> {browser ? "Preview" : "Default browser"}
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
