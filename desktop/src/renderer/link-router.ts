/**
 * Central app-level link & resource dispatcher (owner #1211, Phase 1).
 *
 * Every resource ref (`doc:`, `task:`, `blob:`, `chat:`), markdown link, and
 * primitive-pane link flows through `dispatchAppLink`:
 * - Unsafe protocols (`javascript:`, `data:`, `file:`, `vbscript:`, etc.) are
 *   denied immediately without mutating workspace state.
 * - In-document `#anchor` links stay internal to the document.
 * - Explicit downloads and explicit external-open actions retain their meaning.
 * - The click rule (`linkOptions`, the only place modifiers are read): a click
 *   or Enter opens the shared Preview Modal and leaves the layout alone;
 *   ⌘ (Ctrl elsewhere) opens a canvas pane; ⌘⇧ a new canvas tab. It holds for
 *   every ref, portal URL (`/d/<path>`, `/tasks/<id>`, `/b/<sha256>`), web URL
 *   and tunnel, from chat, canvas panes, ⌘K and notifications alike. A plain
 *   `chat:` or `bot:` open goes to the main chat, shown if it was hidden.
 * - A pane opens as a right-hand split (or fills an empty canvas) beside
 *   `originPaneId` (or the focused/last-active pane), unzooming if zoomed and
 *   switching Full-Area Chat (`form: "full"`) to Side Chat (`form: "side"`)
 *   without losing conversation, draft, or scroll. An open preview closes.
 * - `mailto:` and explicit external/download actions use `openExternal`.
 * - Option (Alt) held on a web URL or `tunnel:<id>` ref opens it in the default
 *   browser instead, whatever else is held; other refs ignore it.
 * - A store widget manifest (`doc:widgets/<id>/manifest.json`, no
 *   version) opened as a pane or tab mounts the widget itself (⌘-click,
 *   Preview Modal "Open in pane"); a normal click previews the manifest doc.
 * - A widget ref (`widget:<id>`, or a portal link to its manifest
 *   `/d/widgets/<id>/manifest.json`) previews the live widget on a normal
 *   click and mounts it in a pane or new tab on ⌘-click / ⌘⇧-click.
 */
import type { AxeApi, MenuLink } from "../shared/ipc";
import {
  canonicalOrigin,
  isActiveServerBlobOrigin,
  isControlPlaneLoginUrl,
  isControlPlaneUrl,
  validateBrowserUrl,
} from "../shared/browser";
import type { LinkModifiers, ResourceOpenRef } from "../shared/canvas/contract";
import { collectPaneIds, hasPane } from "../shared/canvas/split-tree";
import { isStoreWidgetId, storeWidgetIdFromPath, storeWidgetManifestPath, storeWidgetRef } from "../shared/canvas/store-widgets";
import { normalizeRef, parseRef, parseRunId, portalPath } from "../shared/refs";
import { loadStoreWidget } from "./canvas/store-widgets";
import type { HudStore, PaneView } from "./hud-store";
import type { WorkspaceStoreApi } from "./workspace-store";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SHA256_RE = /^[0-9a-f]{64}$/i;

export type ParsedAppLink =
  | { kind: "anchor"; hash: string }
  | { kind: "preset"; widgetId: "axe.doc" | "axe.task" | "axe.run" | "axe.blob" | "axe.chat" | "axe.browser"; bindings: Record<string, unknown> }
  | { kind: "bot"; bot: string }
  | { kind: "widget"; id: string }
  | { kind: "portal_ref"; ref: string }
  | { kind: "external"; url: string }
  | { kind: "denied"; reason: "unsafe_protocol" | "invalid_target" };

/**
 * Extension hook for Phase 2 (`axe.browser`).
 * Returning `true` indicates the resolver handled the URL (e.g. opened a
 * `WebContentsView` browser pane). Returning `false` falls back to
 * `api.openExternal(url)`.
 */
export type BrowserLinkResolver = (
  url: string,
  ctx: {
    originPaneId?: string | null;
    workspace: WorkspaceStoreApi;
    hud: HudStore;
  },
) => boolean | Promise<boolean>;

export type AppLinkContext = {
  api: AxeApi;
  workspace: WorkspaceStoreApi;
  hud: HudStore;
  /** Active server host (e.g. `127.0.0.1:8790` or `axe.hlab`) for recognizing portal URLs. */
  serverHost?: string;
  /** Active server canonical origin (e.g. `http://127.0.0.1:8790` or `https://portal.example.com`). */
  serverUrl?: string;
  /** Optional Phase 2 browser pane resolver. Default temporary handoff calls `api.openExternal`. */
  browserResolver?: BrowserLinkResolver;
};

export type SplitPlacementOverride = {
  anchorPaneId: string;
  position: "right" | "bottom";
};

/** Where a user's click asks for the item; none: the Preview Modal. */
export type LinkPlace = Pick<AppLinkOptions, "pane" | "newTab" | "altKey">;

