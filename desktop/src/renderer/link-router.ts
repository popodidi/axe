/**
 * Central app-level link & resource dispatcher (owner #1211, Phase 1).
 *
 * Every resource ref (`doc:`, `task:`, `blob:`, `chat:`), markdown link, and
 * primitive-pane link flows through `dispatchAppLink`:
 * - Unsafe protocols (`javascript:`, `data:`, `file:`, `vbscript:`, etc.) are
 *   denied immediately without mutating workspace state.
 * - In-document `#anchor` links stay internal to the document.
 * - Explicit downloads and explicit external-open actions retain their meaning.
 * - Axe resource refs and same-host portal URLs (`/d/<path>`, `/tasks/<id>`,
 *   `/b/<sha256>`) open in the canvas via right-hand splits (or fill an empty
 *   canvas), anchoring to `originPaneId` (or focused/last-active pane),
 *   unzooming if zoomed, and switching Full-Area Chat (`form: "full"`) to Side
 *   Chat (`form: "side"`) without losing conversation, draft, or scroll.
 * - Ordinary `http:`/`https:` URLs and `tunnel:<id>` refs open in the bundled
 *   `axe.browser` preset (Phase 2) through the same right-hand canvas split
 *   policy (unless an explicit `browserResolver` override handles them).
 *   `mailto:` and explicit external/download actions still use `openExternal`.
 * - Option (Alt) held on a web URL or `tunnel:<id>` ref opens it in the default
 *   browser instead, whatever else is held; other refs ignore it.
 * - A store widget manifest (`doc:widgets/<id>/manifest.json`, no
 *   version) opened as a pane or tab mounts the widget itself (⌘K pick,
 *   ⌘-click, Preview Modal "Open in pane"); a normal click still previews the
 *   manifest doc.
 * - A widget ref (`widget:<id>`, or a portal link to its manifest
 *   `/d/widgets/<id>/manifest.json`) previews the live widget on a normal
 *   click and mounts it in a pane or new tab on ⌘-click / ⌘⇧-click.
 */
import type { AxeApi } from "../shared/ipc";
import {
  canonicalOrigin,
  isActiveServerBlobOrigin,
  isControlPlaneLoginUrl,
  isControlPlaneUrl,
} from "../shared/browser";
import { collectPaneIds, hasPane } from "../shared/canvas/split-tree";
import { isStoreWidgetId, storeWidgetIdFromPath, storeWidgetManifestPath, storeWidgetRef } from "../shared/canvas/store-widgets";
import { parseRef, portalPath } from "../shared/refs";
import { loadStoreWidget } from "./canvas/store-widgets";
import type { HudStore } from "./hud-store";
import type { WorkspaceStoreApi } from "./workspace-store";

const SAFE_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const SHA256_RE = /^[0-9a-f]{64}$/i;

export type ParsedAppLink =
  | { kind: "anchor"; hash: string }
  | { kind: "preset"; widgetId: "axe.doc" | "axe.task" | "axe.blob" | "axe.chat" | "axe.browser"; bindings: Record<string, unknown> }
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

export type ChatClickMode = "preview" | "pane" | "new_tab";

/** Modifier keys of the click or key press that opens a link. */
export type LinkModifiers = {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
};

/** Maps click modifier keys inside chat surfaces to the unified interaction model:
 *  - Normal click -> `"preview"` (shared Preview Modal)
 *  - Cmd+click (macOS) / Ctrl+click (non-macOS) -> `"pane"` (canvas BSP pane)
 *  - Cmd+Shift+click / Ctrl+Shift+click -> `"new_tab"` (new canvas workspace tab)
 */
export function chatClickModeFromModifiers(e: LinkModifiers): ChatClickMode {
  const primaryMod = Boolean(e.metaKey || e.ctrlKey);
  if (!primaryMod) return "preview";
  return e.shiftKey ? "new_tab" : "pane";
}

