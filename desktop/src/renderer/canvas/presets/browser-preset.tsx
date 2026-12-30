/**
 * Bundled `axe.browser` canvas preset (Phase 2 — `axe-desktop-canvas-v1.md` §4, §8 D2/D5).
 *
 * Projects navigation controls, quiet unfocused / editable focused address bar,
 * and external-open escape directly into the shared canvas pane header via
 * `PaneHeaderSlot`, while Main manages the isolated `WebContentsView` on the
 * profile's `persist:axe-browser-<profile>` session partition (zero hub/privileged
 * IPC in the external web page).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { flushSync } from "react-dom";
import type { TunnelsDetailSnapshot } from "@axe-os/data-hub";
import { StateBadge, type Tone } from "@axe-os/ui";
import {
  clampBrowserZoom,
  extractTunnelIdFromUrl,
  formatQuietBrowserUrl,
  isControlPlaneUrl,
  matchBrowserZoomShortcut,
  nativeSlotBounds,
  stepBrowserZoom,
  validateBrowserUrl,
  type BrowserBounds,
  type BrowserPaneState,
  type BrowserZoomAction,
} from "../../../shared/browser";
import type { CanvasBoxHost, PaneBadge, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { FindContext, useViewFind } from "../../find/find";
import { useConnection } from "../../use-connection";
import { useWorkspaceStore } from "../../workspace-store";
import { hasBlockingModal } from "../close-active-pane";
import { useLinkDispatch } from "../link-context";
import { PaneHeaderSlot } from "../pane-header-slot";
import {
  BackIcon,
  CloseIcon,
  ExternalOpenIcon,
  ForwardIcon,
  HttpIcon,
  HttpsIcon,
  ReloadIcon,
} from "../pane-icons";
import styles from "./browser-preset.module.css";

type BrowserConfig = {
  zoomFactor?: number;
};

function badgeToTone(tone?: PaneBadge["tone"]): Tone {
  switch (tone) {
    case "info":
      return "active";
    case "warning":
      return "warn";
    case "danger":
      return "bad";
    default:
      return "neutral";
  }
}

function formatRemaining(expiresAt: string | undefined): string | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "Expired";
  const mins = Math.ceil(ms / 60_000);
  if (mins < 60) return `Expires in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `Expires in ${hrs}h ${rem}m` : `Expires in ${hrs}h`;
}

function boundsEqual(a: BrowserBounds | null, b: BrowserBounds): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function isMacRenderer(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

/**
 * Determines whether a main-window zoom shortcut belongs to this browser pane.
 * Returns true only when focus is inside this pane (or on its chrome with no
 * other pane, companion HUD, or unrelated text field focused).
 */
function isBrowserPaneZoomTarget(paneId: string, hostFocused: boolean): boolean {
  if (typeof document === "undefined") return false;
  if (hasBlockingModal()) return false;
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && active !== document.documentElement) {
    const ownerPane = active.closest<HTMLElement>("[data-pane-id]");
    if (ownerPane) {
      return ownerPane.dataset.paneId === paneId;
    }
    return false;
  }
  return hostFocused;
}