/** The click rule: what the modifiers held with a click or Enter ask for.
 *  Option (Alt) is only passed on: `dispatchAppLink` decides whether the
 *  target heeds it. */
export function linkOptions(e: LinkModifiers = {}): LinkPlace {
  return {
    ...(e.metaKey || e.ctrlKey ? (e.shiftKey ? { newTab: true } : { pane: true }) : {}),
    ...(e.altKey ? { altKey: true } : {}),
  };
}

/** The click rule for a link a web page sends to a new window. Electron gives
 *  only the disposition: ⌘-click is `background-tab`; ⌘⇧-click cannot be told
 *  from a plain `target="_blank"` click, so both preview. */
export function windowOpenOptions(disposition: string | undefined): LinkPlace {
  return disposition === "background-tab" ? { pane: true } : {};
}

/** The link a widget's `openResource` names, or null when malformed. */
export function resourceRefToLink(ref: ResourceOpenRef): string | null {
  switch (ref.kind) {
    case "doc":
      return typeof ref.resource.path === "string" ? `doc:${ref.resource.path}` : null;
    case "task":
      return typeof ref.resource.taskId === "number" ? `task:${ref.resource.taskId}` : null;
    case "blob":
      return typeof ref.resource.sha256 === "string" ? `blob:${ref.resource.sha256}` : null;
    case "chat":
      return typeof ref.resource.chatId === "number" ? `chat:${ref.resource.chatId}` : null;
    case "browser":
      return typeof ref.resource.url === "string" ? ref.resource.url : null;
  }
}

export type AppLinkOptions = {
  originPaneId?: string | null;
  /** Optional one-shot manual split placement override (e.g. from `⌘D` / `⌘⇧D` -> `⌘K`).
   *  Overrides placement direction/anchor and fails honestly if `anchorPaneId` is
   *  no longer present in the workspace tree. */
  splitPlacement?: SplitPlacementOverride;
  /** Opens the item in a canvas pane instead of the Preview Modal (⌘-click). */
  pane?: boolean;
  /** When true, creates and activates a new canvas workspace tab containing the opened resource
   *  (preserving prior tabs and main-chat selection). Ignored when `splitPlacement` is set. */
  newTab?: boolean;
  /** Option (Alt) was held: a web target (`opensInDefaultBrowser`) opens in the default browser,
   *  over every other placement; any other target ignores it. */
  altKey?: boolean;
  explicitExternal?: boolean;
  download?: boolean;
  /** Optional display filename forwarded when opening a `blob:` in `axe.blob` or Preview Modal. */
  name?: string;
  /** Optional thread id forwarded when opening a `chat:` in `axe.chat`. */
  threadId?: number;
  /** How a `task:` or `run:` starts, in the preview and in a pane (a task on its Runs tab, a run that follows its chat). */
  view?: PaneView;
  /** Optional handler for in-document `#anchor` navigation. */
  onAnchor?: (hash: string) => void;
};

export type DispatchOutcome =
  | { ok: true; action: "anchor"; hash: string }
  | { ok: true; action: "preview"; kind: "doc" | "task" | "run" | "blob" | "browser" | "widget" }
  | { ok: true; action: "chat"; chatId: number; threadId?: number }
  | { ok: true; action: "pane"; paneId: string; position: "fill" | "right" | "bottom" | "reuse"; tabId?: string }
  | { ok: true; action: "external"; url: string }
  | { ok: true; action: "portal"; ref: string }
  | { ok: true; action: "browser_hook"; url: string }
  | { ok: false; reason: "unsafe_protocol" | "invalid_target" | "open_failed"; message?: string }
  /** Option-open refused by Main's external-link guard (or it failed); `LinkDispatchProvider` tells the user. */
  | { ok: false; reason: "external_refused"; message: string };

/** What a right-clicked link's menu is about: an axe ref, or an address exactly
 *  as it was written (a Portal path on its server); null for what is no link
 *  to elsewhere (`#heading`, a picture's own data). */
