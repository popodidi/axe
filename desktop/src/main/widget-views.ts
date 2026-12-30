/**
 * Main-managed isolated `WebContentsView` manager & host-authorized `MessagePort`
 * Shared Data Hub bridge for Tier-2 agent-generated canvas widgets (Phase 3 —
 * `axe-desktop-canvas-v1.md` §4, §8 D3).
 *
 * Security & isolation boundaries:
 * - Each widget instance runs in an out-of-process `WebContentsView` on an
 *   ephemeral (non-persistent) session partition (`axe-widget-<paneId>`).
 * - Strict all-channel CSP (`WIDGET_SANDBOX_CSP`) enforced on every response,
 *   plus `webRequest.onBeforeRequest` blocking ALL outbound network protocols
 *   (`http:`, `https:`, `ws:`, `wss:`, `file:`, `ftp:`, `axe-blob:`).
 * - Navigation (`will-navigate`, `will-redirect`, `will-attach-webview`), popups
 *   (`setWindowOpenHandler`), and all browser permissions are unconditionally denied.
 * - Minimal preload (`widget-sandbox.cjs`) exposes ZERO `window.axe`, ZERO
 *   `ipcRenderer`, ZERO Node, and ZERO credentials — only transfers the
 *   host-owned `MessagePort`.
 * - Every `hub_subscribe` / `hub_touch` arriving on the `MessagePort` is
 *   validated against the host-computed intersection of `manifest.requestedCapabilities`
 *   and `TIER2_ALLOWED_VIEW_KINDS`. Write `HubAction`s are never exposed or accepted.
 * - A widget opens an item or address (`open_resource`) only right after a
 *   click or key press Main itself saw in that view, one per press; what the
 *   sandbox says about its events only picks where the item opens.
 * - Hidden/occluded panes pause hub delivery automatically and receive a fresh
 *   snapshot on resume. Subscriptions are deduplicated per `viewKey` via `AxeDataHub`
 *   and torn down immediately on close, remount, or renderer crash (`render-process-gone`).
 */
import { createHash } from "node:crypto";
import { MessageChannelMain, WebContentsView, session, type BrowserWindow, type NativeImage } from "electron";
import type { AxeDataHub } from "@axe-os/data-hub";
import {
  checkWidgetBundle,
  MAX_WIDGET_BUNDLE_BYTES,
  SANDBOX_BOOTSTRAP_JS,
  SANDBOX_HTML,
  validateManifest,
  WIDGET_SANDBOX_CSP,
  WidgetSession,
  type HostToSandboxMessage,
  type ReadinessState,
  type WidgetBlockedEvent,
  type WidgetManifest,
} from "@axe-os/client-core";
import { SANDBOX_TOKENS_CSS } from "@axe-os/tokens";
import {
  MAX_INSPECT_BLOCKED_EVENTS,
  type WidgetBounds,
  type WidgetDataPaused,
  type WidgetEvent,
  type WidgetMountOptions,
  type WidgetPaneDiagnostics,
  type WidgetPaneState,
} from "../shared/widget-sandbox";
import { CANVAS_NATIVE_VIEW_RADIUS, OVERLAY_NATIVE_VIEW_RADIUS } from "../shared/browser";
import type { FoundInView, Result } from "../shared/ipc";
import { isChildViewAppKey, isClosePaneShortcut, isFindKey, isNewTabShortcut, type BeforeInputLike } from "./close-pane-shortcut";
import { matchChatShortcut, matchTabNumberShortcut, type ChatShortcutCommand, type TabNumber } from "../shared/shortcuts";
import { WEB_PREFERENCES } from "./security";
import { ViewFind, type FindContents } from "./view-find";