export function BrowserPreset({ pane, host, overlay = false }: { pane: PaneInstance; host: CanvasBoxHost; overlay?: boolean }) {
  const api = useAxe();
  const conn = useConnection();
  const links = useLinkDispatch();
  const workspace = useWorkspaceStore();

  const initialBindings = pane.bindings as { url?: string; tunnelId?: string };
  const initialConfig = pane.config as BrowserConfig;

  const [bindings, setBindings] = useState<{ url?: string; tunnelId?: string }>(initialBindings);
  const [zoomFactor, setZoomFactor] = useState<number>(() => clampBrowserZoom(initialConfig.zoomFactor ?? 1));
  const zoomFactorRef = useRef(zoomFactor);
  const [browserState, setBrowserState] = useState<BrowserPaneState | null>(null);
  const [addressDraft, setAddressDraft] = useState<string>(
    initialBindings.url ? formatQuietBrowserUrl(initialBindings.url).displayUrl : initialBindings.tunnelId ? `tunnel:${initialBindings.tunnelId}` : "",
  );
  const [addressFocused, setAddressFocused] = useState(false);
  const addressFocusedRef = useRef(false);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef(false);
  // Select the address once focus has committed its draft, before any later
  // key is handled: a select deferred to the next frame (late under load)
  // would swallow the first characters typed right after Cmd+L.
  const [addressFocusSeq, setAddressFocusSeq] = useState(0);
  useLayoutEffect(() => {
    if (addressFocusSeq > 0 && addressFocusedRef.current) addressInputRef.current?.select();
  }, [addressFocusSeq]);
  const [localBlocked, setLocalBlocked] = useState<{ reason: string; url: string } | null>(null);
  // Main's notice stays in its state: which one the person closed.
  const [dismissedAt, setDismissedAt] = useState(0);
  // A link Axe does not open (too long, a password in it): said in place of the page.
  const refused = useMemo(() => {
    const checked = bindings.url && !bindings.tunnelId ? validateBrowserUrl(bindings.url) : null;
    return checked && !checked.ok ? checked.reason : null;
  }, [bindings.url, bindings.tunnelId]);
  const [tunnelSnap, setTunnelSnap] = useState<TunnelsDetailSnapshot | null>(null);
  const [visible, setVisible] = useState<boolean>(host.visible);
  // Bumped when Main evicts this pane's view (a profile switch or client
  // reconnect tears every view down) so the pane mounts a fresh one.
  const [mountSeq, setMountSeq] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef<BrowserBounds | null>(null);
  const mountedRef = useRef(false);
  // Set once Main has sent a state event for the current mount.
  const stateSeenRef = useRef(false);
  const wasVisibleRef = useRef(host.visible);

  useEffect(() => {
    zoomFactorRef.current = zoomFactor;
  }, [zoomFactor]);

  // Detect tunnel ID either from explicit `bindings.tunnelId` or from a `t-<id>` URL.
  const effectiveTunnelId = useMemo(() => {
    if (bindings.tunnelId) return bindings.tunnelId;
    const candidate = browserState?.url || bindings.url;
    if (!candidate) return null;
    return extractTunnelIdFromUrl(candidate, conn.host);
  }, [bindings.tunnelId, bindings.url, browserState?.url, conn.host]);

  const activeTunnelSnap = effectiveTunnelId && tunnelSnap?.tunnelId === effectiveTunnelId ? tunnelSnap : null;
  const tunnel = activeTunnelSnap?.tunnel ?? null;
  const isTunnelExpiredOrClosed =
    !!effectiveTunnelId &&
    (tunnel?.state === "expired" ||
      tunnel?.state === "closed" ||
      (activeTunnelSnap?.status === "error" && /404|not found|expired|closed/i.test(activeTunnelSnap.error ?? "")));

  const hasError = !!browserState?.error;
  const pageShown = !refused && !hasError && !isTunnelExpiredOrClosed;
  const shouldShowNative = visible && pageShown;
  useViewFind(pane.paneId, pageShown);
  const find = useContext(FindContext)?.find;

  const applyZoom = useCallback(
    (next: number, opts?: { fromNative?: boolean }) => {
      const clamped = clampBrowserZoom(next);
      zoomFactorRef.current = clamped;
      setZoomFactor(clamped);
      if (!opts?.fromNative) {
        void api.browserSetZoom?.(pane.paneId, clamped);
      }
      if (host.configurePane) {
        host.configurePane({
          mode: "patch",
          config: { zoomFactor: clamped },
        });
      } else {
        const persisted = workspace.getState().panes[pane.paneId]?.config?.zoomFactor;
        if (persisted !== clamped) {
          workspace.getState().configurePane(pane.paneId, {
            mode: "patch",
            config: { zoomFactor: clamped },
          });
        }
      }
    },
    [api, host, pane.paneId, workspace],
  );

  const triggerZoomAction = useCallback(
    (action: BrowserZoomAction) => {
      applyZoom(stepBrowserZoom(zoomFactorRef.current, action));
    },
    [applyZoom],
  );

  // Listen for live config/bindings updates without remounting.
  useEffect(() => {
    return host.onConfigChange<BrowserConfig>(({ config, bindings: nextBindings }) => {
      const nb = nextBindings as { url?: string; tunnelId?: string };
      setBindings(nb);
      if (config.zoomFactor !== undefined) {
        const nextZ = clampBrowserZoom(config.zoomFactor);
        if (nextZ !== zoomFactorRef.current) {
          zoomFactorRef.current = nextZ;
          setZoomFactor(nextZ);
          void api.browserSetZoom?.(pane.paneId, nextZ);
        }
      }
    });
  }, [api, host, pane.paneId]);

  // Track pane visibility (hidden when another pane is zoomed, narrow switcher hides it, or overflow menu opens).
  useEffect(() => {
    return host.onVisibilityChange((v) => setVisible(v));
  }, [host]);

  // Subscribe to read-only hub tunnel metadata when viewing a tunnel POC.
  useEffect(() => {
    if (!effectiveTunnelId) return;
    return host.hub.subscribe({ kind: "tunnels.detail", tunnelId: effectiveTunnelId }, (snap) => {
      setTunnelSnap(snap);
    });
  }, [effectiveTunnelId, host]);

  // Subscribe to Main `BrowserEvent` updates and Main-intercepted zoom shortcuts.
  useEffect(() => {
    if (!api.onBrowserEvent) return;
    return api.onBrowserEvent((ev) => {
      if (ev.type === "state" && ev.state.paneId === pane.paneId) {
        stateSeenRef.current = true;
        setBrowserState(ev.state);
        if (!addressFocusedRef.current && ev.state.url) {
          setAddressDraft(formatQuietBrowserUrl(ev.state.url).displayUrl);
        }
        const nextZoom = clampBrowserZoom(ev.state.zoomFactor);
        if (nextZoom !== zoomFactorRef.current) {
          applyZoom(nextZoom, { fromNative: true });
        }
      } else if (ev.type === "focus_address" && ev.paneId === pane.paneId) {
        // ⌘L in the page: Main gave the host keyboard focus; onFocus selects the text.
        // The find field may be in its place.
        flushSync(() => find?.close());
        addressInputRef.current?.focus();
      } else if (ev.type === "destroyed" && ev.evicted && ev.paneId === pane.paneId) {
        setMountSeq((n) => n + 1);
      } else if (ev.type === "zoom_shortcut") {
        if (isBrowserPaneZoomTarget(pane.paneId, host.focused)) {
          triggerZoomAction(ev.action);
        }
      }
    });
  }, [api, applyZoom, find, host, pane.paneId, triggerZoomAction]);

  // Renderer keyboard fallback for non-Electron environments (browser lab / unit tests).
  // In Electron, Main intercepts `before-input-event` with `preventDefault()` so this does not double-fire.
  useEffect(() => {
    const isMac = isMacRenderer();
    const onKeyDown = (e: KeyboardEvent) => {
      const action = matchBrowserZoomShortcut(
        {
          key: e.key,
          code: e.code,
          meta: e.metaKey,
          control: e.ctrlKey,
          shift: e.shiftKey,
          alt: e.altKey,
        },
        isMac,
      );
      if (!action) return;
      if (!isBrowserPaneZoomTarget(pane.paneId, host.focused)) return;
      e.preventDefault();
      if (action !== "reset" || !e.repeat) {
        triggerZoomAction(action);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [host, pane.paneId, triggerZoomAction]);

  // Compute current DIP bounds of the viewport slot.
  const measureBounds = useCallback((): BrowserBounds => {
    const el = viewportRef.current;
    if (!el) return { x: 0, y: 0, width: 0, height: 0 };
    return nativeSlotBounds(el.getBoundingClientRect());
  }, []);

  // Mount the Main-managed WebContentsView and destroy it on unmount.
  useEffect(() => {
    if (!api.browserMount) return;
    let alive = true;
    const bounds = measureBounds();
    lastBoundsRef.current = bounds;
    mountedRef.current = true;
    stateSeenRef.current = false;
    // A remount after an eviction reopens the page the pane last showed.
    const lastUrl = bindings.tunnelId ? undefined : browserState?.url;
    void api
      .browserMount(pane.paneId, {
        url: lastUrl || (refused ? undefined : bindings.url),
        tunnelId: bindings.tunnelId,
        zoomFactor,
        bounds,
        visible: shouldShowNative,
        ...(overlay ? { overlay: true } : {}),
      })
      .then((res) => {
        if (!alive) return;
        if (res.ok) {
          // Events and this reply can arrive in either order; an event is never older.
          if (stateSeenRef.current) return;
          setBrowserState(res.value);
          if (res.value.url) {
            setAddressDraft(formatQuietBrowserUrl(res.value.url).displayUrl);
          }
        } else {
          setLocalBlocked({ reason: res.error, url: bindings.url ?? "" });
        }
      });

    return () => {
      alive = false;
      mountedRef.current = false;
      api.browserDestroy?.(pane.paneId);
    };
    // Mount once per paneId (and again after an eviction); subsequent target/zoom updates use navigate/setZoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pane.paneId, mountSeq]);

  // Navigate when bindings change after initial mount.
  const prevTargetRef = useRef<{ url?: string; tunnelId?: string }>(initialBindings);
  useEffect(() => {
    if (!mountedRef.current || !api.browserNavigate) return;
    const prev = prevTargetRef.current;
    if (prev.url === bindings.url && prev.tunnelId === bindings.tunnelId) return;
    prevTargetRef.current = bindings;
    if ((bindings.url && !refused) || bindings.tunnelId) {
      void api.browserNavigate(pane.paneId, { url: bindings.url, tunnelId: bindings.tunnelId });
    }
  }, [api, bindings, pane.paneId, refused]);

  // Push bounds & visibility updates to Main whenever layout changes.
  // Hide synchronously before paint (`useLayoutEffect`) so an inactive tab's native
  // `WebContentsView` can never linger over the newly selected tab; when transitioning
  // hidden -> visible, wait for the active tab's DOM frame to paint before re-attaching
  // the native view so it never flashes over the previous tab's compositor frame.
  useLayoutEffect(() => {
    if (!api.browserSetBounds) return;
    const prevVisible = wasVisibleRef.current;
    wasVisibleRef.current = shouldShowNative;

    if (!shouldShowNative) {
      const zero: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
      lastBoundsRef.current = zero;
      api.browserSetBounds(pane.paneId, zero, false);
      return;
    }

    const sync = (force = false) => {
      const next = measureBounds();
      if (!force && boundsEqual(lastBoundsRef.current, next)) return;
      lastBoundsRef.current = next;
      api.browserSetBounds?.(pane.paneId, next, true);
    };

    let raf1 = 0;
    let raf2 = 0;
    if (!prevVisible) {
      // Wait for Chromium to commit and paint the active tab before attaching the native view.
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => sync(true));
      });
    } else {
      sync(true);
      raf1 = requestAnimationFrame(() => sync(false));
    }

    const el = viewportRef.current;
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(() => sync(false)) : null;
    if (ro && el) ro.observe(el);
    const onWin = () => sync(false);
    window.addEventListener("resize", onWin);
    window.addEventListener("axe:canvas-bounds", onWin);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro?.disconnect();
      window.removeEventListener("resize", onWin);
      window.removeEventListener("axe:canvas-bounds", onWin);
    };
  }, [api, measureBounds, pane.paneId, shouldShowNative]);

  const currentUrl = (refused ? null : browserState?.url) || bindings.url || "";
  const quietUrl = useMemo(() => formatQuietBrowserUrl(currentUrl), [currentUrl]);
  const activeServerOrigin = conn.serverUrl || (conn.host ? `http://${conn.host}` : "");
  const isControlPlane = !effectiveTunnelId && !!activeServerOrigin && isControlPlaneUrl(currentUrl, activeServerOrigin);
  const controlPlaneAuth = isControlPlane ? browserState?.controlPlaneAuth ?? null : null;
  const showControlPlaneAuthBar =
    isControlPlane &&
    (controlPlaneAuth?.status === "signed_out" ||
      controlPlaneAuth?.status === "error" ||
      browserState?.title === "axe: sign in");

  const headerBadge = useMemo<PaneBadge | undefined>(() => {
    if (isTunnelExpiredOrClosed) {
      return { text: tunnel?.state === "closed" ? "Closed" : "Expired", tone: "warning" };
    }
    if (browserState?.error) {
      return { text: "Error", tone: "danger" };
    }
    if (effectiveTunnelId) {
      return { text: tunnel?.visibility === "public" ? "POC · Public" : "POC", tone: "info" };
    }
    if (isControlPlane) {
      return { text: "Control Plane", tone: "info" };
    }
    return undefined;
  }, [browserState?.error, effectiveTunnelId, isControlPlane, isTunnelExpiredOrClosed, tunnel?.state, tunnel?.visibility]);

  // Update pane title, badge, and readiness in the host box (for switcher pills, aria-label, RC).
  useEffect(() => {
    if (isTunnelExpiredOrClosed) {
      const label = tunnel?.name || effectiveTunnelId || "Tunnel POC";
      host.setTitle(label, headerBadge);
      host.setReadiness("stale", "Tunnel is no longer open");
      return;
    }
    if (browserState?.error) {
      host.setTitle(browserState.title || browserState.url || "Browser", headerBadge);
      host.setReadiness("error", browserState.error.description);
      return;
    }
    const pageTitle =
      browserState?.title ||
      tunnel?.name ||
      browserState?.url ||
      bindings.url ||
      (effectiveTunnelId ? `Tunnel ${effectiveTunnelId}` : "Browser");
    host.setTitle(pageTitle, headerBadge);
    if (refused) {
      host.setReadiness("error", refused);
      return;
    }
    // No state yet: Main has not answered the mount.
    const opening = !browserState && !localBlocked && !!api.browserMount && !!(bindings.url || bindings.tunnelId);
    host.setReadiness(opening || browserState?.loading ? "loading" : "ready");
  }, [api, bindings.tunnelId, bindings.url, localBlocked, browserState, effectiveTunnelId, headerBadge, host, isTunnelExpiredOrClosed, refused, tunnel]);
  const mainBlocked = browserState?.blocked && browserState.blocked.at !== dismissedAt ? browserState.blocked : null;
  const blocked = refused ? null : (localBlocked ?? mainBlocked);
  const pageTitle = browserState?.title || tunnel?.name || "";
  const addressTooltip = pageTitle && quietUrl.displayUrl
    ? `${pageTitle} — ${quietUrl.displayUrl}`
    : quietUrl.displayUrl || (effectiveTunnelId ? `tunnel:${effectiveTunnelId}` : "Address");

  const submitAddress = (e: FormEvent) => {
    e.preventDefault();
    setLocalBlocked(null);
    const raw = addressDraft.trim();
    if (!raw) return;
    const checked = validateBrowserUrl(raw);
    if (!checked.ok) {
      setLocalBlocked({ reason: checked.reason, url: raw });
      return;
    }
    prevTargetRef.current = { url: checked.url };
    setBindings({ url: checked.url });
    void api.browserNavigate?.(pane.paneId, { url: checked.url });
    workspace.getState().configurePane(pane.paneId, {
      mode: "replace",
      bindings: { url: checked.url },
    });
    addressInputRef.current?.blur();
    // As in a web browser, typing goes to the page it navigated to.
    void api.browserAction?.(pane.paneId, "focus");
  };

  const handleAddressKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setLocalBlocked(null);
      setAddressDraft(quietUrl.displayUrl || (effectiveTunnelId ? `tunnel:${effectiveTunnelId}` : ""));
      addressInputRef.current?.blur();
      // Escape returns keyboard focus to the page (⌘L's way back).
      void api.browserAction?.(pane.paneId, "focus");
    }
  };

  const openExternal = () => {
    const target = currentUrl || (effectiveTunnelId ? undefined : bindings.url);
    if (target) {
      // Refused: the dispatcher says why, with Copy link.
      if (links) void links.openLink(target, { altKey: true });
      else void api.openExternal(target);
    } else if (effectiveTunnelId) {
      void api.openPortal(`tunnel:${effectiveTunnelId}`);
    }
  };

  const retryLoad = () => {
    setLocalBlocked(null);
    if (bindings.tunnelId && !currentUrl) {
      void api.browserNavigate?.(pane.paneId, { tunnelId: bindings.tunnelId });
    } else if (currentUrl) {
      void api.browserNavigate?.(pane.paneId, { url: currentUrl });
    } else {
      void api.browserAction?.(pane.paneId, "reload");
    }
  };

  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const copyButton = (url: string, className: string) => (
    <button data-command="clipboard.copy"
      data-control="browser-copy-link"
      type="button"
      className={className}
      onClick={() => void api.copyText(url).then((res) => res.ok && setCopiedUrl(url))}
    >
      {copiedUrl === url ? "Copied" : "Copy link"}
    </button>
  );

  const remaining = formatRemaining(tunnel?.expires_at);

  const headerPrimary = (
    <div className={styles.headerControls} role="toolbar" aria-label="Browser navigation">
      <div className={styles.navGroup}>
        <button data-command="pane.navigate"
          data-control="browser-back"
          type="button"
          className={styles.navBtn}
          aria-label="Back"
          title="Back"
          disabled={!browserState?.canGoBack}
          onClick={() => void api.browserAction?.(pane.paneId, "back")}
        >
          <BackIcon className={styles.navIcon} />
        </button>
        <button data-command="pane.navigate"
          data-control="browser-forward"
          type="button"
          className={styles.navBtn}
          aria-label="Forward"
          title="Forward"
          disabled={!browserState?.canGoForward}
          onClick={() => void api.browserAction?.(pane.paneId, "forward")}
        >
          <ForwardIcon className={styles.navIcon} />
        </button>
        <button data-command="pane.navigate"
          data-control="browser-reload"
          type="button"
          className={styles.navBtn}
          aria-label={browserState?.loading ? "Stop loading" : "Reload"}
          title={browserState?.loading ? "Stop" : "Reload"}
          onClick={() => void api.browserAction?.(pane.paneId, browserState?.loading ? "stop" : "reload")}
        >
          {browserState?.loading ? (
            <CloseIcon className={styles.navIcon} />
          ) : (
            <ReloadIcon className={styles.navIcon} />
          )}
        </button>
      </div>

      <form data-command="pane.navigate" className={styles.addressForm} onSubmit={submitAddress}>
        <div
          className={styles.addressField}
          data-focused={addressFocused ? "" : undefined}
          title={addressTooltip}
        >
          <input data-command="pane.navigate"
            data-control="browser-address"
            ref={addressInputRef}
            type="text"
            className={styles.addressInput}
            aria-label="Address"
            value={addressDraft}
            onFocus={() => {
              addressFocusedRef.current = true;
              setAddressFocused(true);
              const nextDraft = quietUrl.displayUrl || addressDraft;
              setAddressDraft(nextDraft);
              setAddressFocusSeq((n) => n + 1);
            }}
            onBlur={() => {
              addressFocusedRef.current = false;
              setAddressFocused(false);
              setAddressDraft(quietUrl.displayUrl || (effectiveTunnelId ? `tunnel:${effectiveTunnelId}` : ""));
            }}
            // A right-click into the unfocused address selects all of it, as a web browser does: its menu copies it whole.
            onMouseDown={(e) => {
              if (e.button === 2) selectAllRef.current = document.activeElement !== e.currentTarget;
            }}
            onContextMenu={(e) => {
              if (selectAllRef.current) e.currentTarget.select();
              selectAllRef.current = false;
            }}
            onChange={(e) => setAddressDraft(e.target.value)}
            onKeyDown={handleAddressKeyDown}
            spellCheck={false}
          />
          {!addressFocused && (
            <div
              className={styles.addressDisplay}
              aria-hidden="true"
              data-testid={`browser-address-display-${pane.paneId}`}
            >
              {quietUrl.scheme === "https" && (
                <span className={styles.schemeIcon} data-scheme="https" title="HTTPS">
                  <HttpsIcon className={styles.schemeGlyph} />
                </span>
              )}
              {quietUrl.scheme === "http" && (
                <span className={styles.schemeIcon} data-scheme="http" title="HTTP (not encrypted)">
                  <HttpIcon className={styles.schemeGlyph} />
                </span>
              )}
              <span className={styles.urlHost} data-testid={`browser-url-host-${pane.paneId}`}>
                {quietUrl.host || (effectiveTunnelId ? `t-${effectiveTunnelId}` : "Enter URL")}
              </span>
              {quietUrl.path && (
                <span className={styles.urlPath} data-testid={`browser-url-path-${pane.paneId}`}>
                  {quietUrl.path}
                </span>
              )}
            </div>
          )}
        </div>
      </form>

      {headerBadge && (
        <span className={styles.headerBadge}>
          <StateBadge tone={badgeToTone(headerBadge.tone)}>{headerBadge.text}</StateBadge>
        </span>
      )}
    </div>
  );

  const headerExtraActions = (
    <button data-command="app.leave"
      data-control="browser-open-external"
      type="button"
      className={styles.navBtn}
      aria-label="Open in Browser"
      title="Open in system browser"
      onClick={openExternal}
    >
      <ExternalOpenIcon className={styles.navIcon} />
    </button>
  );

  return (
    <div
      className={styles.root}
      data-testid={`browser-pane-${pane.paneId}`}
      data-zoom-factor={zoomFactor}
      data-overlay={overlay ? "" : undefined}
    >
      <PaneHeaderSlot primary={headerPrimary} extraActions={headerExtraActions} />

      {effectiveTunnelId && (
        <div className={styles.tunnelBar} data-testid={`browser-tunnel-meta-${pane.paneId}`}>
          <span className={styles.tunnelBadge} data-state={tunnel?.state ?? "unknown"}>
            {tunnel?.state ?? (activeTunnelSnap?.status === "loading" ? "Loading" : "Tunnel")}
          </span>
          <span className={styles.tunnelMeta}>
            t-{effectiveTunnelId}
            {tunnel?.node ? ` · ${tunnel.node}` : ""}
            {tunnel?.target ? ` → ${tunnel.target}` : ""}
            {tunnel?.visibility ? ` · ${tunnel.visibility}` : ""}
            {remaining ? ` · ${remaining}` : ""}
          </span>
        </div>
      )}

      {showControlPlaneAuthBar && (
        <div
          className={styles.authBar}
          role="status"
          data-tone={controlPlaneAuth?.status === "error" ? "error" : "info"}
          data-testid={`browser-auth-${pane.paneId}`}
        >
          <span className={styles.authText}>
            {controlPlaneAuth?.status === "error"
              ? controlPlaneAuth.error || "Could not sign in to Control Plane with the active profile."
              : "Control Plane is signed out."}
          </span>
          <button data-command="pane.signIn"
            type="button"
            className={styles.authBtn}
            onClick={() => void api.browserAction?.(pane.paneId, "authenticate")}
            data-testid={`browser-auth-btn-${pane.paneId}`}
          >
            {controlPlaneAuth?.status === "error" ? "Retry sign-in" : "Sign in with profile"}
          </button>
        </div>
      )}

      {blocked && (
        <div className={styles.blockedBar} role="status" data-testid={`browser-blocked-${pane.paneId}`}>
          <span className={styles.blockedText}>{blocked.reason}</span>
          {blocked.url && copyButton(blocked.url, styles.authBtn)}
          <button data-command="pane.press"
            type="button"
            className={styles.dismissBtn}
            aria-label="Dismiss notice"
            onClick={() => {
              setLocalBlocked(null);
              if (mainBlocked) setDismissedAt(mainBlocked.at);
            }}
          >
            ×
          </button>
        </div>
      )}

      <div className={styles.progressTrack} aria-hidden={!browserState?.loading}>
        {browserState?.loading && <div className={styles.progressBar} />}
      </div>

      <div ref={viewportRef} className={styles.viewport} data-testid={`browser-viewport-${pane.paneId}`}>
        {isTunnelExpiredOrClosed ? (
          <div className={styles.stateCard} role="status" data-testid={`browser-expired-${pane.paneId}`}>
            <h3 className={styles.stateTitle}>
              {tunnel?.state === "closed" ? "Tunnel closed" : "Tunnel expired"}
            </h3>
            <p className={styles.stateDesc}>
              Hosted POC <code>t-{effectiveTunnelId}</code> is no longer open. Read-only view — reopen or recreate the tunnel from the node/CLI if needed.
            </p>
            <div className={styles.stateActions}>
              <button data-command="app.leave" type="button" className={styles.stateBtn} onClick={openExternal}>
                Open in Browser ↗
              </button>
            </div>
          </div>
        ) : refused ? (
          <div className={styles.stateCard} role="alert" data-testid={`browser-refused-${pane.paneId}`}>
            <h3 className={styles.stateTitle}>Axe cannot open this link</h3>
            <p className={styles.stateDesc}>{refused}</p>
            <div className={styles.stateActions}>{copyButton(bindings.url!, styles.stateBtn)}</div>
          </div>
        ) : browserState?.error ? (
          <div className={styles.stateCard} role="alert" data-testid={`browser-error-${pane.paneId}`}>
            <h3 className={styles.stateTitle}>Unable to load page</h3>
            <p className={styles.stateDesc}>
              {browserState.error.description}
            </p>
            <p className={`${styles.stateDesc} ${styles.stateUrl}`}>{browserState.error.url}</p>
            <div className={styles.stateActions}>
              <button data-command="pane.press" type="button" className={styles.stateBtn} onClick={retryLoad}>
                Retry
              </button>
              {copyButton(browserState.error.url, styles.stateBtn)}
              <button data-command="app.leave" type="button" className={styles.stateBtn} onClick={openExternal}>
                Open in Browser ↗
              </button>
            </div>
          </div>
        ) : !api.browserMount ? (
          <div className={styles.fallbackPreview} data-testid={`browser-fallback-${pane.paneId}`}>
            <span>Isolated Electron WebContentsView host</span>
            <span className={styles.fallbackUrl}>{currentUrl || (effectiveTunnelId ? `tunnel:${effectiveTunnelId}` : "")}</span>
            <button data-command="app.leave" type="button" className={styles.stateBtn} onClick={openExternal}>
              Open in Browser ↗
            </button>
          </div>
        ) : (
          <div className={styles.pausedNote} aria-hidden="true">
            {browserState?.attached ? "" : "Browser view paused while overlay is active"}
          </div>
        )}
      </div>
    </div>
  );
}