export function menuLink(raw: string, serverUrl: string | undefined): MenuLink | null {
  const target = raw.trim();
  if (!target || /^(#|data:|axe-blob:)/i.test(target)) return null;
  if (parseRef(target.replace(/^[a-z]+(?=:)/i, (kind) => kind.toLowerCase()))) {
    const ref = normalizeRef(target);
    return ref && !(ref.startsWith("blob:") && !SHA256_RE.test(ref.slice(5))) ? { ref } : null;
  }
  return { url: target.startsWith("/") && !target.startsWith("//") ? `${canonicalOrigin(serverUrl) ?? ""}${target}` : target };
}

/** A web link Axe opens nowhere, whatever was asked for: too long, or with a password in it. */
export const refusedLink = (target: string): boolean => /^https?:/i.test(target.trim()) && !validateBrowserUrl(target).ok;

/** Whether Option (Alt) sends `target` to the default browser: a full `http(s)` URL
 *  (portal URLs too) or a `tunnel:<id>` ref. Other axe refs open in the app. */
export function opensInDefaultBrowser(target: string): boolean {
  const t = target.trim();
  return /^https?:\/\//i.test(t) || parseRef(t)?.kind === "tunnel";
}

async function openOutside(url: string, api: AxeApi): Promise<DispatchOutcome> {
  const res = await api.openExternal(url);
  return res.ok ? { ok: true, action: "external", url } : { ok: false, reason: "external_refused", message: res.error };
}

/** Opens a validated web target in the default browser, leaving canvas and preview alone. */
async function openInDefaultBrowser(rawTarget: string, parsed: ParsedAppLink, api: AxeApi): Promise<DispatchOutcome> {
  // A tunnel opens at its Portal page; a blob only through the signed link Main asks for.
  const ref =
    parsed.kind !== "preset"
      ? null
      : typeof parsed.bindings.tunnelId === "string"
        ? `tunnel:${parsed.bindings.tunnelId}`
        : parsed.widgetId === "axe.blob"
          ? `blob:${String(parsed.bindings.sha256)}`
          : null;
  const url = ref ? null : new URL(rawTarget.trim()).toString();
  const res = ref ? await api.openPortal(ref) : await api.openExternal(url!);
  if (!res.ok) return { ok: false, reason: "external_refused", message: res.error };
  return ref ? { ok: true, action: "portal", ref } : { ok: true, action: "external", url: url! };
}

/** Parses a ref string or URL into a canonical app link target. */
export function parseAppLink(rawTarget: string, serverHost?: string, serverUrl?: string): ParsedAppLink {
  const target = rawTarget.trim();
  if (!target) return { kind: "denied", reason: "invalid_target" };

  // 1. In-document anchor (`#heading-id`).
  if (target.startsWith("#")) {
    return { kind: "anchor", hash: target.slice(1) };
  }

  // 2. Typed axe ref (`doc:...`, `task:...`, `blob:...`, `chat:...`, etc.).
  const ref = parseRef(target);
  if (ref) {
    switch (ref.kind) {
      case "doc": {
        const cleanPath = ref.id.split(/[#?]/)[0].replace(/^\/+/, "");
        if (!cleanPath) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.doc", bindings: { path: cleanPath } };
      }
      case "task": {
        if (!/^\d+$/.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        const taskId = Number(ref.id);
        if (!Number.isSafeInteger(taskId) || taskId <= 0) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.task", bindings: { taskId } };
      }
      case "run": {
        const run = parseRunId(ref.id);
        return run ? { kind: "preset", widgetId: "axe.run", bindings: run } : { kind: "denied", reason: "invalid_target" };
      }
      case "blob": {
        if (!SHA256_RE.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.blob", bindings: { sha256: ref.id.toLowerCase() } };
      }
      case "chat": {
        const [rawId, search = ""] = ref.id.split("?");
        if (!/^\d+$/.test(rawId)) return { kind: "denied", reason: "invalid_target" };
        const chatId = Number(rawId);
        if (!Number.isSafeInteger(chatId) || chatId <= 0) return { kind: "denied", reason: "invalid_target" };
        const threadRaw = new URLSearchParams(search).get("thread");
        const threadId = threadRaw && /^\d+$/.test(threadRaw) ? Number(threadRaw) : undefined;
        return {
          kind: "preset",
          widgetId: "axe.chat",
          bindings: { chatId, ...(threadId && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}) },
        };
      }
      case "bot": {
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/i.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "bot", bot: ref.id };
      }
      case "tunnel": {
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(ref.id)) return { kind: "denied", reason: "invalid_target" };
        return { kind: "preset", widgetId: "axe.browser", bindings: { tunnelId: ref.id } };
      }
      case "widget":
        return isStoreWidgetId(ref.id) ? { kind: "widget", id: ref.id } : { kind: "denied", reason: "invalid_target" };
      default:
        return { kind: "portal_ref", ref: `${ref.kind}:${ref.id}` };
    }
  }

  // 3. Relative portal path (`/d/<path>`, `/tasks/<id>`, `/b/<sha256>`).
  if (target.startsWith("/")) {
    const mapped = parsePortalPathname(target);
    if (mapped) return mapped;
    return { kind: "denied", reason: "invalid_target" };
  }

  // 4. Full URL: enforce protocol allowlist first.
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { kind: "denied", reason: "invalid_target" };
  }

  if (!SAFE_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return { kind: "denied", reason: "unsafe_protocol" };
  }

  // Recognize same-host portal links (`http(s)://<serverHost>/d/...`, `/tasks/...`, `/b/...`).
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && serverHost) {
    const normalizedServer = serverHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    if (parsed.host.toLowerCase() === normalizedServer) {
      const mapped = parsePortalPathname(parsed.pathname + parsed.search);
      if (mapped) return mapped;
    }
  }

  // Recognize active-server blob-host links (`b.<host>` / `b-<host>` serving `/b/<sha256>[/<name>]`).
  if (serverUrl && isActiveServerBlobOrigin(parsed.toString(), serverUrl)) {
    const mapped = parsePortalPathname(parsed.pathname + parsed.search);
    if (mapped?.kind === "preset" && mapped.widgetId === "axe.blob") {
      return mapped;
    }
  }

  return { kind: "external", url: parsed.toString() };
}

function parsePortalPathname(pathWithQuery: string): ParsedAppLink | null {
  const [pathname, search = ""] = pathWithQuery.split("?");
  const params = new URLSearchParams(search);

  // `/d/<doc path>`
  if (pathname.startsWith("/d/")) {
    const raw = pathname.slice(3);
    const decoded = raw
      .split("/")
      .filter(Boolean)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      })
      .join("/");
    if (!decoded) return null;
    const version = params.get("version") || undefined;
    // A link to a widget's manifest names the widget; a pinned version stays the doc.
    const widgetId = version ? null : storeWidgetIdFromPath(decoded);
    if (widgetId) return { kind: "widget", id: widgetId };
    return {
      kind: "preset",
      widgetId: "axe.doc",
      bindings: { path: decoded, ...(version ? { version } : {}) },
    };
  }

  // `/tasks/<id>`
  const taskMatch = /^\/tasks\/(\d+)(?:\/|$)/.exec(pathname);
  if (taskMatch) {
    const taskId = Number(taskMatch[1]);
    if (Number.isSafeInteger(taskId) && taskId > 0) {
      return { kind: "preset", widgetId: "axe.task", bindings: { taskId } };
    }
  }

  // `/b/<sha256>[/<name>]`
  const blobMatch = /^\/b\/([0-9a-f]{64})(?:\/([^/]+))?/i.exec(pathname);
  if (blobMatch) {
    let name: string | undefined;
    if (blobMatch[2]) {
      try {
        name = decodeURIComponent(blobMatch[2]);
      } catch {
        name = blobMatch[2];
      }
    }
    return {
      kind: "preset",
      widgetId: "axe.blob",
      bindings: { sha256: blobMatch[1].toLowerCase(), ...(name ? { name } : {}) },
    };
  }

  // `/bots/<name>`
  const botMatch = /^\/bots\/([a-z0-9][a-z0-9-]{0,39})(?:\/|$)/i.exec(pathname);
  if (botMatch) {
    return { kind: "bot", bot: botMatch[1] };
  }

  // `/chats/<id>`
  const chatMatch = /^\/chats\/(\d+)(?:\/|$)/.exec(pathname);
  if (chatMatch) {
    const chatId = Number(chatMatch[1]);
    if (Number.isSafeInteger(chatId) && chatId > 0) {
      const threadRaw = params.get("thread");
      const threadId = threadRaw && /^\d+$/.test(threadRaw) ? Number(threadRaw) : undefined;
      return {
        kind: "preset",
        widgetId: "axe.chat",
        bindings: { chatId, ...(threadId && Number.isSafeInteger(threadId) && threadId > 0 ? { threadId } : {}) },
      };
    }
  }

  return null;
}

