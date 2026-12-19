/**
 * Main-managed isolated `WebContentsView` manager for the bundled `axe.browser`
 * canvas preset (Phase 2 — `axe-desktop-canvas-v1.md` §4, §8 D2/D5).
 *
 * Security & isolation boundaries:
 * - Each profile uses its own persistent Electron session partition
 *   (`persist:axe-browser-<profileId>`), strictly isolated from `defaultSession`
 *   and from other profiles.
 * - Every `WebContentsView` uses `WEB_PREFERENCES` with NO preload script:
 *   external web content never sees `window.axe`, hub IPC, Node, or bearer tokens.
 * - `defaultSession`'s strict renderer CSP is never weakened.
 * - Host-controlled scheme allowlist (`http:`/`https:` only, no embedded creds)
 *   enforced on initial load, `will-navigate`, `will-redirect`, and
 *   `setWindowOpenHandler` (which always denies unmanaged popups and routes safe
 *   targets back to the host canvas router).
 * - Private tunnel auth handoff (`/tunnel/auth` -> `/__axe_tunnel_auth`) runs
 *   through Main's `requestTunnelAuthHandoff` so the owner's bearer token never
 *   enters the browser partition.
 * - Layer-3/4 modal & floating-overlay occlusion hides all native views while
 *   preserving page state and restores exact bounds on dismiss.
 */
import { WebContentsView, session, type BrowserWindow, type NativeImage } from "electron";
import {
  browserPartitionForProfile,
  clampBrowserZoom,
  deriveTunnelUrl,
  matchBrowserZoomShortcut,
  parseTunnelAuthRedirect,
  stepBrowserZoom,
  validateBrowserUrl,
  validateTunnelHandoffLocation,
  type BrowserBounds,
  type BrowserEvent,
  type BrowserMountOptions,
  type BrowserNavAction,
  type BrowserNavigateTarget,
  type BrowserPaneState,
  type BrowserZoomAction,
} from "../shared/browser";
import type { Result } from "../shared/ipc";
import { isClosePaneShortcut, type BeforeInputLike } from "./close-pane-shortcut";
import { WEB_PREFERENCES } from "./security";

export interface BrowserWebContentsLike {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  setZoomFactor(factor: number): void;
  getZoomFactor(): number;
  setZoomMode?(mode: "default" | "isolated" | "manual" | "disabled"): void;
  reload(): void;
  stop(): void;
  isDestroyed(): boolean;
  isFocused?(): boolean;
  capturePage?(rect?: Electron.Rectangle): Promise<NativeImage>;
  close?: () => void;
  destroy?: () => void;
  navigationHistory?: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
  };
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  setWindowOpenHandler(handler: (details: { url: string; disposition?: string }) => { action: "deny" }): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeAllListeners(event?: string): unknown;
}

export interface BrowserViewLike {
  webContents: BrowserWebContentsLike;
  setBounds(bounds: BrowserBounds): void;
  setVisible?(visible: boolean): void;
}

export interface ContentViewHostLike {
  addChildView(view: BrowserViewLike): void;
  removeChildView(view: BrowserViewLike): void;
}

export interface BrowserViewManagerDeps {
  getActiveProfileId: () => string | null;
  getServerUrl: () => string;
  requestTunnelAuthHandoff: (tunnelId: string, next?: string) => Promise<Result<{ location: string }>>;
  emit: (event: BrowserEvent) => void;
  /** Dispatched when the user presses Cmd/Ctrl-W while a browser child view is focused. */
  onCloseActivePane?: (paneId: string) => void;
  /** Called after destroying a focused child view so Main can restore host window focus. */
  onFocusedViewDestroyed?: () => void;
  /** Injectable factory for unit tests; defaults to real Electron `WebContentsView`. */
  createView?: (partition: string) => BrowserViewLike;
  /** Injectable session hardening hook; defaults to Electron `session.fromPartition`. */
  configurePartition?: (partition: string) => void;
  now?: () => number;
}