export interface MessagePortLike {
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface WidgetWebContentsLike extends FindContents {
  loadURL(url: string): Promise<void>;
  postMessage(channel: string, message: unknown, transfer?: unknown[]): void;
  getOSProcessId?(): number;
  capturePage?(rect?: Electron.Rectangle): Promise<NativeImage>;
  isFocused?(): boolean;
  close?: () => void;
  destroy?: () => void;
  setWindowOpenHandler(handler: (details: { url: string; disposition?: string }) => { action: "deny" }): void;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
}

export interface WidgetViewLike {
  webContents: WidgetWebContentsLike;
  setBounds(bounds: WidgetBounds): void;
  setVisible?(visible: boolean): void;
  setBorderRadius?(radius: number): void;
}

export interface WidgetContentHostLike {
  addChildView(view: WidgetViewLike): void;
  removeChildView(view: WidgetViewLike): void;
}

export interface WidgetViewManagerDeps {
  hub: AxeDataHub;
  fetchDoc: (path: string, version?: string) => Promise<Result<{ content: string }>>;
  fetchBlobBytes: (sha256: string) => Promise<Result<Uint8Array>>;
  preloadPath: string;
  emit: (event: WidgetEvent) => void;
  /** How many matches find has in a widget. */
  onFound?: (found: FoundInView) => void;
  /** Dispatched when the user presses Cmd/Ctrl-W while a generated widget view is focused. */
  onCloseActivePane?: (paneId: string) => void;
  /** Dispatched when the user presses Cmd/Ctrl-T while a generated widget view is focused. */
  onNewTab?: () => void;
  onChatShortcut?: (command: ChatShortcutCommand) => void;
  /** An app chord (`isChildViewAppKey`: Cmd/Ctrl+K, Cmd/Ctrl+., pane focus/resize) pressed in a focused widget. */
  onAppKey?: (input: BeforeInputLike) => void;
  /** Dispatched when the user presses Cmd/Ctrl+1..9 while a generated widget view is focused. */
  onSelectTab?: (tab: TabNumber) => void;
  /** Called after destroying a focused child view so Main can restore host window focus. */
  onFocusedViewDestroyed?: () => void;
  createView?: (partition: string, preloadPath: string) => WidgetViewLike;
  configurePartition?: (partition: string, onNetworkBlocked: (url: string) => void) => void;
  createChannel?: () => { port1: MessagePortLike; port2: unknown };
  now?: () => number;
}

type ManagedWidgetView = {
  paneId: string;
  partition: string;
  manifest: WidgetManifest;
  session: WidgetSession;
  view: WidgetViewLike;
  find: ViewFind;
  port: MessagePortLike | null;
  bundleCode: string;
  bounds: WidgetBounds;
  visible: boolean;
  attached: boolean;
  /** A Preview Modal view: ignores modal occlusion and hides the canvas's views. */
  overlay: boolean;
  configRev: number;
  config: Record<string, unknown>;
  bindings: Record<string, unknown>;
  uiState?: Record<string, unknown>;
  theme: "dark" | "light";
  reducedMotion: boolean;
  focused: boolean;
  state: WidgetPaneState;
};

export type WidgetViewDiagnostics = {
  occluded: boolean;
  views: {
    paneId: string;
    widgetId: string;
    version: string;
    partition: string;
    status: WidgetPaneState["status"];
    readiness: ReadinessState;
    attached: boolean;
    visible: boolean;
    bounds: WidgetBounds;
    osProcessId: number | null;
    authorizedViews: string[];
    activeSubscriptions: number;
    pausedSubscriptions: number;
    blockedEvents: WidgetBlockedEvent[];
  }[];
};

const EMPTY_BOUNDS: WidgetBounds = { x: 0, y: 0, width: 0, height: 0 };
const MAX_BLOCKED_EVENTS = 32;
/** Keys that ask for nothing by themselves. */
const IDLE_KEYS = new Set(["Escape", "Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"]);
const DOC_REF_RE = /^doc:(.+)$/;

/** The static files `axe-widget://sandbox/` serves; anything else is a 404. */
export function sandboxAsset(url: string): { body: string; contentType: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.hostname !== "sandbox") return null;
  switch (u.pathname) {
    case "/":
    case "/index.html":
      return { body: SANDBOX_HTML, contentType: "text/html; charset=utf-8" };
    case "/tokens.css":
      return { body: SANDBOX_TOKENS_CSS, contentType: "text/css; charset=utf-8" };
    case "/bootstrap.js":
      return { body: SANDBOX_BOOTSTRAP_JS, contentType: "text/javascript; charset=utf-8" };
    default:
      return null;
  }
}