/** Opens a pane via strict manual split override, new workspace tab, or default right-hand auto-split. */
function openPaneWithPlacement(
  workspace: WorkspaceStoreApi,
  input: {
    widgetId: string;
    bindings: Record<string, unknown>;
    originPaneId?: string | null;
    splitPlacement?: SplitPlacementOverride;
    newTab?: boolean;
    manifestRef?: string;
    view?: PaneView;
  },
): { ok: true; paneId: string; position: "fill" | "right" | "bottom"; tabId?: string } | { ok: false; message: string } {
  const ws = workspace.getState();
  const extra = {
    ...(input.manifestRef ? { manifestRef: input.manifestRef } : {}),
    ...(input.view?.config ? { config: input.view.config } : {}),
  };
  const uiState = input.view?.uiState;
  if (input.splitPlacement) {
    const res = ws.splitPaneManual({
      targetPaneId: input.splitPlacement.anchorPaneId,
      position: input.splitPlacement.position,
      widgetId: input.widgetId,
      bindings: input.bindings,
      requireAnchor: true,
      ...extra,
    });
    if (!res.ok) return { ok: false, message: res.error.message };
    if (uiState) ws.setPaneUiState(res.value.pane.paneId, uiState);
    return { ok: true, paneId: res.value.pane.paneId, position: input.splitPlacement.position, tabId: workspace.getState().activeTabId };
  }
  if (input.newTab) {
    const res = ws.openPaneInNewTab({
      widgetId: input.widgetId,
      bindings: input.bindings,
      ...extra,
    });
    if (!res.ok) return { ok: false, message: res.error.message };
    if (uiState) ws.setPaneUiState(res.value.pane.paneId, uiState);
    return { ok: true, paneId: res.value.pane.paneId, position: "fill", tabId: res.value.tab.id };
  }
  const res = ws.openAutoSplitPane({
    widgetId: input.widgetId,
    bindings: input.bindings,
    originPaneId: input.originPaneId,
    ...extra,
  });
  if (!res.ok) return { ok: false, message: res.error.message };
  if (uiState) ws.setPaneUiState(res.value.pane.paneId, uiState);
  return { ok: true, paneId: res.value.pane.paneId, position: res.value.position, tabId: workspace.getState().activeTabId };
}