type ManagedView = {
  paneId: string;
  profileId: string;
  partition: string;
  view: BrowserViewLike;
  bounds: BrowserBounds;
  visible: boolean;
  attached: boolean;
  state: BrowserPaneState;
  handoffInFlight: boolean;
};

export type BrowserViewDiagnostics = {
  occluded: boolean;
  activeProfileId: string | null;
  views: {
    paneId: string;
    profileId: string;
    partition: string;
    url: string;
    attached: boolean;
    visible: boolean;
    bounds: BrowserBounds;
    zoomFactor: number;
    loading: boolean;
    error: string | null;
  }[];
};

const EMPTY_BOUNDS: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };

function canBack(wc: BrowserWebContentsLike): boolean {
  if (wc.navigationHistory) return wc.navigationHistory.canGoBack();
  return wc.canGoBack?.() ?? false;
}

function canForward(wc: BrowserWebContentsLike): boolean {
  if (wc.navigationHistory) return wc.navigationHistory.canGoForward();
  return wc.canGoForward?.() ?? false;
}

function goBack(wc: BrowserWebContentsLike): void {
  if (wc.navigationHistory) wc.navigationHistory.goBack();
  else wc.goBack?.();
}

function goForward(wc: BrowserWebContentsLike): void {
  if (wc.navigationHistory) wc.navigationHistory.goForward();
  else wc.goForward?.();
}

function defaultConfigurePartition(partition: string): void {
  const ses = session.fromPartition(partition);
  // Untrusted external web pages get zero privileged permissions (no mic/camera/geo/notifications/clipboard).
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  if (typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler(() => false);
  }
}

function defaultCreateView(partition: string): BrowserViewLike {
  // Explicitly NO preload script: external web has zero hub/privileged IPC.
  return new WebContentsView({
    webPreferences: {
      ...WEB_PREFERENCES,
      partition,
    },
  }) as unknown as BrowserViewLike;
}

export class BrowserViewManager {
  private readonly deps: BrowserViewManagerDeps;
  private readonly views = new Map<string, ManagedView>();
  private readonly configuredPartitions = new Set<string>();
  private host: ContentViewHostLike | null = null;
  private occluded = false;
  private activeProfileId: string | null = null;

