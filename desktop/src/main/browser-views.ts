/**
 * Main-managed isolated `WebContentsView` manager for the bundled `axe.browser`
 * canvas preset (Phase 2 — `axe-desktop-canvas-v1.md` §4, §8 D2/D5).
 *
 * Security & isolation boundaries:
 * - Each profile uses its own persistent Electron session partition
 *   (`persist:axe-browser-<profileId>`), strictly isolated from `defaultSession`
 *   and from other profiles.
 * - Every `WebContentsView` uses `WEB_PREFERENCES`; its only preload is the
 *   sealing bridge (`preloadPath`, `preload/browser-pane.ts`), which offers
 *   the connected server's Control Plane `window.axeDesktop.seal` and nothing
 *   else: external web content never sees `window.axe`, hub IPC, Node, or
 *   bearer tokens.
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
import { WebContentsView, session, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions, type NativeImage } from "electron";
import {
  browserPartitionForProfile,
  canonicalOrigin,
  clampBrowserZoom,
  deriveTunnelUrl,
  extractSafeLoginNext,
  isActiveServerBlobOrigin,
  isControlPlaneLoginUrl,
  isControlPlaneUrl,
  matchBrowserZoomShortcut,
  parseTunnelAuthRedirect,
  plainChromeUserAgent,
  shouldSendControlPlaneCookie,
  stepBrowserZoom,
  stripControlPlaneCookiesFromHeader,
  validateBrowserUrl,
  validateTunnelHandoffLocation,
  type BrowserBlockedNotice,
  type BrowserBounds,
  type BrowserEvent,
  type BrowserMountOptions,
  type BrowserNavAction,
  type BrowserNavigateTarget,
  type BrowserPaneState,
  type BrowserZoomAction,
  type ControlPlaneSessionCookie,
  CANVAS_NATIVE_VIEW_RADIUS,
  OVERLAY_NATIVE_VIEW_RADIUS,
} from "../shared/browser";
import type { FoundInView, Result } from "../shared/ipc";
import { mediaLink, menuEntries, overSelection, pageMedia, toTemplate, type MenuChoice, type PageMedia } from "./context-menu";
import type { Original, Originals } from "./originals";
import { matchChatShortcut, matchTabNumberShortcut, type ChatShortcutCommand, type TabNumber } from "../shared/shortcuts";
import { isChildViewAppKey, isClosePaneShortcut, isFindKey, isFocusAddressShortcut, isNewTabShortcut, type BeforeInputLike } from "./close-pane-shortcut";
import { WEB_PREFERENCES } from "./security";
import { ViewFind, type FindContents } from "./view-find";

export interface BrowserWebContentsLike extends FindContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  setZoomFactor(factor: number): void;
  getZoomFactor(): number;
  setZoomMode?(mode: "default" | "isolated" | "manual" | "disabled"): void;
  reload(): void;
  stop(): void;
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
  removeAllListeners(event?: string): unknown;
}

export interface BrowserViewLike {
  webContents: BrowserWebContentsLike;
  setBounds(bounds: BrowserBounds): void;
  setVisible?(visible: boolean): void;
  setBorderRadius?(radius: number): void;
}

export interface ContentViewHostLike {
  addChildView(view: BrowserViewLike): void;
  removeChildView(view: BrowserViewLike): void;
}

export interface BrowserPartitionController {
  /** Configures permission handlers, origin-scoped cookie non-disclosure guard, and sign-out tracking. */
  configure(
    partition: string,
    opts: {
      getAllowedOrigin: () => string | null;
      onSessionEnded: (origin: string) => void;
    },
  ): void;
  /** Sets a host-only HttpOnly Control Plane session cookie for the exact canonical origin. */
  setCookie(partition: string, cookie: ControlPlaneSessionCookie): Promise<void>;
  /** Returns active Control Plane session cookies (`axe_read` / `__Host-axe_read`) for `origin`. */
  getSessionCookies(partition: string, origin: string): Promise<{ name: string; value: string }[]>;
  /** Removes Control Plane session cookies from `partition` (for `origin`, or all origins when omitted). */
  clearSessionCookies(partition: string, origin?: string): Promise<void>;
}