/**
 * Mounts store widget `id` from its `widgets/<id>/manifest.json` doc:
 * loads and validates the manifest in Main, registers it at Tier 2, and opens
 * it with the usual placement. `null` when Main cannot load manifests (the
 * browser lab), so the caller falls back to the doc viewer.
 */
async function openStoreWidget(
  ctx: AppLinkContext,
  id: string,
  opts: AppLinkOptions,
): Promise<DispatchOutcome | null> {
  if (!ctx.api.widgetLoadManifest) return null;
  if (opts.splitPlacement && !hasPane(ctx.workspace.getState().root, opts.splitPlacement.anchorPaneId)) {
    return { ok: false, reason: "open_failed", message: "Target split pane is no longer available" };
  }
  const loaded = await loadStoreWidget(ctx.api, ctx.workspace.getState().registry, id);
  if (!loaded) return null;
  if (!loaded.ok) return { ok: false, reason: "open_failed", message: loaded.message };
  const opened = openPaneWithPlacement(ctx.workspace, {
    widgetId: id,
    bindings: {},
    originPaneId: opts.originPaneId,
    splitPlacement: opts.splitPlacement,
    newTab: opts.newTab,
    manifestRef: storeWidgetRef(id),
  });
  if (!opened.ok) return { ok: false, reason: "open_failed", message: opened.message };
  revealCanvas(ctx.hud);
  return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
}

/** Uncovers a pane just opened: closes the preview it was opened from, and switches Full-Area
 *  Chat (`form: "full"`) to Side Chat (`form: "side"`) while preserving chat/draft/scroll. */
export function revealCanvas(hud: HudStore): void {
  const s = hud.getState();
  if (s.preview) s.setPreview(null);
  if (s.form === "full") {
    s.setForm("side");
  }
}

/** Shows a chat (a thread over its parent) in the main chat, uncovered and visible. */
export function showInMainChat(hud: HudStore, chatId: number, threadId?: number | null): void {
  const s = hud.getState();
  s.setPreview(null);
  s.open();
  s.setChat(chatId);
  if (threadId) s.openThread(threadId);
  else if (s.threadId !== null || s.threadDraft !== null) s.closeThread();
}