function defaultConfigurePartition(partition: string, onNetworkBlocked: (url: string) => void): void {
  const ses = session.fromPartition(partition);
  // Zero browser permissions (no mic, camera, geo, clipboard, notifications, etc.).
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  if (typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler(() => false);
  }
  // Serve only the static sandbox bootstrap over `axe-widget://sandbox/`.
  try {
    ses.protocol.handle("axe-widget", (req) => {
      const asset = sandboxAsset(req.url);
      if (asset) {
        return new Response(asset.body, {
          status: 200,
          headers: { "content-type": asset.contentType, "content-security-policy": WIDGET_SANDBOX_CSP, "x-dns-prefetch-control": "off" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
  } catch {
    // Protocol already registered on this session.
  }

  // `webRequest` does not see WebRTC, and no CSP covers it. With the policy set
  // on the view, it only goes through the proxy, and this one is not there.
  void ses.setProxy({ mode: "fixed_servers", proxyRules: "socks5://127.0.0.1:1", proxyBypassRules: "<-loopback>" });

  // Block ALL outbound network protocols at Main level (fail-closed exfiltration guard).
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url;
    if (
      url.startsWith("axe-widget://sandbox/") ||
      url.startsWith("blob:axe-widget://sandbox/") ||
      url.startsWith("data:image/")
    ) {
      callback({ cancel: false });
      return;
    }
    onNetworkBlocked(url);
    callback({ cancel: true });
  });

  // Enforce strict all-channel CSP header on every response.
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders ?? {}) };
    headers["Content-Security-Policy"] = [WIDGET_SANDBOX_CSP];
    callback({ responseHeaders: headers });
  });
}

function defaultCreateView(partition: string, preloadPath: string): WidgetViewLike {
  const view = new WebContentsView({
    webPreferences: {
      ...WEB_PREFERENCES,
      partition,
      preload: preloadPath,
    },
  });
  // WebRTC through the partition's proxy or not at all (defaultConfigurePartition).
  view.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  return view as unknown as WidgetViewLike;
}

function defaultCreateChannel(): { port1: MessagePortLike; port2: unknown } {
  const ch = new MessageChannelMain();
  return { port1: ch.port1 as unknown as MessagePortLike, port2: ch.port2 };
}

export class WidgetViewManager {
  private readonly deps: WidgetViewManagerDeps;
  private readonly views = new Map<string, ManagedWidgetView>();
  private readonly configuredPartitions = new Set<string>();
  private readonly networkBlockedHandlers = new Map<string, (url: string) => void>();
  private host: WidgetContentHostLike | null = null;
  private occluded = false;
  private windowHidden = false;
  private generation = 0;