export interface BrowserViewManagerDeps {
  getActiveProfileId: () => string | null;
  getServerUrl: () => string;
  requestTunnelAuthHandoff: (tunnelId: string, next?: string) => Promise<Result<{ location: string }>>;
  /** Main-side Control Plane browser session handoff (`POST /api/session`). */
  requestControlPlaneSession?: () => Promise<Result<{ cookie: ControlPlaneSessionCookie; expiresAt: string | null }>>;
  /** Best-effort server-side session revocation (`POST /api/session-end`). */
  revokeControlPlaneSession?: (cookieHeader: string, serverUrl?: string) => Promise<void>;
  emit: (event: BrowserEvent) => void;
  /** How many matches find has in a pane's page. */
  onFound?: (found: FoundInView) => void;
  /** Opens an address in the system browser, or says why not. */
  openExternal?: (url: string) => Promise<Result<null>>;
  copy?: (text: string) => void;
  /** Copy image and Save as; a page's picture is asked for in the pane's own session. */
  originals?: Pick<Originals, "copyImage" | "save">;
  fetch?: (partition: string, url: string, init: RequestInit) => Promise<Response>;
  /** Dispatched when the user presses Cmd/Ctrl-W while a browser child view is focused. */
  onCloseActivePane?: (paneId: string) => void;
  /** Dispatched when the user presses Cmd/Ctrl-T while a browser child view is focused. */
  onNewTab?: () => void;
  /** Dispatched when the user presses Cmd/Ctrl+\ or Cmd/Ctrl+Shift+\ while a browser child view is focused. */
  onChatShortcut?: (command: ChatShortcutCommand) => void;
  /** Dispatched when the user presses Cmd/Ctrl+1..9 while a browser child view is focused. */
  onSelectTab?: (tab: TabNumber) => void;
  /** An app chord (`isChildViewAppKey`: Cmd/Ctrl+K, Cmd/Ctrl+., pane focus/resize) pressed in a focused page. */
  onAppKey?: (input: BeforeInputLike) => void;
  /** Cmd/Ctrl+L in a focused page: Main moves keyboard focus to the host so its address field can take it. */
  focusHost?: () => void;
  /** Called after destroying a focused child view so Main can restore host window focus. */
  onFocusedViewDestroyed?: () => void;
  /** The panes' preload (`preload/browser-pane.cjs`: the Control Plane's sealing bridge); none without. */
  preloadPath?: string;
  /** Injectable factory for unit tests; defaults to real Electron `WebContentsView`. */
  createView?: (partition: string, preloadPath?: string) => BrowserViewLike;
  /** Injectable session hardening hook; defaults to Electron `session.fromPartition`. */
  configurePartition?: (partition: string) => void;
  /** Injectable cookie & webRequest partition controller; defaults to Electron `session.fromPartition`. */
  partitionController?: BrowserPartitionController;
  now?: () => number;
}