  constructor(deps: BrowserViewManagerDeps) {
    this.deps = deps;
    this.activeProfileId = deps.getActiveProfileId();
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Attaches (or detaches) the parent BrowserWindow's `contentView`. */
  attachWindow(win: BrowserWindow | ContentViewHostLike | null): void {
    const nextHost: ContentViewHostLike | null =
      win && "contentView" in win ? ((win as BrowserWindow).contentView as unknown as ContentViewHostLike) : (win as ContentViewHostLike | null);
    if (this.host === nextHost) return;
    // Detach views from previous host first.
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

  /**
   * Switches the active profile. Destroys all views belonging to any prior
   * profile so sessions and DOM state never bleed across profiles.
   */
  setActiveProfile(profileId: string | null): void {
    const normalized = profileId ?? null;
    if (this.activeProfileId === normalized) return;
    this.activeProfileId = normalized;
    for (const [paneId, m] of [...this.views.entries()]) {
      if (m.profileId !== (normalized ?? "default")) {
        this.destroy(paneId);
      }
    }
  }

  /**
   * Global modal / floating-overlay occlusion guard.
   * Native `WebContentsView`s paint above HTML DOM in Electron, so when any
   * Layer-3/4 modal, consent dialog, or floating companion covers the canvas,
   * all native views are temporarily detached while preserving their page state.
   */
  setOccluded(occluded: boolean): void {
    if (this.occluded === occluded) return;
    this.occluded = occluded;
    this.syncAllVisibility();
  }

  async mount(paneId: string, opts: BrowserMountOptions): Promise<Result<BrowserPaneState>> {
    const profileId = this.deps.getActiveProfileId() ?? this.activeProfileId ?? "default";
    this.activeProfileId = profileId;
    const partition = browserPartitionForProfile(profileId);

    let managed = this.views.get(paneId);
    // If an existing view belongs to a different profile partition, replace it cleanly.
    if (managed && managed.partition !== partition) {
      this.destroy(paneId);
      managed = undefined;
    }

    if (!managed) {
      if (!this.configuredPartitions.has(partition)) {
        const configure = this.deps.configurePartition ?? defaultConfigurePartition;
        configure(partition);
        this.configuredPartitions.add(partition);
      }
      const create = this.deps.createView ?? defaultCreateView;
      const view = create(partition);
      const zoomFactor = clampBrowserZoom(opts.zoomFactor ?? 1);
      const bounds = opts.bounds ?? EMPTY_BOUNDS;
      const visible = opts.visible ?? true;

      managed = {
        paneId,
        profileId,
        partition,
        view,
        bounds,
        visible,
        attached: false,
        handoffInFlight: false,
        state: {
          paneId,
          url: opts.url ?? "",
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          zoomFactor,
          partition,
          visible,
          attached: false,
          error: null,
          blocked: null,
        },
      };
      this.views.set(paneId, managed);
      this.wireWebContents(managed);
      view.webContents.setZoomMode?.("isolated");
      view.webContents.setZoomFactor(zoomFactor);
      this.syncViewVisibility(managed);
    } else {
      if (opts.zoomFactor !== undefined) {
        const z = clampBrowserZoom(opts.zoomFactor);
        managed.view.webContents.setZoomFactor(z);
        managed.state = { ...managed.state, zoomFactor: z };
      }
      if (opts.bounds !== undefined) managed.bounds = opts.bounds;
      if (opts.visible !== undefined) managed.visible = opts.visible;
      this.syncViewVisibility(managed);
    }

    if (opts.tunnelId || opts.url) {
      return this.navigate(paneId, { url: opts.url, tunnelId: opts.tunnelId });
    }
    this.emitState(managed);
    return { ok: true, value: managed.state };
  }

  async navigate(paneId: string, target: BrowserNavigateTarget): Promise<Result<BrowserPaneState>> {
    const managed = this.views.get(paneId);
    if (!managed) return { ok: false, status: 404, error: `no browser view for ${paneId}` };

    let loadTarget: string;
    if (target.tunnelId) {
      const handoff = await this.resolveTunnelUrl(target.tunnelId, "/");
      if (!handoff.ok) {
        managed.state = {
          ...managed.state,
          loading: false,
          error: { code: handoff.status, description: handoff.error, url: deriveTunnelUrl(target.tunnelId, this.deps.getServerUrl()) ?? `tunnel:${target.tunnelId}` },
        };
        this.emitState(managed);
        return { ok: true, value: managed.state };
      }
      loadTarget = handoff.value;
    } else if (target.url) {
      const checked = validateBrowserUrl(target.url);
      if (!checked.ok) {
        managed.state = {
          ...managed.state,
          blocked: { kind: "scheme", url: target.url, reason: checked.reason, at: this.now() },
        };
        this.emitState(managed);
        return { ok: false, status: 403, error: checked.reason };
      }
      // If navigating directly to the portal's `/tunnel/auth` URL, perform the handoff in Main.
      const authRedirect = parseTunnelAuthRedirect(checked.url, this.deps.getServerUrl());
      if (authRedirect) {
        const handoff = await this.resolveTunnelUrl(authRedirect.tunnelId, authRedirect.next);
        if (!handoff.ok) {
          managed.state = {
            ...managed.state,
            loading: false,
            error: { code: handoff.status, description: handoff.error, url: checked.url },
          };
          this.emitState(managed);
          return { ok: true, value: managed.state };
        }
        loadTarget = handoff.value;
      } else {
        loadTarget = checked.url;
      }
    } else {
      return { ok: false, status: 400, error: "url or tunnelId required" };
    }

    managed.state = {
      ...managed.state,
      url: loadTarget,
      loading: true,
      error: null,
      blocked: null,
    };
    this.emitState(managed);

    try {
      await managed.view.webContents.loadURL(loadTarget);
    } catch (err) {
      // `did-fail-load` handles real load errors; ERR_ABORTED (-3) happens on redirects/new loads.
      const msg = err instanceof Error ? err.message : String(err);
      if (!/ERR_ABORTED|-3/.test(msg) && !managed.state.error) {
        managed.state = {
          ...managed.state,
          loading: false,
          error: { code: -2, description: msg, url: loadTarget },
        };
        this.emitState(managed);
      }
    }
    return { ok: true, value: managed.state };
  }

  async action(paneId: string, action: BrowserNavAction): Promise<Result<BrowserPaneState>> {
    const managed = this.views.get(paneId);
    if (!managed) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    const wc = managed.view.webContents;
    switch (action) {
      case "back":
        if (canBack(wc)) goBack(wc);
        break;
      case "forward":
        if (canForward(wc)) goForward(wc);
        break;
      case "reload":
        managed.state = { ...managed.state, error: null, blocked: null };
        wc.reload();
        break;
      case "stop":
        wc.stop();
        managed.state = { ...managed.state, loading: false };
        break;
    }
    this.emitState(managed);
    return { ok: true, value: managed.state };
  }

  setBounds(paneId: string, bounds: BrowserBounds, visible: boolean): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    managed.bounds = bounds;
    managed.visible = visible;
    this.syncViewVisibility(managed);
  }

  setZoom(paneId: string, zoomFactor: number): Result<BrowserPaneState> {
    const managed = this.views.get(paneId);
    if (!managed) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    const clamped = clampBrowserZoom(zoomFactor);
    managed.view.webContents.setZoomFactor(clamped);
    managed.state = { ...managed.state, zoomFactor: clamped };
    this.emitState(managed);
    return { ok: true, value: managed.state };
  }

  stepZoom(paneId: string, action: BrowserZoomAction): Result<BrowserPaneState> {
    const managed = this.views.get(paneId);
    if (!managed) return { ok: false, status: 404, error: `no browser view for ${paneId}` };
    return this.setZoom(paneId, stepBrowserZoom(managed.state.zoomFactor, action));
  }

  destroy(paneId: string): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    this.views.delete(paneId);
    const wc = managed.view.webContents;
    const wasFocused = !wc.isDestroyed() && !!wc.isFocused?.();
    if (managed.attached && this.host) {
      try {
        this.host.removeChildView(managed.view);
      } catch {
        // Ignore if window already closed.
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
      // Already closed/destroyed.
    }
    if (wasFocused) {
      this.deps.onFocusedViewDestroyed?.();
    }
    this.deps.emit({ type: "destroyed", paneId });
  }

  /** Returns the pane ID of the currently focused visible browser child view, if any. */
  getFocusedPaneId(): string | null {
    for (const m of this.views.values()) {
      if (m.attached && m.state.visible && !m.view.webContents.isDestroyed() && m.view.webContents.isFocused?.()) {
        return m.paneId;
      }
    }
    return null;
  }

  destroyAll(): void {
    for (const paneId of [...this.views.keys()]) {
      this.destroy(paneId);
    }
  }

  /** Reconciles open views against the current workspace's pane IDs. */
  reconcilePanes(activePaneIds: ReadonlySet<string>): void {
    for (const paneId of [...this.views.keys()]) {
      if (!activePaneIds.has(paneId)) {
        this.destroy(paneId);
      }
    }
  }

  /** Returns visible & attached browser views for composite RC screenshot capture. */
  getVisibleViews(): { paneId: string; bounds: BrowserBounds; capturePage: () => Promise<NativeImage> }[] {
    const out: { paneId: string; bounds: BrowserBounds; capturePage: () => Promise<NativeImage> }[] = [];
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

  inspect(): BrowserViewDiagnostics {
    return {
      occluded: this.occluded,
      activeProfileId: this.activeProfileId,
      views: [...this.views.values()].map((m) => ({
        paneId: m.paneId,
        profileId: m.profileId,
        partition: m.partition,
        url: m.state.url,
        attached: m.attached,
        visible: m.state.visible,
        bounds: m.bounds,
        zoomFactor: m.state.zoomFactor,
        loading: m.state.loading,
        error: m.state.error?.description ?? null,
      })),
    };
  }

  private async resolveTunnelUrl(tunnelId: string, next: string): Promise<Result<string>> {
    const serverUrl = this.deps.getServerUrl();
    const handoff = await this.deps.requestTunnelAuthHandoff(tunnelId, next);
    if (handoff.ok) {
      const checked = validateTunnelHandoffLocation(handoff.value.location, tunnelId);
      if (checked.ok) return { ok: true, value: checked.url };
      return { ok: false, status: 403, error: checked.reason };
    }
    // If tunnel is explicitly closed/expired (404) or unauthorized, surface the error directly.
    if (handoff.status === 404 || handoff.status === 401 || handoff.status === 403) {
      return handoff;
    }
    // Fallback to derived tunnel URL if server didn't answer `/tunnel/auth`.
    const derived = deriveTunnelUrl(tunnelId, serverUrl);
    if (derived) return { ok: true, value: derived };
    return handoff;
  }

  private wireWebContents(managed: ManagedView): void {
    const wc = managed.view.webContents;
    const paneId = managed.paneId;

    const handleNavPolicy = (e: { preventDefault(): void }, rawUrl: string) => {
      const checked = validateBrowserUrl(rawUrl);
      if (!checked.ok) {
        e.preventDefault();
        managed.state = {
          ...managed.state,
          blocked: { kind: "scheme", url: rawUrl, reason: checked.reason, at: this.now() },
        };
        this.emitState(managed);
        return;
      }

      // Intercept private tunnel auth redirects so Main performs `/tunnel/auth`
      // with the profile's bearer token and loads the one-time `/__axe_tunnel_auth` URL.
      const authRedirect = parseTunnelAuthRedirect(checked.url, this.deps.getServerUrl());
      if (authRedirect && !managed.handoffInFlight) {
        e.preventDefault();
        managed.handoffInFlight = true;
        void this.resolveTunnelUrl(authRedirect.tunnelId, authRedirect.next)
          .then(async (res) => {
            if (!this.views.has(paneId) || wc.isDestroyed()) return;
            if (!res.ok) {
              managed.state = {
                ...managed.state,
                loading: false,
                error: { code: res.status, description: res.error, url: checked.url },
              };
              this.emitState(managed);
              return;
            }
            await wc.loadURL(res.value).catch(() => {});
          })
          .finally(() => {
            managed.handoffInFlight = false;
          });
      }
    };

    wc.on("will-navigate", (e: unknown, url: unknown) => {
      if (typeof url === "string") handleNavPolicy(e as { preventDefault(): void }, url);
    });
    wc.on("will-redirect", (e: unknown, url: unknown) => {
      if (typeof url === "string") handleNavPolicy(e as { preventDefault(): void }, url);
    });
    wc.on("will-attach-webview", (e: unknown) => {
      (e as { preventDefault(): void }).preventDefault();
    });

    wc.setWindowOpenHandler(({ url }) => {
      const checked = validateBrowserUrl(url);
      if (!checked.ok) {
        managed.state = {
          ...managed.state,
          blocked: { kind: "popup", url, reason: checked.reason, at: this.now() },
        };
        this.emitState(managed);
        return { action: "deny" };
      }
      // Forward safe target to host canvas router (never spawn unmanaged native popup).
      this.deps.emit({ type: "new_window", paneId, url: checked.url });
      return { action: "deny" };
    });

    wc.on("did-start-loading", () => {
      managed.state = {
        ...managed.state,
        loading: true,
        canGoBack: canBack(wc),
        canGoForward: canForward(wc),
      };
      this.emitState(managed);
    });

    wc.on("did-stop-loading", () => {
      managed.state = {
        ...managed.state,
        loading: false,
        url: wc.getURL() || managed.state.url,
        title: wc.getTitle() || managed.state.title,
        canGoBack: canBack(wc),
        canGoForward: canForward(wc),
      };
      this.emitState(managed);
    });

    wc.on("did-navigate", (_e: unknown, url: unknown) => {
      const nextUrl = typeof url === "string" ? url : wc.getURL();
      managed.state = {
        ...managed.state,
        url: nextUrl,
        error: null,
        canGoBack: canBack(wc),
        canGoForward: canForward(wc),
      };
      this.emitState(managed);
    });

    wc.on("did-navigate-in-page", (_e: unknown, url: unknown, isMainFrame: unknown) => {
      if (isMainFrame === false) return;
      const nextUrl = typeof url === "string" ? url : wc.getURL();
      managed.state = {
        ...managed.state,
        url: nextUrl,
        canGoBack: canBack(wc),
        canGoForward: canForward(wc),
      };
      this.emitState(managed);
    });

    wc.on("page-title-updated", (_e: unknown, title: unknown) => {
      if (typeof title === "string") {
        managed.state = { ...managed.state, title };
        this.emitState(managed);
      }
    });

    wc.on("did-fail-load", (_e: unknown, errorCode: unknown, errorDescription: unknown, validatedURL: unknown, isMainFrame: unknown) => {
      if (isMainFrame === false) return;
      const code = typeof errorCode === "number" ? errorCode : -2;
      // ERR_ABORTED (-3) is normal for superseded navigations / redirects.
      if (code === -3) return;
      const desc = typeof errorDescription === "string" && errorDescription ? errorDescription : `Load failed (${code})`;
      const failedUrl = typeof validatedURL === "string" && validatedURL ? validatedURL : managed.state.url;
      managed.state = {
        ...managed.state,
        loading: false,
        error: { code, description: desc, url: failedUrl },
        canGoBack: canBack(wc),
        canGoForward: canForward(wc),
      };
      this.emitState(managed);
    });

    wc.on("focus", () => {
      this.deps.emit({ type: "focus", paneId });
    });

    wc.on("before-input-event", (e: unknown, input: unknown) => {
      if (!input || typeof input !== "object") return;
      const inp = input as BeforeInputLike;
      if (isClosePaneShortcut(inp)) {
        (e as { preventDefault(): void }).preventDefault();
        if (!inp.isAutoRepeat) {
          this.deps.onCloseActivePane?.(paneId);
        }
        return;
      }
      const zoomAction = matchBrowserZoomShortcut(inp, process.platform === "darwin");
      if (zoomAction) {
        (e as { preventDefault(): void }).preventDefault();
        if (zoomAction !== "reset" || !inp.isAutoRepeat) {
          this.stepZoom(paneId, zoomAction);
        }
      }
    });
  }

  private syncAllVisibility(): void {
    for (const m of this.views.values()) {
      this.syncViewVisibility(m);
    }
  }

  private syncViewVisibility(managed: ManagedView): void {
    const shouldShow =
      !this.occluded &&
      managed.visible &&
      managed.bounds.width > 0 &&
      managed.bounds.height > 0 &&
      this.host !== null;

    if (shouldShow && this.host) {
      if (!managed.attached) {
        this.host.addChildView(managed.view);
        managed.attached = true;
      }
      managed.view.setBounds(managed.bounds);
      managed.view.setVisible?.(true);
    } else {
      managed.view.setVisible?.(false);
      if (managed.attached && this.host) {
        try {
          this.host.removeChildView(managed.view);
        } catch {
          // Ignore if host destroyed.
        }
        managed.attached = false;
      }
    }

    const nextVisible = shouldShow;
    if (managed.state.visible !== nextVisible || managed.state.attached !== managed.attached) {
      managed.state = { ...managed.state, visible: nextVisible, attached: managed.attached };
      this.emitState(managed);
    }
  }

  private emitState(managed: ManagedView): void {
    this.deps.emit({ type: "state", state: managed.state });
  }
}