  constructor(deps: WidgetViewManagerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  attachWindow(win: BrowserWindow | WidgetContentHostLike | null): void {
    const nextHost: WidgetContentHostLike | null =
      win && "contentView" in win
        ? ((win as BrowserWindow).contentView as unknown as WidgetContentHostLike)
        : (win as WidgetContentHostLike | null);
    if (this.host === nextHost) return;
    if (this.host) {
      for (const m of this.views.values()) {
        if (m.attached) {
          try {
            this.host.removeChildView(m.view);
          } catch {
            // Host already destroyed.
          }
          m.attached = false;
          m.state = { ...m.state, attached: false };
        }
      }
    }
    this.host = nextHost;
    this.syncAllVisibility();
  }

  /** The window was hidden or minimized, or shown again: its widgets' subscriptions pause with it. */
  setWindowHidden(hidden: boolean): void {
    if (this.windowHidden === hidden) return;
    this.windowHidden = hidden;
    for (const m of this.views.values()) {
      m.session.setPaused(!m.state.visible || hidden);
      this.syncSubCounts(m);
    }
  }

  setOccluded(occluded: boolean): void {
    if (this.occluded === occluded) return;
    this.occluded = occluded;
    this.syncAllVisibility();
  }

  /** Loads and validates a store `canvas.widget.v1` manifest from `doc:<path>`. */
  async loadStoreManifest(manifestRef: string): Promise<Result<WidgetManifest>> {
    const m = DOC_REF_RE.exec(manifestRef.trim());
    if (!m) {
      return { ok: false, status: 400, error: "manifest must be a doc:<path> reference" };
    }
    const docPath = m[1].trim();
    if (!docPath) {
      return { ok: false, status: 400, error: "manifest doc path is empty" };
    }
    const docRes = await this.deps.fetchDoc(docPath);
    if (!docRes.ok) {
      return { ok: false, status: docRes.status, error: docRes.error };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(docRes.value.content);
    } catch {
      return { ok: false, status: 400, error: `manifest ${docPath} is not valid JSON` };
    }
    const checked = validateManifest(parsed);
    if (!checked.ok) {
      return { ok: false, status: checked.error.status, error: checked.error.message };
    }
    if (checked.value.source !== "store") {
      return { ok: false, status: 403, error: "store manifest cannot declare bundled source" };
    }
    return { ok: true, value: checked.value };
  }

  /** Fetches and SHA-256 verifies an immutable `blob:<sha256>` JS bundle. */
  async loadImmutableBundle(blobRef: string): Promise<Result<string>> {
    return checkWidgetBundle(blobRef, this.deps.fetchBlobBytes, {
      maxBytes: MAX_WIDGET_BUNDLE_BYTES,
      sha256: (bytes) => createHash("sha256").update(bytes).digest("hex"),
      decode: (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    });
  }

  /** Mounts (or remounts) a verified Tier-2 generated widget in an isolated `WebContentsView`. */
  async mount(paneId: string, opts: WidgetMountOptions): Promise<Result<WidgetPaneState>> {
    const checked = validateManifest(opts.manifest);
    if (!checked.ok) {
      return { ok: false, status: checked.error.status, error: checked.error.message };
    }
    const manifest = checked.value;
    if (manifest.source !== "store" || manifest.entry.kind !== "blob") {
      return { ok: false, status: 403, error: "only store widgets with immutable blob entries can mount in Tier-2 sandbox" };
    }

    const generation = this.generation;
    const bundleRes = await this.loadImmutableBundle(manifest.entry.ref);
    if (generation !== this.generation) return { ok: false, status: 409, error: "widget host closed" };
    if (!bundleRes.ok) {
      return bundleRes;
    }

    // Tear down any prior view/port/subscriptions on this pane cleanly (remount).
    if (this.views.has(paneId)) {
      this.destroy(paneId);
    }

    // Ephemeral non-persistent partition per paneId.
    const partition = `axe-widget-${paneId}`;
    this.networkBlockedHandlers.set(partition, (url) => {
      const m = this.views.get(paneId);
      if (m) this.recordBlocked(m, "network", url);
    });
    if (!this.configuredPartitions.has(partition)) {
      const configure = this.deps.configurePartition ?? defaultConfigurePartition;
      configure(partition, (url) => this.networkBlockedHandlers.get(partition)?.(url));
      this.configuredPartitions.add(partition);
    }

    const create = this.deps.createView ?? defaultCreateView;
    const view = create(partition, this.deps.preloadPath);
    // Native views draw over the DOM, so round the view itself to sit inside the pane rim.
    view.setBorderRadius?.(opts.overlay ? OVERLAY_NATIVE_VIEW_RADIUS : CANVAS_NATIVE_VIEW_RADIUS);

    const managed: ManagedWidgetView = {
      paneId,
      partition,
      manifest,
      session: this.newSession(paneId, manifest, !opts.visible || this.windowHidden, () => managed),
      view,
      port: null,
      find: new ViewFind(view.webContents, (n) => this.deps.onFound?.({ paneId, ...n })),
      bundleCode: bundleRes.value,
      bounds: opts.bounds ?? EMPTY_BOUNDS,
      visible: opts.visible,
      attached: false,
      overlay: !!opts.overlay,
      configRev: opts.configRev,
      config: opts.config,
      bindings: opts.bindings,
      uiState: opts.uiState,
      theme: opts.theme,
      reducedMotion: opts.reducedMotion,
      focused: opts.focused,
      state: {
        paneId,
        widgetId: manifest.id,
        version: manifest.version,
        status: "loading",
        error: null,
        readiness: "loading",
        attached: false,
        visible: opts.visible,
        osProcessId: null,
        authorizedViews: [],
        activeSubscriptions: 0,
        pausedSubscriptions: 0,
        blockedEvents: [],
      },
    };

    managed.state.authorizedViews = [...managed.session.authorizedViews];
    this.views.set(paneId, managed);
    this.wireWebContents(managed);
    if (managed.overlay) this.syncAllVisibility();
    else this.syncViewVisibility(managed);

    try {
      await view.webContents.loadURL("axe-widget://sandbox/index.html");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.views.get(paneId) === managed) {
        managed.state = {
          ...managed.state,
          status: "error",
          readiness: "error",
          error: msg,
        };
        this.emitState(managed);
      }
      return { ok: false, status: 500, error: msg };
    }

    if (this.views.get(paneId) === managed) {
      managed.state = {
        ...managed.state,
        osProcessId: view.webContents.getOSProcessId?.() ?? null,
      };
      this.attachMessagePort(managed);
      this.emitState(managed);
    }

    return { ok: true, value: managed.state };
  }

  /** Delivers a live config/bindings update over MessagePort without remounting. */
  updateConfig(
    paneId: string,
    next: { configRev: number; config: Record<string, unknown>; bindings: Record<string, unknown> },
  ): boolean {
    const managed = this.views.get(paneId);
    if (!managed) return false;
    managed.configRev = next.configRev;
    managed.config = next.config;
    managed.bindings = next.bindings;
    if (managed.session.running) {
      this.postToSandbox(managed, {
        type: "config",
        configRev: next.configRev,
        config: next.config,
        bindings: next.bindings,
      });
    }
    return true;
  }

  /** Updates theme/motion/focus/visibility and pauses/resumes hub subscriptions. */
  updateEnv(
    paneId: string,
    patch: { theme?: "dark" | "light"; reducedMotion?: boolean; focused?: boolean; visible?: boolean },
  ): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    if (patch.theme !== undefined) managed.theme = patch.theme;
    if (patch.reducedMotion !== undefined) managed.reducedMotion = patch.reducedMotion;
    if (patch.focused !== undefined) managed.focused = patch.focused;
    if (patch.visible !== undefined) managed.visible = patch.visible;
    this.syncViewVisibility(managed);
    if (managed.session.running) {
      this.postToSandbox(managed, { type: "env", ...patch });
    }
  }