type ManagedView = {
  paneId: string;
  profileId: string;
  partition: string;
  view: BrowserViewLike;
  bounds: BrowserBounds;
  visible: boolean;
  overlay: boolean;
  attached: boolean;
  state: BrowserPaneState;
  handoffInFlight: boolean;
  find: ViewFind;
  authRecoveryAttempted: boolean;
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

/** What Chromium tells of a right-click in a page. */
type PageClick = Pick<ContextMenuParams, "linkURL" | "mediaType" | "hasImageContents" | "srcURL" | "frameURL" | "pageURL" | "isEditable" | "x" | "y" | "selectionText" | "selectionRect">;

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

/** The slice of an Electron `Session` that browser-partition hardening uses. */
export interface BrowserSessionLike {
  setPermissionRequestHandler(handler: (wc: unknown, permission: string, cb: (granted: boolean) => void) => void): void;
  setPermissionCheckHandler?(handler: () => boolean): void;
  getUserAgent(): string;
  setUserAgent(userAgent: string): void;
}

/**
 * Hardens one browser partition's session: no permissions, and a plain Chrome
 * user agent (UA-sniffing sites reject Electron's `Axe/` and `Electron/`
 * tokens). Accept-Language and client hints are left at Chromium's defaults.
 */
export function configureBrowserSession(ses: BrowserSessionLike, chromeVersion = process.versions.chrome): void {
  // Untrusted external web pages get zero privileged permissions (no mic/camera/geo/notifications/clipboard).
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  if (typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler(() => false);
  }
  ses.setUserAgent(plainChromeUserAgent(ses.getUserAgent(), chromeVersion));
}

function defaultConfigurePartition(partition: string): void {
  configureBrowserSession(session.fromPartition(partition) as unknown as BrowserSessionLike);
}

const CONTROL_PLANE_COOKIE_SET = new Set(["axe_read", "__Host-axe_read"]);

function createDefaultPartitionController(
  customConfigure?: (partition: string) => void,
): BrowserPartitionController {
  return {
    configure(partition, { getAllowedOrigin, onSessionEnded }) {
      if (customConfigure) {
        customConfigure(partition);
        return;
      }
      defaultConfigurePartition(partition);
      const ses = session.fromPartition(partition);
      if (ses.webRequest) {
        ses.webRequest.onBeforeSendHeaders((details, callback) => {
          const headers = details.requestHeaders;
          const cookieKey = Object.keys(headers).find((k) => k.toLowerCase() === "cookie");
          if (cookieKey) {
            const rawCookie = headers[cookieKey];
            if (typeof rawCookie === "string" && (rawCookie.includes("axe_read=") || rawCookie.includes("__Host-axe_read="))) {
              const wc = details.webContents;
              const topLevelUrl = wc && !wc.isDestroyed() ? wc.getURL() : null;
              const allowed = shouldSendControlPlaneCookie(
                details.url,
                getAllowedOrigin(),
                details.resourceType,
                topLevelUrl,
              );
              if (!allowed) {
                const stripped = stripControlPlaneCookiesFromHeader(rawCookie);
                if (stripped) headers[cookieKey] = stripped;
                else delete headers[cookieKey];
              }
            }
          }
          callback({ requestHeaders: headers });
        });
        ses.webRequest.onCompleted((details) => {
          if (details.method !== "POST" || details.statusCode < 200 || details.statusCode >= 300) return;
          const allowedOrigin = canonicalOrigin(getAllowedOrigin());
          if (!allowedOrigin) return;
          try {
            const u = new URL(details.url);
            if (u.origin === allowedOrigin && u.pathname === "/api/session-end") {
              onSessionEnded(allowedOrigin);
            }
          } catch {
            // Ignore malformed URL.
          }
        });
      }
    },
    async setCookie(partition, cookie) {
      const ses = session.fromPartition(partition);
      const expirationDate =
        cookie.maxAge !== undefined ? Math.floor(Date.now() / 1000) + cookie.maxAge : undefined;
      // Omit `domain` so Chromium stores a strictly host-only cookie bound to `cookie.origin`.
      await ses.cookies.set({
        url: `${cookie.origin}/`,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path,
        httpOnly: true,
        secure: cookie.secure,
        sameSite: "lax",
        ...(expirationDate !== undefined ? { expirationDate } : {}),
      });
    },
    async getSessionCookies(partition, origin) {
      const ses = session.fromPartition(partition);
      const list = await ses.cookies.get({ url: `${origin}/` });
      return list
        .filter((c) => CONTROL_PLANE_COOKIE_SET.has(c.name) && !!c.value)
        .map((c) => ({ name: c.name, value: c.value }));
    },
    async clearSessionCookies(partition, origin) {
      const ses = session.fromPartition(partition);
      const list = await ses.cookies.get(origin ? { url: `${origin}/` } : {});
      for (const c of list) {
        if (!CONTROL_PLANE_COOKIE_SET.has(c.name)) continue;
        const host = c.domain?.replace(/^\./, "") ?? "";
        const cookieUrl = origin
          ? `${origin}${c.path || "/"}`
          : `${c.secure ? "https" : "http"}://${host}${c.path || "/"}`;
        if (!host && !origin) continue;
        await ses.cookies.remove(cookieUrl, c.name).catch(() => {});
      }
    },
  };
}

function defaultCreateView(partition: string, preloadPath?: string): BrowserViewLike {
  // No app preload: external web has zero hub/privileged IPC. The sealing
  // bridge's preload asks Main before it offers the page anything.
  return new WebContentsView({
    webPreferences: {
      ...WEB_PREFERENCES,
      partition,
      ...(preloadPath ? { preload: preloadPath } : {}),
    },
  }) as unknown as BrowserViewLike;
}

export class BrowserViewManager {
  private readonly deps: BrowserViewManagerDeps;
  private readonly partitionCtrl: BrowserPartitionController;
  private readonly views = new Map<string, ManagedView>();
  private readonly configuredPartitions = new Set<string>();
  private readonly signedOutByUser = new Set<string>();
  private readonly sessionInFlight = new Map<string, Promise<Result<ControlPlaneSessionCookie>>>();
  private host: ContentViewHostLike | null = null;
  private occluded = false;
  private activeProfileId: string | null = null;

  constructor(deps: BrowserViewManagerDeps) {
    this.deps = deps;
    this.partitionCtrl = deps.partitionController ?? createDefaultPartitionController(deps.configurePartition);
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
        this.partitionCtrl.configure(partition, {
          getAllowedOrigin: () => {
            const curProfile = this.deps.getActiveProfileId() ?? this.activeProfileId ?? "default";
            if (browserPartitionForProfile(curProfile) !== partition) return null;
            return canonicalOrigin(this.deps.getServerUrl());
          },
          onSessionEnded: (origin) => {
            this.signedOutByUser.add(`${partition}|${origin}`);
            for (const m of this.views.values()) {
              if (m.partition === partition && isControlPlaneUrl(m.state.url, origin)) {
                m.state = { ...m.state, controlPlaneAuth: { status: "signed_out" } };
                this.emitState(m);
              }
            }
          },
        });
        this.configuredPartitions.add(partition);
      }
      const create = this.deps.createView ?? defaultCreateView;
      const view = create(partition, this.deps.preloadPath);
      const zoomFactor = clampBrowserZoom(opts.zoomFactor ?? 1);
      const bounds = opts.bounds ?? EMPTY_BOUNDS;
      const visible = opts.visible ?? true;
      const overlay = Boolean(opts.overlay);

      managed = {
        paneId,
        profileId,
        partition,
        view,
        bounds,
        visible,
        overlay,
        attached: false,
        handoffInFlight: false,
        find: new ViewFind(view.webContents, (n) => this.deps.onFound?.({ paneId, ...n })),
        authRecoveryAttempted: false,
        state: {
          paneId,
          url: opts.url ?? "",
          title: "",
          // A pane opened on a page is loading from the start, not ready until its load begins.
          loading: Boolean(opts.tunnelId || opts.url),
          canGoBack: false,
          canGoForward: false,
          zoomFactor,
          partition,
          visible,
          attached: false,
          error: null,
          blocked: null,
          controlPlaneAuth: null,
        },
      };
      this.views.set(paneId, managed);
      this.wireWebContents(managed);
      view.webContents.setZoomMode?.("isolated");
      view.webContents.setZoomFactor(zoomFactor);
      // Native views draw over the DOM, so round the view itself to sit inside the rim.
      view.setBorderRadius?.(overlay ? OVERLAY_NATIVE_VIEW_RADIUS : CANVAS_NATIVE_VIEW_RADIUS);
      if (overlay) {
        this.syncAllVisibility();
      } else {
        this.syncViewVisibility(managed);
      }
    } else {
      if (opts.zoomFactor !== undefined) {
        const z = clampBrowserZoom(opts.zoomFactor);
        managed.view.webContents.setZoomFactor(z);
        managed.state = { ...managed.state, zoomFactor: z };
      }
      if (opts.bounds !== undefined) managed.bounds = opts.bounds;
      if (opts.visible !== undefined) managed.visible = opts.visible;
      if (opts.overlay !== undefined && Boolean(opts.overlay) !== managed.overlay) {
        managed.overlay = Boolean(opts.overlay);
        managed.view.setBorderRadius?.(managed.overlay ? OVERLAY_NATIVE_VIEW_RADIUS : CANVAS_NATIVE_VIEW_RADIUS);
      }
      if (managed.overlay) this.syncAllVisibility();
      else this.syncViewVisibility(managed);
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
          loading: false,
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
        const serverUrl = this.deps.getServerUrl();
        if (isControlPlaneUrl(loadTarget, serverUrl)) {
          managed.authRecoveryAttempted = false;
          const handoff = await this.ensureControlPlaneSession(managed, loadTarget);
          if (!handoff.ok) {
            // Avoid auto-retry loop on subsequent 401 for the same failed handoff.
            managed.authRecoveryAttempted = true;
          } else if (handoff.applied && isControlPlaneLoginUrl(loadTarget, serverUrl)) {
            const origin = canonicalOrigin(serverUrl);
            if (origin) loadTarget = `${origin}${extractSafeLoginNext(loadTarget)}`;
          }
        } else {
          managed.authRecoveryAttempted = false;
          managed.state = { ...managed.state, controlPlaneAuth: null };
        }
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
      case "reload": {
        managed.state = { ...managed.state, error: null, blocked: null };
        const currentUrl = wc.getURL() || managed.state.url;
        const serverUrl = this.deps.getServerUrl();
        const needsReauth =
          isControlPlaneUrl(currentUrl, serverUrl) &&
          (managed.state.controlPlaneAuth?.status === "signed_out" ||
            managed.state.controlPlaneAuth?.status === "error" ||
            managed.state.title === "axe: sign in" ||
            isControlPlaneLoginUrl(currentUrl, serverUrl));
        if (needsReauth && this.deps.requestControlPlaneSession) {
          return this.authenticateControlPlanePane(managed, currentUrl);
        }
        wc.reload();
        break;
      }
      case "authenticate": {
        const currentUrl = wc.getURL() || managed.state.url;
        const serverUrl = this.deps.getServerUrl();
        if (!isControlPlaneUrl(currentUrl, serverUrl)) {
          return { ok: false, status: 400, error: "Pane is not on the active Control Plane origin" };
        }
        return this.authenticateControlPlanePane(managed, currentUrl);
      }
      case "focus":
        // Keyboard focus back to the page; nothing about the page changed.
        wc.focus?.();
        return { ok: true, value: managed.state };
      case "stop":
        wc.stop();
        managed.state = { ...managed.state, loading: false };
        break;
    }
    this.emitState(managed);
    return { ok: true, value: managed.state };
  }

  /**
   * Clears (and optionally revokes on the server) Control Plane browser session
   * cookies for a profile partition. Used on profile deletion, server/key changes,
   * and explicit logout cleanup.
   */
  async clearProfileSession(
    profileId: string,
    opts?: { serverUrl?: string; revoke?: boolean },
  ): Promise<void> {
    const partition = browserPartitionForProfile(profileId);
    for (const key of [...this.signedOutByUser]) {
      if (key.startsWith(`${partition}|`)) this.signedOutByUser.delete(key);
    }
    const targetOrigin = canonicalOrigin(opts?.serverUrl ?? this.deps.getServerUrl());
    if (opts?.revoke && targetOrigin && this.deps.revokeControlPlaneSession) {
      try {
        const cookies = await this.partitionCtrl.getSessionCookies(partition, targetOrigin);
        if (cookies.length > 0) {
          const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
          await this.deps.revokeControlPlaneSession(cookieHeader, targetOrigin);
        }
      } catch {
        // Best-effort server revocation; always proceed to clear local cookies.
      }
    }
    await this.partitionCtrl.clearSessionCookies(partition, targetOrigin ?? undefined);
    for (const m of this.views.values()) {
      if (m.partition === partition && (!targetOrigin || isControlPlaneUrl(m.state.url, targetOrigin))) {
        m.state = { ...m.state, controlPlaneAuth: { status: "signed_out" } };
        this.emitState(m);
      }
    }
  }

  setBounds(paneId: string, bounds: BrowserBounds, visible: boolean): void {
    const managed = this.views.get(paneId);
    if (!managed) return;
    managed.bounds = bounds;
    managed.visible = visible;
    if (managed.overlay) this.syncAllVisibility();
    else this.syncViewVisibility(managed);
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

  /** `evicted`: Main tears the view down on its own (`destroyAll(true)` on a
   * client reconnect), not at the renderer's request; a pane still on the canvas
   * mounts a fresh one. A profile switch is not an eviction: the new
   * profile's workspace mounts its own panes. */
  destroy(paneId: string, evicted = false): void {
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
    if (managed.overlay) {
      this.syncAllVisibility();
    }
    this.deps.emit(evicted ? { type: "destroyed", paneId, evicted } : { type: "destroyed", paneId });
  }

  /** Find in a pane's page; undefined without one. */
  find(paneId: string): ViewFind | undefined {
    return this.views.get(paneId)?.find;
  }

  /** Forwards a safe target to the host's canvas router (never an unmanaged native popup). */
  private openBeside(m: ManagedView, url: string, disposition?: string): void {
    const checked = validateBrowserUrl(url);
    if (!checked.ok) return this.block(m, "popup", url, checked.reason);
    this.deps.emit({ type: "new_window", paneId: m.paneId, url: checked.url, ...(disposition ? { disposition } : {}) });
  }

  private block(m: ManagedView, kind: BrowserBlockedNotice["kind"], url: string, reason: string): void {
    if (this.views.get(m.paneId) !== m) return;
    m.state = { ...m.state, blocked: { kind, url, reason, at: this.now() } };
    this.emitState(m);
  }

  /**
   * The menu items of the link, picture or file right-clicked in a pane's page: Open is what a click on a link does.
   * Beside those, and text, the pane's Back, Forward and Reload.
   */
  pageItems(contents: unknown, p: PageClick): MenuItemConstructorOptions[] {
    const m = [...this.views.values()].find((v) => v.view.webContents === contents);
    const media = pageMedia(p);
    if (!m) return [];
    if (!p.linkURL && !media) {
      if (p.isEditable || overSelection(p)) return [];
      const wc = m.view.webContents;
      const nav: [BrowserNavAction, string, boolean][] = [["back", "Back", canBack(wc)], ["forward", "Forward", canForward(wc)], ["reload", "Reload", true]];
      return nav.filter(([, , on]) => on).map(([id, label]) => ({ id, label, click: () => void this.action(m.paneId, id) }));
    }
    // A picture inside a link opens, and copies, what the link names.
    const url = p.linkURL || mediaLink(media) || "";
    const web = /^https?:/i.test(url);
    const entries = menuEntries({ kind: media?.kind ?? "link", open: web, pane: web, browser: web, bytes: !!media && !!this.deps.originals, copy: url ? "Copy link" : undefined });
    const pick = async (act: MenuChoice) => {
      if (act === "copy") this.deps.copy?.(url);
      // A picture's own address opens over the page, not in place of it.
      else if (act === "open") await (p.linkURL ? this.navigate(m.paneId, { url }) : this.openBeside(m, url));
      else if (act === "pane") this.openBeside(m, url, "background-tab");
      else if (act === "browser") {
        const res = await this.deps.openExternal?.(url);
        if (res && !res.ok) this.block(m, "external", url, res.error);
      } else if (media && this.deps.originals) {
        const from = this.originalOf(m, media, p.frameURL || p.pageURL);
        const res = await (act === "image" ? this.deps.originals.copyImage(from) : this.deps.originals.save(from, media.kind));
        const what = act === "image" ? "copy the image" : media.kind === "image" ? "save the image" : "save the file";
        if (!res.ok) this.block(m, "picture", mediaLink(media) ?? "", `Could not ${what}. ${res.error}`);
      }
    };
    return toTemplate(entries, (act) => void pick(act));
  }

  /** The picture as its page got it: with that page's cookies only from its own site, and its origin as the referrer. */
  private originalOf(m: ManagedView, { url }: PageMedia, page: string): Original {
    const site = canonicalOrigin(page);
    const server = this.deps.getServerUrl();
    // The Control Plane's session never leaves its own pages: Main reads the server's blobs itself.
    const sha256 = site && site === canonicalOrigin(server) && (canonicalOrigin(url) === site || isActiveServerBlobOrigin(url, server)) ? /^\/(?:api\/blobs|b)\/([0-9a-f]{64})(?:\/|$)/.exec(new URL(url).pathname)?.[1] : undefined;
    if (sha256) return { from: "blob", sha256 };
    const downgrade = site?.startsWith("https:") && /^http:/i.test(url);
    return {
      from: "page",
      url,
      fetch: (at) => {
        if (!this.deps.fetch) throw new Error("no fetch in this build");
        return this.deps.fetch(m.partition, at, {
          credentials: canonicalOrigin(at) === site ? "include" : "omit",
          headers: site && !downgrade ? { Referer: `${site}/` } : {},
        });
      },
    };
  }

  /** Whether `contents` are a live pane's web contents (the sealing bridge's sender check). */
  isPaneContents(contents: unknown): boolean {
    if (!contents) return false;
    for (const m of this.views.values()) {
      if (m.view.webContents === contents && !m.view.webContents.isDestroyed()) return true;
    }
    return false;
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

  /** `evicted`: see `destroy`; quitting or a closed window is not one. */
  destroyAll(evicted = false): void {
    for (const paneId of [...this.views.keys()]) {
      this.destroy(paneId, evicted);
    }
  }

  /** Reconciles open views against the current workspace's pane IDs. */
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

  private async ensureControlPlaneSession(
    managed: ManagedView,
    targetUrl: string,
    opts: { force?: boolean } = {},
  ): Promise<{ ok: true; applied: boolean } | { ok: false; status: number; error: string }> {
    const serverUrl = this.deps.getServerUrl();
    const origin = canonicalOrigin(serverUrl);
    if (!origin || !isControlPlaneUrl(targetUrl, origin)) {
      return { ok: true, applied: false };
    }
    if (!this.deps.requestControlPlaneSession) {
      return { ok: true, applied: false };
    }
    const key = `${managed.partition}|${origin}`;
    if (opts.force) {
      this.signedOutByUser.delete(key);
    } else if (this.signedOutByUser.has(key)) {
      managed.state = { ...managed.state, controlPlaneAuth: { status: "signed_out" } };
      this.emitState(managed);
      return { ok: true, applied: false };
    } else {
      try {
        const existing = await this.partitionCtrl.getSessionCookies(managed.partition, origin);
        if (existing.length > 0) {
          return { ok: true, applied: false };
        }
      } catch {
        // Proceed to establish a session if cookie inspection fails.
      }
    }

    let pending = this.sessionInFlight.get(key);
    if (!pending) {
      const requestFn = this.deps.requestControlPlaneSession;
      pending = (async () => {
        if (opts.force) {
          await this.partitionCtrl.clearSessionCookies(managed.partition, origin).catch(() => {});
        }
        const res = await requestFn();
        if (!res.ok) return res;
        if (res.value.cookie.origin !== origin) {
          return { ok: false as const, status: 502, error: "Control Plane session cookie origin mismatch" };
        }
        await this.partitionCtrl.setCookie(managed.partition, res.value.cookie);
        return { ok: true as const, value: res.value.cookie };
      })().finally(() => {
        this.sessionInFlight.delete(key);
      });
      this.sessionInFlight.set(key, pending);
    }

    const res = await pending;
    if (!res.ok) {
      managed.state = {
        ...managed.state,
        controlPlaneAuth: { status: "error", error: res.error },
      };
      this.emitState(managed);
      return res;
    }

    this.signedOutByUser.delete(key);
    managed.state = { ...managed.state, controlPlaneAuth: { status: "authenticated" } };
    return { ok: true, applied: true };
  }

  private async authenticateControlPlanePane(
    managed: ManagedView,
    currentUrl: string,
  ): Promise<Result<BrowserPaneState>> {
    const serverUrl = this.deps.getServerUrl();
    const origin = canonicalOrigin(serverUrl);
    if (!origin || !isControlPlaneUrl(currentUrl, origin)) {
      return { ok: false, status: 400, error: "Pane is not on the active Control Plane origin" };
    }
    managed.authRecoveryAttempted = true;
    managed.state = { ...managed.state, error: null, blocked: null };
    const handoff = await this.ensureControlPlaneSession(managed, currentUrl, { force: true });
    if (!handoff.ok) {
      return { ok: true, value: managed.state };
    }
    const wc = managed.view.webContents;
    if (wc.isDestroyed()) return { ok: true, value: managed.state };
    const destination = isControlPlaneLoginUrl(currentUrl, origin)
      ? `${origin}${extractSafeLoginNext(currentUrl)}`
      : currentUrl;
    managed.state = { ...managed.state, url: destination, loading: true, error: null, blocked: null };
    this.emitState(managed);
    if (destination !== currentUrl) {
      await wc.loadURL(destination).catch(() => {});
    } else {
      wc.reload();
    }
    return { ok: true, value: managed.state };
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
      const serverUrl = this.deps.getServerUrl();
      const authRedirect = parseTunnelAuthRedirect(checked.url, serverUrl);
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
        return;
      }

      // When navigating across origins into the active Control Plane, ensure a session
      // cookie exists in this profile's partition before loading.
      const currentOrigin = canonicalOrigin(wc.getURL() || managed.state.url);
      const targetOrigin = canonicalOrigin(checked.url);
      if (
        this.deps.requestControlPlaneSession &&
        isControlPlaneUrl(checked.url, serverUrl) &&
        targetOrigin &&
        currentOrigin !== targetOrigin &&
        !managed.handoffInFlight &&
        !this.signedOutByUser.has(`${managed.partition}|${targetOrigin}`)
      ) {
        e.preventDefault();
        managed.handoffInFlight = true;
        managed.authRecoveryAttempted = false;
        void this.ensureControlPlaneSession(managed, checked.url)
          .then(async (res) => {
            if (!this.views.has(paneId) || wc.isDestroyed()) return;
            if (!res.ok) {
              managed.authRecoveryAttempted = true;
            }
            const nextUrl =
              res.ok && res.applied && isControlPlaneLoginUrl(checked.url, serverUrl)
                ? `${targetOrigin}${extractSafeLoginNext(checked.url)}`
                : checked.url;
            await wc.loadURL(nextUrl).catch(() => {});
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

    wc.setWindowOpenHandler(({ url, disposition }) => {
      this.openBeside(managed, url, disposition);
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

    wc.on("did-navigate", (_e: unknown, url: unknown, httpResponseCode?: unknown) => {
      const nextUrl = typeof url === "string" ? url : wc.getURL();
      const serverUrl = this.deps.getServerUrl();
      const onControlPlane = isControlPlaneUrl(nextUrl, serverUrl);
      const status = typeof httpResponseCode === "number" ? httpResponseCode : null;
      const origin = canonicalOrigin(serverUrl);
      const isSignedOut = !!(origin && this.signedOutByUser.has(`${managed.partition}|${origin}`));
      const isAuthChallenge = onControlPlane && (status === 401 || isControlPlaneLoginUrl(nextUrl, serverUrl));

      if (!onControlPlane) {
        managed.authRecoveryAttempted = false;
        managed.state = {
          ...managed.state,
          url: nextUrl,
          error: null,
          controlPlaneAuth: null,
          canGoBack: canBack(wc),
          canGoForward: canForward(wc),
        };
        this.emitState(managed);
        return;
      }

      if (isAuthChallenge) {
        if (isSignedOut) {
          managed.state = {
            ...managed.state,
            url: nextUrl,
            error: null,
            controlPlaneAuth: { status: "signed_out" },
            canGoBack: canBack(wc),
            canGoForward: canForward(wc),
          };
          this.emitState(managed);
          return;
        }
        if (this.deps.requestControlPlaneSession && !managed.authRecoveryAttempted && !managed.handoffInFlight) {
          // Expired or revoked session cookie: perform a single bounded Main-side re-auth.
          managed.authRecoveryAttempted = true;
          managed.handoffInFlight = true;
          managed.state = {
            ...managed.state,
            url: nextUrl,
            error: null,
            canGoBack: canBack(wc),
            canGoForward: canForward(wc),
          };
          this.emitState(managed);
          void this.ensureControlPlaneSession(managed, nextUrl, { force: true })
            .then(async (res) => {
              if (!this.views.has(paneId) || wc.isDestroyed()) return;
              if (!res.ok) return;
              const dest =
                origin && isControlPlaneLoginUrl(nextUrl, origin)
                  ? `${origin}${extractSafeLoginNext(nextUrl)}`
                  : nextUrl;
              if (dest !== nextUrl) {
                await wc.loadURL(dest).catch(() => {});
              } else {
                wc.reload();
              }
            })
            .finally(() => {
              managed.handoffInFlight = false;
            });
          return;
        }
        managed.state = {
          ...managed.state,
          url: nextUrl,
          error: null,
          controlPlaneAuth:
            managed.state.controlPlaneAuth?.status === "error"
              ? managed.state.controlPlaneAuth
              : { status: "signed_out" },
          canGoBack: canBack(wc),
          canGoForward: canForward(wc),
        };
        this.emitState(managed);
        return;
      }

      if (status === null || (status >= 200 && status < 400)) {
        managed.authRecoveryAttempted = false;
      }
      managed.state = {
        ...managed.state,
        url: nextUrl,
        error: null,
        controlPlaneAuth: { status: "authenticated" },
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
        const onControlPlane = isControlPlaneUrl(managed.state.url, this.deps.getServerUrl());
        const controlPlaneAuth =
          onControlPlane && title === "axe: sign in" && managed.state.controlPlaneAuth?.status !== "error"
            ? ({ status: "signed_out" } as const)
            : managed.state.controlPlaneAuth;
        managed.state = { ...managed.state, title, controlPlaneAuth };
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
      if (isFindKey(inp, managed.find.open)) {
        (e as { preventDefault(): void }).preventDefault();
        this.deps.onAppKey?.(inp);
        return;
      }
      if (managed.overlay) {
        if (inp.type === "keyDown" && inp.key === "Escape" && !inp.meta && !inp.control && !inp.alt && !inp.shift) {
          (e as { preventDefault(): void }).preventDefault();
          if (!inp.isAutoRepeat) {
            this.deps.emit({ type: "escape", paneId });
          }
          return;
        }
        if (isClosePaneShortcut(inp)) {
          (e as { preventDefault(): void }).preventDefault();
          if (!inp.isAutoRepeat) {
            this.deps.emit({ type: "escape", paneId });
          }
          return;
        }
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
        // Overlay (preview modal) views paint above the app's layers: they keep Escape/Cmd-W only.
        if (!managed.overlay && isFocusAddressShortcut(inp)) {
          (e as { preventDefault(): void }).preventDefault();
          if (!inp.isAutoRepeat) {
            this.deps.focusHost?.();
            this.deps.emit({ type: "focus_address", paneId });
          }
          return;
        }
        if (!managed.overlay && isChildViewAppKey(inp)) {
          (e as { preventDefault(): void }).preventDefault();
          this.deps.onAppKey?.(inp);
          return;
        }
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

  private hasVisibleOverlay(): boolean {
    if (this.host === null) return false;
    for (const m of this.views.values()) {
      if (m.overlay && m.visible && m.bounds.width > 0 && m.bounds.height > 0) {
        return true;
      }
    }
    return false;
  }

  private syncAllVisibility(): void {
    // Sync non-overlay (canvas) views first so they detach before an overlay attaches on top.
    for (const m of this.views.values()) {
      if (!m.overlay) this.syncViewVisibility(m);
    }
    for (const m of this.views.values()) {
      if (m.overlay) this.syncViewVisibility(m);
    }
  }

  private syncViewVisibility(managed: ManagedView): void {
    const shouldShow = managed.overlay
      ? managed.visible && managed.bounds.width > 0 && managed.bounds.height > 0 && this.host !== null
      : !this.occluded &&
        !this.hasVisibleOverlay() &&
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
      const wc = managed.view.webContents;
      const wasFocused = managed.attached && !wc.isDestroyed() && !!wc.isFocused?.();
      managed.view.setVisible?.(false);
      managed.view.setBounds(EMPTY_BOUNDS);
      if (managed.attached && this.host) {
        try {
          this.host.removeChildView(managed.view);
        } catch {
          // Ignore if host destroyed.
        }
        managed.attached = false;
      }
      if (wasFocused) {
        this.deps.onFocusedViewDestroyed?.();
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