/** `openLink` options for a click on a link or ref in chat. Option (Alt) is
 *  only passed on: `dispatchAppLink` decides whether the target heeds it. */
export function chatLinkOptions(e: LinkModifiers): Pick<AppLinkOptions, "preview" | "newTab" | "altKey"> {
  const mode = chatClickModeFromModifiers(e);
  return {
    ...(mode === "preview" ? { preview: true } : mode === "new_tab" ? { newTab: true } : {}),
    ...(e.altKey ? { altKey: true } : {}),
  };
}

export type AppLinkOptions = {
  originPaneId?: string | null;
  /** Optional one-shot manual split placement override (e.g. from `⌘D` / `⌘⇧D` -> `⌘K`).
   *  Overrides placement direction/anchor and fails honestly if `anchorPaneId` is
   *  no longer present in the workspace tree. */
  splitPlacement?: SplitPlacementOverride;
  /** When true, opens the item in the lightweight Preview Modal without mutating canvas layout
   *  or leaving full-area chat (used for normal clicks inside chat surfaces). */
  preview?: boolean;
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
  /** Optional chat-surface navigation handler for normal clicks on `chat:` / `bot:` refs inside chat. */
  onChat?: (chatId: number, threadId?: number) => void;
  /** Optional handler for in-document `#anchor` navigation. */
  onAnchor?: (hash: string) => void;
};

export type DispatchOutcome =
  | { ok: true; action: "anchor"; hash: string }
  | { ok: true; action: "preview"; kind: "doc" | "task" | "blob" | "browser" | "widget" }
  | { ok: true; action: "chat"; chatId: number; threadId?: number }
  | { ok: true; action: "pane"; paneId: string; position: "fill" | "right" | "bottom" | "reuse"; tabId?: string }
  | { ok: true; action: "external"; url: string }
  | { ok: true; action: "portal"; ref: string }
  | { ok: true; action: "browser_hook"; url: string }
  | { ok: false; reason: "unsafe_protocol" | "invalid_target" | "open_failed"; message?: string }
  /** Option-open refused by Main's external-link guard (or it failed); `LinkDispatchProvider` tells the user. */
  | { ok: false; reason: "external_refused"; message: string };

/** Whether Option (Alt) sends `target` to the default browser: a full `http(s)` URL
 *  (portal URLs too) or a `tunnel:<id>` ref. Other axe refs open in the app. */
export function opensInDefaultBrowser(target: string): boolean {
  const t = target.trim();
  return /^https?:\/\//i.test(t) || parseRef(t)?.kind === "tunnel";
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
  },
): { ok: true; paneId: string; position: "fill" | "right" | "bottom"; tabId?: string } | { ok: false; message: string } {
  const ws = workspace.getState();
  const manifestRef = input.manifestRef ? { manifestRef: input.manifestRef } : {};
  if (input.splitPlacement) {
    const res = ws.splitPaneManual({
      targetPaneId: input.splitPlacement.anchorPaneId,
      position: input.splitPlacement.position,
      widgetId: input.widgetId,
      bindings: input.bindings,
      requireAnchor: true,
      ...manifestRef,
    });
    if (!res.ok) return { ok: false, message: res.error.message };
    return { ok: true, paneId: res.value.pane.paneId, position: input.splitPlacement.position, tabId: workspace.getState().activeTabId };
  }
  if (input.newTab) {
    const res = ws.openPaneInNewTab({
      widgetId: input.widgetId,
      bindings: input.bindings,
      ...manifestRef,
    });
    if (!res.ok) return { ok: false, message: res.error.message };
    return { ok: true, paneId: res.value.pane.paneId, position: "fill", tabId: res.value.tab.id };
  }
  const res = ws.openAutoSplitPane({
    widgetId: input.widgetId,
    bindings: input.bindings,
    originPaneId: input.originPaneId,
    ...manifestRef,
  });
  if (!res.ok) return { ok: false, message: res.error.message };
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
  revealCanvasFromFullChat(ctx.hud);
  return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
}