  setBounds(paneId: string, bounds: WidgetBounds, visible: boolean): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    managed.bounds = bounds;
    managed.visible = visible;
    if (managed.overlay) this.syncAllVisibility();
    else this.syncViewVisibility(managed);
  }

  /** `evicted`: Main tears the view down on its own (client reconnect), not
   * at the renderer's request; a pane still on the canvas mounts a fresh one. */
  destroy(paneId: string, evicted = false): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    this.views.delete(paneId);
    const wc = managed.view.webContents;
    const wasFocused = !wc.isDestroyed() && !!wc.isFocused?.();
    this.teardownPortAndSubs(managed);
    if (managed.attached && this.host) {
      try {
        this.host.removeChildView(managed.view);
      } catch {
        // Ignore if host already destroyed.
      }
    }
    managed.attached = false;
    try {
      wc.removeAllListeners();
      if (!wc.isDestroyed()) {
        wc.close?.();
        wc.destroy?.();
      }
    } catch {
      // Already destroyed.
    }
    if (wasFocused) {
      this.deps.onFocusedViewDestroyed?.();
    }
    if (managed.overlay) this.syncAllVisibility();
    this.deps.emit(evicted ? { type: "destroyed", paneId, evicted } : { type: "destroyed", paneId });
  }

  /** Find in a widget; undefined without one. */
  find(paneId: string): ViewFind | undefined {
    return this.views.get(paneId)?.find;
  }

  /** Whether `contents` are a live widget's web contents. */
  isPaneContents(contents: unknown): boolean {
    return [...this.views.values()].some((m) => m.view.webContents === contents && !m.view.webContents.isDestroyed());
  }

  /** Returns the pane ID of the currently focused visible widget child view, if any. */
  getFocusedPaneId(): string | null {
    for (const m of this.views.values()) {
      if (m.attached && m.state.visible && !m.view.webContents.isDestroyed() && m.view.webContents.isFocused?.()) {
        return m.paneId;
      }
    }
    return null;
  }

  /** `evicted`: see `destroy`; quitting or a closed window is not one. */
  destroyAll(evicted = false): void {
    this.generation++;
    for (const paneId of [...this.views.keys()]) {
      this.destroy(paneId, evicted);
    }
  }

  reconcilePanes(activePaneIds: ReadonlySet<string>): void {
    for (const [paneId, managed] of [...this.views.entries()]) {
      if (managed.overlay) continue;
      if (!activePaneIds.has(paneId)) {
        this.destroy(paneId);
      }
    }
  }

  /** Defense-in-depth: hide & detach any view that does not belong to the active tab. */
  hideInactivePanes(activeTabPaneIds: ReadonlySet<string>): void {
    for (const [paneId, managed] of this.views.entries()) {
      if (managed.overlay) continue;
      if (!activeTabPaneIds.has(paneId) && (managed.visible || managed.attached)) {
        managed.visible = false;
        this.syncViewVisibility(managed);
      }
    }
  }

  /** Returns visible & attached child views for composite RC screenshot capture. */
  getVisibleViews(): { paneId: string; bounds: WidgetBounds; capturePage: () => Promise<NativeImage> }[] {
    const out: { paneId: string; bounds: WidgetBounds; capturePage: () => Promise<NativeImage> }[] = [];
    for (const m of this.views.values()) {
      if (!m.attached || !m.state.visible) continue;
      if (m.bounds.width <= 0 || m.bounds.height <= 0) continue;
      if (m.view.webContents.isDestroyed() || typeof m.view.webContents.capturePage !== "function") continue;
      out.push({
        paneId: m.paneId,
        bounds: m.bounds,
        capturePage: () => m.view.webContents.capturePage!(),
      });
    }
    return out;
  }

  /** Sandbox diagnostics for one pane, or null when Main has no view for it. */
  paneDiagnostics(paneId: string): WidgetPaneDiagnostics | null {
    const m = this.views.get(paneId);
    if (!m) return null;
    return {
      status: m.state.status,
      error: m.state.error,
      entryRef: m.manifest.entry.kind === "blob" ? m.manifest.entry.ref : "",
      blockedEvents: m.state.blockedEvents.slice(-MAX_INSPECT_BLOCKED_EVENTS),
      activeSubscriptions: m.session.subscriptions.active,
      dataPaused: this.dataPaused(m),
    };
  }

  /** Why `m`'s hub subscriptions are paused, by the same test that pauses them. */
  private dataPaused(m: ManagedWidgetView): WidgetDataPaused | null {
    if (m.state.status === "error" || m.state.status === "crashed") return null;
    if (this.windowHidden) return "window_hidden";
    if (m.state.visible) return null;
    return m.visible ? "covered" : "pane_hidden";
  }

  inspect(): WidgetViewDiagnostics {
    return {
      occluded: this.occluded,
      views: [...this.views.values()].map((m) => ({
        paneId: m.paneId,
        widgetId: m.manifest.id,
        version: m.manifest.version,
        partition: m.partition,
        status: m.state.status,
        readiness: m.state.readiness,
        attached: m.attached,
        visible: m.state.visible,
        bounds: m.bounds,
        osProcessId: m.state.osProcessId,
        authorizedViews: [...m.session.authorizedViews],
        activeSubscriptions: m.session.subscriptions.active,
        pausedSubscriptions: m.session.subscriptions.paused,
        blockedEvents: [...m.state.blockedEvents],
      })),
    };
  }

  private wireWebContents(managed: ManagedWidgetView): void {
    const wc = managed.view.webContents;
    const paneId = managed.paneId;

    wc.on("will-navigate", (e: unknown, url: unknown) => {
      (e as { preventDefault(): void }).preventDefault();
      this.recordBlocked(managed, "navigation", typeof url === "string" ? url : "navigate");
    });
    wc.on("will-redirect", (e: unknown, url: unknown) => {
      (e as { preventDefault(): void }).preventDefault();
      this.recordBlocked(managed, "navigation", typeof url === "string" ? url : "redirect");
    });
    wc.on("will-attach-webview", (e: unknown) => {
      (e as { preventDefault(): void }).preventDefault();
      this.recordBlocked(managed, "navigation", "webview");
    });
    wc.setWindowOpenHandler(({ url }) => {
      this.recordBlocked(managed, "popup", url);
      return { action: "deny" };
    });
    wc.on("render-process-gone", (_e: unknown, details: unknown) => {
      if (this.views.get(paneId) !== managed) return;
      const reason =
        details && typeof details === "object" && "reason" in details ? String((details as { reason: unknown }).reason) : "crashed";
      this.teardownPortAndSubs(managed);
      managed.state = {
        ...managed.state,
        status: "crashed",
        readiness: "error",
        error: `Widget process exited (${reason})`,
        activeSubscriptions: 0,
        pausedSubscriptions: 0,
      };
      this.emitState(managed);
    });
    wc.on("focus", () => {
      this.deps.emit({ type: "focus", paneId });
    });

    wc.on("input-event", (_e: unknown, input: unknown) => {
      const { type, button = "left" } = input as { type?: string; button?: string };
      if (button !== "left" || (type !== "mouseDown" && type !== "mouseUp")) return;
      managed.session.notePress(type === "mouseDown");
    });

    wc.on("before-input-event", (e: unknown, input: unknown) => {
      if (!input || typeof input !== "object") return;
      const inp = input as BeforeInputLike;
      // A widget in a window of its own has no header to find in: the keys stay its own.
      if (this.deps.onFound && isFindKey(inp, managed.find.open)) {
        (e as { preventDefault(): void }).preventDefault();
        this.deps.onAppKey?.(inp);
        return;
      }
      const escape = inp.type === "keyDown" && inp.key === "Escape" && !inp.meta && !inp.control && !inp.alt && !inp.shift;
      if (managed.overlay && (escape || isClosePaneShortcut(inp))) {
        (e as { preventDefault(): void }).preventDefault();
        if (!inp.isAutoRepeat) this.deps.emit({ type: "escape", paneId });
        return;
      }
      if (isClosePaneShortcut(inp)) {
        (e as { preventDefault(): void }).preventDefault();
        if (!inp.isAutoRepeat) {
          this.deps.onCloseActivePane?.(paneId);
        }
        return;
      }
      if (isNewTabShortcut(inp)) {
        (e as { preventDefault(): void }).preventDefault();
        if (!inp.isAutoRepeat) {
          this.deps.onNewTab?.();
        }
        return;
      }
      if (inp.type === "keyDown") {
        const tab = matchTabNumberShortcut(inp);
        if (tab) {
          (e as { preventDefault(): void }).preventDefault();
          if (!inp.isAutoRepeat) {
            this.deps.onSelectTab?.(tab);
          }
          return;
        }
        const chatCmd = matchChatShortcut(inp);
        if (chatCmd) {
          (e as { preventDefault(): void }).preventDefault();
          if (!inp.isAutoRepeat) {
            this.deps.onChatShortcut?.(chatCmd);
          }
          return;
        }
        if (isChildViewAppKey(inp)) {
          (e as { preventDefault(): void }).preventDefault();
          this.deps.onAppKey?.(inp);
          return;
        }
      }
      // The app claimed none of it: the key goes to the widget.
      if (!inp.isAutoRepeat && !IDLE_KEYS.has(inp.key)) managed.session.notePress(inp.type === "keyDown");
    });
  }

  private attachMessagePort(managed: ManagedWidgetView): void {
    const makeChannel = this.deps.createChannel ?? defaultCreateChannel;
    const { port1, port2 } = makeChannel();
    managed.port = port1;
    port1.on("message", (event) => {
      managed.session.receive(event.data);
    });
    port1.start();
    managed.view.webContents.postMessage("axe:widget-port", null, [port2]);
  }

  private newSession(paneId: string, manifest: WidgetManifest, paused: boolean, self: () => ManagedWidgetView): WidgetSession {
    return new WidgetSession({
      manifest,
      hub: this.deps.hub,
      now: () => this.now(),
      paused,
      post: (msg) => this.postToSandbox(self(), msg),
      init: () => {
        const m = self();
        return {
          paneId,
          windowId: "main",
          theme: m.theme,
          reducedMotion: m.reducedMotion,
          focused: m.focused,
          visible: m.state.visible,
          configRev: m.configRev,
          config: m.config,
          bindings: m.bindings,
          ...(m.uiState ? { uiState: m.uiState } : {}),
          bundleCode: m.bundleCode,
        };
      },
      onHealth: (health) => {
        const m = self();
        m.state = { ...m.state, ...health };
        this.emitState(m);
      },
      onTitle: (title, badge) => {
        const m = self();
        m.state = { ...m.state, title, badge };
        this.emitState(m);
      },
      onOpen: (ref, modifiers) => this.deps.emit({ type: "open_resource", paneId, ref, ...(Object.keys(modifiers).length ? { modifiers } : {}) }),
      onState: (uiState) => {
        self().uiState = uiState;
        this.deps.emit({ type: "ui_state", paneId, uiState });
      },
      onBlocked: (kind, detail) => this.recordBlocked(self(), kind, detail),
      onSubscriptions: () => this.syncSubCounts(self()),
    });
  }

  private postToSandbox(managed: ManagedWidgetView, msg: HostToSandboxMessage): void {
    try {
      managed.port?.postMessage(msg);
    } catch {
      // Port already closed.
    }
  }

  private teardownPortAndSubs(managed: ManagedWidgetView): void {
    managed.session.close();
    if (managed.port) {
      try {
        managed.port.removeAllListeners?.();
        managed.port.close();
      } catch {
        // Already closed.
      }
      managed.port = null;
    }
  }

  private hasVisibleOverlay(): boolean {
    if (this.host === null) return false;
    for (const m of this.views.values()) {
      if (m.overlay && m.visible && m.bounds.width > 0 && m.bounds.height > 0) return true;
    }
    return false;
  }

  private syncAllVisibility(): void {
    // Canvas views first, so they detach before an overlay attaches on top.
    for (const m of this.views.values()) {
      if (!m.overlay) this.syncViewVisibility(m);
    }
    for (const m of this.views.values()) {
      if (m.overlay) this.syncViewVisibility(m);
    }
  }

  private syncViewVisibility(managed: ManagedWidgetView): void {
    const shouldShow =
      (managed.overlay || (!this.occluded && !this.hasVisibleOverlay())) &&
      managed.visible &&
      managed.bounds.width > 0 &&
      managed.bounds.height > 0 &&
      this.host !== null &&
      managed.state.status !== "crashed";

    if (shouldShow && this.host) {
      if (!managed.attached) {
        this.host.addChildView(managed.view);
        managed.attached = true;
      }
      managed.view.setBounds(managed.bounds);
      managed.view.setVisible?.(true);
    } else {
      const wc = managed.view.webContents;
      const wasFocused = managed.attached && !wc.isDestroyed() && !!wc.isFocused?.();
      managed.view.setVisible?.(false);
      managed.view.setBounds(EMPTY_BOUNDS);
      if (managed.attached && this.host) {
        try {
          this.host.removeChildView(managed.view);
        } catch {
          // Ignore if host already destroyed.
        }
        managed.attached = false;
      }
      if (wasFocused) {
        this.deps.onFocusedViewDestroyed?.();
      }
    }

    const nextVisible = shouldShow;
    const visChanged = managed.state.visible !== nextVisible;
    // Pause or resume all hub subscriptions for this pane on visibility transition.
    if (visChanged) managed.session.setPaused(!nextVisible || this.windowHidden);
    if (visChanged || managed.state.attached !== managed.attached) {
      managed.state = {
        ...managed.state,
        visible: nextVisible,
        attached: managed.attached,
        pausedSubscriptions: managed.session.subscriptions.paused,
      };
      this.emitState(managed);
    }
  }

  private syncSubCounts(managed: ManagedWidgetView): void {
    managed.state = {
      ...managed.state,
      activeSubscriptions: managed.session.subscriptions.active,
      pausedSubscriptions: managed.session.subscriptions.paused,
    };
    this.emitState(managed);
  }

  private recordBlocked(managed: ManagedWidgetView, kind: WidgetBlockedEvent["kind"], detail: string): void {
    const entry: WidgetBlockedEvent = { kind, detail: detail.slice(0, 240), at: this.now() };
    const next = [...managed.state.blockedEvents, entry].slice(-MAX_BLOCKED_EVENTS);
    managed.state = { ...managed.state, blockedEvents: next };
    this.emitState(managed);
  }

  private emitState(managed: ManagedWidgetView): void {
    this.deps.emit({ type: "state", state: managed.state });
  }
}