/** Resolves the active profile's canonical Control Plane origin (`scheme://host[:port]`). */
export function resolveControlPlaneOrigin(ctx: Pick<AppLinkContext, "serverUrl" | "serverHost">): string | null {
  const fromUrl = canonicalOrigin(ctx.serverUrl);
  if (fromUrl) return fromUrl;
  const host = ctx.serverHost?.trim();
  if (!host) return null;
  if (/^https?:\/\//i.test(host)) return canonicalOrigin(host);
  return canonicalOrigin(`http://${host}`);
}

/** Finds an existing non-tunnel `axe.browser` pane already pointed at `serverOrigin`. */
export function findExistingControlPlanePane(workspace: WorkspaceStoreApi, serverOrigin: string): string | null {
  const ws = workspace.getState();
  if (!ws.root) return null;
  const ids = collectPaneIds(ws.root);
  const matches = (paneId: string) => {
    const pane = ws.panes[paneId];
    if (!pane || pane.widgetId !== "axe.browser") return false;
    const b = pane.bindings as { url?: unknown; tunnelId?: unknown };
    if (typeof b.tunnelId === "string" && b.tunnelId.length > 0) return false;
    return typeof b.url === "string" && isControlPlaneUrl(b.url, serverOrigin);
  };
  if (ws.focusedPaneId && ids.includes(ws.focusedPaneId) && matches(ws.focusedPaneId)) {
    return ws.focusedPaneId;
  }
  return ids.find(matches) ?? null;
}

/** Bundled widgets that open with no bindings: the read-only overviews, of which one per tab is enough, and Terminal. */
export type OverviewWidgetId = "axe.tasks" | "axe.cost" | "axe.runs" | "axe.attention" | "axe.services" | "axe.fleet" | "axe.goals" | "axe.pulse" | "axe.terminal";

export type OpenOverviewOptions = {
  originPaneId?: string | null;
  splitPlacement?: SplitPlacementOverride;
  newTab?: boolean;
};

/**
 * Opens an overview pane (`axe.tasks`, `axe.cost`, `axe.runs`,
 * `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals`, `axe.pulse`):
 * focuses the one already in the active tab, else splits beside the origin (or fills an empty tab);
 * a split placement or `newTab` always opens a new pane, and so does Terminal (`axe.terminal`).
 */
export function openOverview(
  ctx: Pick<AppLinkContext, "workspace" | "hud">,
  widgetId: OverviewWidgetId,
  opts: OpenOverviewOptions = {},
): DispatchOutcome {
  if (!opts.splitPlacement && !opts.newTab && widgetId !== "axe.terminal") {
    const ws = ctx.workspace.getState();
    const existing = ws.root ? collectPaneIds(ws.root).find((id) => ws.panes[id]?.widgetId === widgetId) : undefined;
    if (existing) {
      if (ws.zoomedPaneId && ws.zoomedPaneId !== existing) ws.setZoom(null);
      ws.focusPane(existing);
      revealCanvas(ctx.hud);
      return { ok: true, action: "pane", paneId: existing, position: "reuse" };
    }
  }
  const opened = openPaneWithPlacement(ctx.workspace, {
    widgetId,
    bindings: {},
    originPaneId: opts.originPaneId,
    splitPlacement: opts.splitPlacement,
    newTab: opts.newTab,
  });
  if (!opened.ok) return { ok: false, reason: "open_failed", message: opened.message };
  revealCanvas(ctx.hud);
  return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
}

export type OpenControlPlaneOptions = {
  /** Specific path on the Control Plane (e.g. `/runtimes`). Defaults to `/`. */
  path?: string;
  /** One portal item (e.g. `page:runtimes`, `routine:9`, mapped via `portalPath`): it follows
   *  the click rule, so it previews unless a place is given. Without it the whole Control
   *  Plane opens, a workspace that is always a pane or tab. */
  ref?: string;
  /** A `path` that is one item too: it previews as a `ref` does. */
  preview?: boolean;
  pane?: boolean;
  originPaneId?: string | null;
  splitPlacement?: SplitPlacementOverride;
  /** When true, opens Control Plane in a new canvas workspace tab instead of reusing an existing pane. */
  newTab?: boolean;
  /** Reuse & focus an existing Control Plane browser pane instead of duplicating it. Defaults to `true`. */
  reuseExisting?: boolean;
};

/**
 * Opens the active profile's Control Plane in an embedded `axe.browser` canvas pane
 * (one item of it, `opts.ref`, in the Preview Modal unless a place is given).
 * Reuses and focuses an existing Control Plane pane on repeated activation instead
 * of duplicating panes, and switches Full-Area Chat to Side Chat.
 */
export async function openControlPlane(
  ctx: AppLinkContext,
  opts: OpenControlPlaneOptions = {},
): Promise<DispatchOutcome> {
  const refPath = opts.ref ? portalPath(opts.ref) : null;
  if (opts.ref && refPath === null) return { ok: false, reason: "invalid_target" };
  const origin = resolveControlPlaneOrigin(ctx);
  if (!origin) return { ok: false, reason: "open_failed", message: "Not connected to a server" };

  const rawPath = opts.path ?? refPath ?? "/";
  const safePath = rawPath.startsWith("/") && !rawPath.startsWith("//") && !rawPath.startsWith("/\\") ? rawPath : "/";
  const targetUrl = `${origin}${safePath}`;
  const explicitTarget = Boolean(opts.path || opts.ref);

  if ((opts.ref || opts.preview) && !opts.pane && !opts.newTab && !opts.splitPlacement) {
    ctx.hud.getState().setPreview({ kind: "browser", url: targetUrl, target: opts.ref ?? targetUrl });
    return { ok: true, action: "preview", kind: "browser" };
  }

  if (!opts.splitPlacement && !opts.newTab && opts.reuseExisting !== false) {
    const existingPaneId = findExistingControlPlanePane(ctx.workspace, origin);
    if (existingPaneId) {
      const ws = ctx.workspace.getState();
      if (ws.zoomedPaneId && ws.zoomedPaneId !== existingPaneId) {
        ws.setZoom(null);
      }
      ws.focusPane(existingPaneId);
      revealCanvas(ctx.hud);

      const pane = ws.panes[existingPaneId];
      const currentUrl = typeof pane?.bindings?.url === "string" ? pane.bindings.url : "";
      const currentTitle = ws.titles[existingPaneId]?.title ?? "";
      if (explicitTarget && currentUrl !== targetUrl) {
        ws.configurePane(existingPaneId, {
          mode: "replace",
          bindings: { url: targetUrl },
        });
      } else if (isControlPlaneLoginUrl(currentUrl, origin) || currentTitle === "axe: sign in") {
        void ctx.api.browserAction?.(existingPaneId, "authenticate");
      }
      return { ok: true, action: "pane", paneId: existingPaneId, position: "reuse" };
    }
  }

  const opened = openPaneWithPlacement(ctx.workspace, {
    widgetId: "axe.browser",
    bindings: { url: targetUrl },
    originPaneId: opts.originPaneId,
    splitPlacement: opts.splitPlacement,
    newTab: opts.newTab,
  });
  if (!opened.ok) {
    return { ok: false, reason: "open_failed", message: opened.message };
  }
  revealCanvas(ctx.hud);
  return {
    ok: true,
    action: "pane",
    paneId: opened.paneId,
    position: opened.position,
    ...(opened.tabId ? { tabId: opened.tabId } : {}),
  };
}

/**
 * Central link dispatch entry point across chat markdown, ref chips,
 * primitive panes, and other app links.
 */
export async function dispatchAppLink(
  rawTarget: string,
  ctx: AppLinkContext,
  opts: AppLinkOptions = {},
): Promise<DispatchOutcome> {
  const parsed = parseAppLink(rawTarget, ctx.serverHost, ctx.serverUrl);
  if (parsed.kind === "denied") {
    return { ok: false, reason: parsed.reason };
  }

  if (parsed.kind === "anchor") {
    opts.onAnchor?.(parsed.hash);
    return { ok: true, action: "anchor", hash: parsed.hash };
  }

  if (opts.altKey && opensInDefaultBrowser(rawTarget) && !refusedLink(rawTarget)) {
    return openInDefaultBrowser(rawTarget, parsed, ctx.api);
  }

  // Explicit external-open or download retains its external/download meaning.
  if ((opts.explicitExternal || opts.download) && !refusedLink(rawTarget)) {
    if (parsed.kind === "external") return openOutside(parsed.url, ctx.api);
    if (parsed.kind === "bot") {
      const botRef = `bot:${parsed.bot}`;
      await ctx.api.openPortal(botRef);
      return { ok: true, action: "portal", ref: botRef };
    }
    if (parsed.kind === "portal_ref") {
      await ctx.api.openPortal(parsed.ref);
      return { ok: true, action: "portal", ref: parsed.ref };
    }
    if (parsed.kind === "widget") {
      const widgetRef = `widget:${parsed.id}`;
      await ctx.api.openPortal(widgetRef);
      return { ok: true, action: "portal", ref: widgetRef };
    }
    if (parsed.kind === "preset") {
      if (parsed.widgetId === "axe.browser") {
        if (typeof parsed.bindings.url === "string") {
          await ctx.api.openExternal(parsed.bindings.url);
          return { ok: true, action: "external", url: parsed.bindings.url };
        }
        const tunnelRef = `tunnel:${String(parsed.bindings.tunnelId)}`;
        await ctx.api.openPortal(tunnelRef);
        return { ok: true, action: "portal", ref: tunnelRef };
      }
      const refStr =
        parsed.widgetId === "axe.doc"
          ? `doc:${String(parsed.bindings.path)}`
          : parsed.widgetId === "axe.task"
            ? `task:${String(parsed.bindings.taskId)}`
            : parsed.widgetId === "axe.run"
              ? `run:${String(parsed.bindings.source)}/${String(parsed.bindings.runId)}`
            : parsed.widgetId === "axe.blob"
              ? `blob:${String(parsed.bindings.sha256)}`
              : `chat:${String(parsed.bindings.chatId)}`;
      await ctx.api.openPortal(refStr);
      return { ok: true, action: "portal", ref: refStr };
    }
  }

  const openInPreview = !opts.pane && !opts.splitPlacement && !opts.newTab;

  if (parsed.kind === "bot") {
    if (opts.splitPlacement && !hasPane(ctx.workspace.getState().root, opts.splitPlacement.anchorPaneId)) {
      return { ok: false, reason: "open_failed", message: "Target split pane is no longer available" };
    }
    const paired = await ctx.api.hubAction({ type: "pairChat", bot: parsed.bot });
    if (!paired.ok) {
      return { ok: false, reason: "open_failed", message: paired.error };
    }
    if (openInPreview) {
      showInMainChat(ctx.hud, paired.value.id);
      return { ok: true, action: "chat", chatId: paired.value.id };
    }
    const opened = openPaneWithPlacement(ctx.workspace, {
      widgetId: "axe.chat",
      bindings: { chatId: paired.value.id },
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      newTab: opts.newTab,
    });
    if (!opened.ok) {
      return { ok: false, reason: "open_failed", message: opened.message };
    }
    revealCanvas(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  if (parsed.kind === "widget") {
    if (openInPreview) {
      ctx.hud.getState().setPreview({ kind: "widget", widgetId: parsed.id, target: `widget:${parsed.id}` });
      return { ok: true, action: "preview", kind: "widget" };
    }
    const mounted = await openStoreWidget(ctx, parsed.id, opts);
    if (mounted) return mounted;
    // No Main to load manifests (the browser lab): show the manifest doc.
    const opened = openPaneWithPlacement(ctx.workspace, {
      widgetId: "axe.doc",
      bindings: { path: storeWidgetManifestPath(parsed.id) },
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      newTab: opts.newTab,
    });
    if (!opened.ok) return { ok: false, reason: "open_failed", message: opened.message };
    revealCanvas(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  if (parsed.kind === "preset") {
    const bindings: Record<string, unknown> = { ...parsed.bindings };
    if (parsed.widgetId === "axe.blob" && opts.name && !bindings.name) {
      bindings.name = opts.name;
    }
    if (
      parsed.widgetId === "axe.chat" &&
      typeof opts.threadId === "number" &&
      Number.isSafeInteger(opts.threadId) &&
      opts.threadId > 0 &&
      !bindings.threadId
    ) {
      bindings.threadId = opts.threadId;
    }
    if (openInPreview) {
      if (parsed.widgetId === "axe.chat") {
        const chatId = Number(bindings.chatId);
        const threadId = typeof bindings.threadId === "number" ? bindings.threadId : undefined;
        showInMainChat(ctx.hud, chatId, threadId);
        return { ok: true, action: "chat", chatId, ...(threadId !== undefined ? { threadId } : {}) };
      }
      if (parsed.widgetId === "axe.doc") {
        ctx.hud.getState().setPreview({
          kind: "doc",
          path: String(bindings.path),
          ...(typeof bindings.version === "string" ? { version: bindings.version } : {}),
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "doc" };
      }
      if (parsed.widgetId === "axe.task") {
        ctx.hud.getState().setPreview({
          kind: "task",
          taskId: Number(bindings.taskId),
          ...(opts.view ? { view: opts.view } : {}),
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "task" };
      }
      if (parsed.widgetId === "axe.run") {
        ctx.hud.getState().setPreview({
          kind: "run",
          source: bindings.source === "bot" ? "bot" : "task",
          runId: Number(bindings.runId),
          ...(opts.view ? { view: opts.view } : {}),
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "run" };
      }
      if (parsed.widgetId === "axe.blob") {
        ctx.hud.getState().setPreview({
          kind: "blob",
          sha256: String(bindings.sha256),
          ...(typeof bindings.name === "string" ? { name: bindings.name } : {}),
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "blob" };
      }
      if (parsed.widgetId === "axe.browser") {
        ctx.hud.getState().setPreview({
          kind: "browser",
          ...(typeof bindings.url === "string" ? { url: bindings.url } : {}),
          ...(typeof bindings.tunnelId === "string" ? { tunnelId: bindings.tunnelId } : {}),
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "browser" };
      }
    }
    if (parsed.widgetId === "axe.doc" && bindings.version === undefined) {
      const storeId = storeWidgetIdFromPath(String(bindings.path));
      const mounted = storeId ? await openStoreWidget(ctx, storeId, opts) : null;
      if (mounted) return mounted;
    }
    const opened = openPaneWithPlacement(ctx.workspace, {
      widgetId: parsed.widgetId,
      bindings,
      view: parsed.widgetId === "axe.task" || parsed.widgetId === "axe.run" ? opts.view : undefined,
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      newTab: opts.newTab,
    });
    if (!opened.ok) {
      return { ok: false, reason: "open_failed", message: opened.message };
    }
    revealCanvas(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  if (parsed.kind === "portal_ref") {
    return openControlPlane(ctx, {
      ref: parsed.ref,
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      pane: opts.pane,
      newTab: opts.newTab,
    });
  }

  // Ordinary http(s) URL: the Preview Modal, or the bundled `axe.browser` preset in a pane or tab.
  if (parsed.url.startsWith("http:") || parsed.url.startsWith("https:")) {
    // A link Axe refuses (too long, a password in it) says why in the preview, whatever place was asked for.
    const refused = refusedLink(rawTarget);
    if (openInPreview || refused) {
      const url = refused ? rawTarget.trim() : parsed.url;
      ctx.hud.getState().setPreview({
        kind: "browser",
        url,
        target: url,
      });
      return { ok: true, action: "preview", kind: "browser" };
    }
    if (ctx.browserResolver && !opts.splitPlacement && !opts.newTab) {
      const handled = await ctx.browserResolver(parsed.url, {
        originPaneId: opts.originPaneId,
        workspace: ctx.workspace,
        hud: ctx.hud,
      });
      if (handled) {
        revealCanvas(ctx.hud);
        return { ok: true, action: "browser_hook", url: parsed.url };
      }
    }
    const opened = openPaneWithPlacement(ctx.workspace, {
      widgetId: "axe.browser",
      bindings: { url: parsed.url },
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      newTab: opts.newTab,
    });
    if (!opened.ok) {
      return { ok: false, reason: "open_failed", message: opened.message };
    }
    revealCanvas(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  // Non-HTTP safe schemes (e.g. `mailto:`) open via OS handler without mutating workspace layout.
  return openOutside(parsed.url, ctx.api);
}