/** Switches Full-Area Chat (`form: "full"`) to Side Chat (`form: "side"`) while preserving chat/draft/scroll. */
function revealCanvasFromFullChat(hud: HudStore): void {
  const s = hud.getState();
  if (s.form === "full") {
    s.setForm("side");
  }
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

/** Bundled read-only overviews with no bindings: one per tab is enough. */
export type OverviewWidgetId = "axe.tasks" | "axe.cost" | "axe.runs" | "axe.attention" | "axe.services" | "axe.fleet" | "axe.goals" | "axe.pulse";

export type OpenOverviewOptions = {
  originPaneId?: string | null;
  splitPlacement?: SplitPlacementOverride;
  newTab?: boolean;
};

/**
 * Opens an overview pane (`axe.tasks`, `axe.cost`, `axe.runs`,
 * `axe.attention`, `axe.services`, `axe.fleet`, `axe.goals`, `axe.pulse`):
 * focuses the one already in the active tab, else splits beside the origin (or fills an empty tab);
 * a split placement or `newTab` always opens a new pane.
 */
export function openOverview(
  ctx: Pick<AppLinkContext, "workspace" | "hud">,
  widgetId: OverviewWidgetId,
  opts: OpenOverviewOptions = {},
): DispatchOutcome {
  if (!opts.splitPlacement && !opts.newTab) {
    const ws = ctx.workspace.getState();
    const existing = ws.root ? collectPaneIds(ws.root).find((id) => ws.panes[id]?.widgetId === widgetId) : undefined;
    if (existing) {
      if (ws.zoomedPaneId && ws.zoomedPaneId !== existing) ws.setZoom(null);
      ws.focusPane(existing);
      revealCanvasFromFullChat(ctx.hud);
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
  revealCanvasFromFullChat(ctx.hud);
  return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
}

export type OpenControlPlaneOptions = {
  /** Specific path on the Control Plane (e.g. `/runtimes`). Defaults to `/`. */
  path?: string;
  /** Optional portal ref (e.g. `page:runtimes`, `routine:9`) mapped via `portalPath`. */
  ref?: string;
  originPaneId?: string | null;
  splitPlacement?: SplitPlacementOverride;
  /** When true, opens Control Plane in a new canvas workspace tab instead of reusing an existing pane. */
  newTab?: boolean;
  /** Reuse & focus an existing Control Plane browser pane instead of duplicating it. Defaults to `true`. */
  reuseExisting?: boolean;
};

/**
 * Opens the active profile's Control Plane in an embedded `axe.browser` canvas pane.
 * Reuses and focuses an existing Control Plane pane on repeated activation instead
 * of duplicating panes, and switches Full-Area Chat to Side Chat.
 */
export async function openControlPlane(
  ctx: AppLinkContext,
  opts: OpenControlPlaneOptions = {},
): Promise<DispatchOutcome> {
  const origin = resolveControlPlaneOrigin(ctx);
  if (!origin) {
    await ctx.api.openPortal(opts.ref);
    return { ok: true, action: "portal", ref: opts.ref ?? "/" };
  }

  const rawPath = opts.path ?? (opts.ref ? portalPath(opts.ref) : undefined) ?? "/";
  const safePath = rawPath.startsWith("/") && !rawPath.startsWith("//") && !rawPath.startsWith("/\\") ? rawPath : "/";
  const targetUrl = `${origin}${safePath}`;
  const explicitTarget = Boolean(opts.path || opts.ref);

  if (!opts.splitPlacement && !opts.newTab && opts.reuseExisting !== false) {
    const existingPaneId = findExistingControlPlanePane(ctx.workspace, origin);
    if (existingPaneId) {
      const ws = ctx.workspace.getState();
      if (ws.zoomedPaneId && ws.zoomedPaneId !== existingPaneId) {
        ws.setZoom(null);
      }
      ws.focusPane(existingPaneId);
      revealCanvasFromFullChat(ctx.hud);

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
  revealCanvasFromFullChat(ctx.hud);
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

  if (opts.altKey && opensInDefaultBrowser(rawTarget)) {
    return openInDefaultBrowser(rawTarget, parsed, ctx.api);
  }

  // Explicit external-open or download retains its external/download meaning.
  if (opts.explicitExternal || opts.download) {
    if (parsed.kind === "external") {
      await ctx.api.openExternal(parsed.url);
      return { ok: true, action: "external", url: parsed.url };
    }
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
            : parsed.widgetId === "axe.blob"
              ? `blob:${String(parsed.bindings.sha256)}`
              : `chat:${String(parsed.bindings.chatId)}`;
      await ctx.api.openPortal(refStr);
      return { ok: true, action: "portal", ref: refStr };
    }
  }

  const openInPreview = Boolean(opts.preview && !opts.splitPlacement && !opts.newTab);

  if (parsed.kind === "bot") {
    if (opts.splitPlacement && !hasPane(ctx.workspace.getState().root, opts.splitPlacement.anchorPaneId)) {
      return { ok: false, reason: "open_failed", message: "Target split pane is no longer available" };
    }
    const paired = await ctx.api.hubAction({ type: "pairChat", bot: parsed.bot });
    if (!paired.ok) {
      return { ok: false, reason: "open_failed", message: paired.error };
    }
    if (openInPreview) {
      if (opts.onChat) opts.onChat(paired.value.id);
      else ctx.hud.getState().setChat(paired.value.id);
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
    revealCanvasFromFullChat(ctx.hud);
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
    revealCanvasFromFullChat(ctx.hud);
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
        if (opts.onChat) {
          opts.onChat(chatId, threadId);
        } else {
          const s = ctx.hud.getState();
          s.setChat(chatId);
          if (threadId !== undefined) s.openThread(threadId);
        }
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
          target: rawTarget.trim(),
        });
        return { ok: true, action: "preview", kind: "task" };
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
      originPaneId: opts.originPaneId,
      splitPlacement: opts.splitPlacement,
      newTab: opts.newTab,
    });
    if (!opened.ok) {
      return { ok: false, reason: "open_failed", message: opened.message };
    }
    revealCanvasFromFullChat(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  if (parsed.kind === "portal_ref") {
    const path = portalPath(parsed.ref);
    const origin = resolveControlPlaneOrigin(ctx);
    if (path && origin) {
      if (openInPreview) {
        const safePath = path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\") ? path : "/";
        const targetUrl = `${origin}${safePath}`;
        ctx.hud.getState().setPreview({
          kind: "browser",
          url: targetUrl,
          target: parsed.ref,
        });
        return { ok: true, action: "preview", kind: "browser" };
      }
      return openControlPlane(ctx, {
        ref: parsed.ref,
        path,
        originPaneId: opts.originPaneId,
        splitPlacement: opts.splitPlacement,
        newTab: opts.newTab,
      });
    }
    await ctx.api.openPortal(parsed.ref);
    return { ok: true, action: "portal", ref: parsed.ref };
  }

  // Ordinary http(s) URL: open in Preview Modal when `openInPreview`, otherwise bundled `axe.browser` preset via canvas splits (or new tab).
  if (parsed.url.startsWith("http:") || parsed.url.startsWith("https:")) {
    if (openInPreview) {
      ctx.hud.getState().setPreview({
        kind: "browser",
        url: parsed.url,
        target: parsed.url,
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
        revealCanvasFromFullChat(ctx.hud);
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
    revealCanvasFromFullChat(ctx.hud);
    return { ok: true, action: "pane", paneId: opened.paneId, position: opened.position, ...(opened.tabId ? { tabId: opened.tabId } : {}) };
  }

  // Non-HTTP safe schemes (e.g. `mailto:`) open via OS handler without mutating workspace layout.
  await ctx.api.openExternal(parsed.url);
  return { ok: true, action: "external", url: parsed.url };
}
