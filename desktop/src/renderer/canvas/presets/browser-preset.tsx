/**
 * Bundled `axe.browser` canvas preset (Phase 2 — `axe-desktop-canvas-v1.md` §4, §8 D2/D5).
 *
 * Renders trusted navigation chrome and read-only hub tunnel metadata in the
 * renderer, while Main manages the isolated `WebContentsView` on the profile's
 * `persist:axe-browser-<profile>` session partition (zero hub/privileged IPC in
 * the external web page).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { TunnelsDetailSnapshot } from "@axe-os/data-hub";
import {
  clampBrowserZoom,
  extractTunnelIdFromUrl,
  validateBrowserUrl,
  type BrowserBounds,
  type BrowserPaneState,
} from "../../../shared/browser";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useConnection } from "../../use-connection";
import { useWorkspaceStore } from "../../workspace-store";
import styles from "./browser-preset.module.css";

type BrowserConfig = {
  zoomFactor?: number;
};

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

export function BrowserPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const conn = useConnection();
  const workspace = useWorkspaceStore();

  const initialBindings = pane.bindings as { url?: string; tunnelId?: string };
  const initialConfig = pane.config as BrowserConfig;

  const [bindings, setBindings] = useState<{ url?: string; tunnelId?: string }>(initialBindings);
  const [zoomFactor, setZoomFactor] = useState<number>(() => clampBrowserZoom(initialConfig.zoomFactor ?? 1));
  const [browserState, setBrowserState] = useState<BrowserPaneState | null>(null);
  const [addressDraft, setAddressDraft] = useState<string>(initialBindings.url ?? (initialBindings.tunnelId ? `tunnel:${initialBindings.tunnelId}` : ""));
  const addressFocusedRef = useRef(false);
  const [localBlocked, setLocalBlocked] = useState<string | null>(null);
  const [tunnelSnap, setTunnelSnap] = useState<TunnelsDetailSnapshot | null>(null);
  const [visible, setVisible] = useState<boolean>(host.visible);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef<BrowserBounds | null>(null);
  const mountedRef = useRef(false);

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
  const shouldShowNative = visible && !hasError && !isTunnelExpiredOrClosed;

  // Listen for live config/bindings updates without remounting.
  useEffect(() => {
    return host.onConfigChange<BrowserConfig>(({ config, bindings: nextBindings }) => {
      const nb = nextBindings as { url?: string; tunnelId?: string };
      setBindings(nb);
      if (config.zoomFactor !== undefined) {
        const nextZ = clampBrowserZoom(config.zoomFactor);
        setZoomFactor(nextZ);
        void api.browserSetZoom?.(pane.paneId, nextZ);
      }
    });
  }, [api, host, pane.paneId]);

  // Track pane visibility (hidden when another pane is zoomed or narrow switcher hides it).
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

  // Subscribe to Main `BrowserEvent` updates for this pane.
  useEffect(() => {
    if (!api.onBrowserEvent) return;
    return api.onBrowserEvent((ev) => {
      if (ev.type === "state" && ev.state.paneId === pane.paneId) {
        setBrowserState(ev.state);
        if (!addressFocusedRef.current && ev.state.url) {
          setAddressDraft(ev.state.url);
        }
      }
    });
  }, [api, pane.paneId]);

  // Compute current DIP bounds of the viewport slot.
  const measureBounds = useCallback((): BrowserBounds => {
    const el = viewportRef.current;
    if (!el) return { x: 0, y: 0, width: 0, height: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.max(0, Math.round(r.left)),
      y: Math.max(0, Math.round(r.top)),
      width: Math.max(0, Math.round(r.width)),
      height: Math.max(0, Math.round(r.height)),
    };
  }, []);

  // Mount the Main-managed WebContentsView and destroy it on unmount.
  useEffect(() => {
    if (!api.browserMount) return;
    let alive = true;
    const bounds = measureBounds();
    lastBoundsRef.current = bounds;
    mountedRef.current = true;
    void api
      .browserMount(pane.paneId, {
        url: bindings.url,
        tunnelId: bindings.tunnelId,
        zoomFactor,
        bounds,
        visible: shouldShowNative,
      })
      .then((res) => {
        if (!alive) return;
        if (res.ok) {
          setBrowserState(res.value);
          if (res.value.url) setAddressDraft(res.value.url);
        } else {
          setLocalBlocked(res.error);
        }
      });

    return () => {
      alive = false;
      mountedRef.current = false;
      api.browserDestroy?.(pane.paneId);
    };
    // Mount once per paneId; subsequent target/zoom updates use navigate/setZoom.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pane.paneId]);

  // Navigate when bindings change after initial mount.
  const prevTargetRef = useRef<{ url?: string; tunnelId?: string }>(initialBindings);
  useEffect(() => {
    if (!mountedRef.current || !api.browserNavigate) return;
    const prev = prevTargetRef.current;
    if (prev.url === bindings.url && prev.tunnelId === bindings.tunnelId) return;
    prevTargetRef.current = bindings;
    if (bindings.url || bindings.tunnelId) {
      void api.browserNavigate(pane.paneId, { url: bindings.url, tunnelId: bindings.tunnelId });
    }
  }, [api, bindings, pane.paneId]);

  // Push bounds & visibility updates to Main whenever layout changes.
  useEffect(() => {
    if (!api.browserSetBounds) return;
    const sync = (force = false) => {
      const next = measureBounds();
      if (!force && boundsEqual(lastBoundsRef.current, next)) return;
      lastBoundsRef.current = next;
      api.browserSetBounds?.(pane.paneId, next, shouldShowNative);
    };
    sync(true);

    const el = viewportRef.current;
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(() => sync(false)) : null;
    if (ro && el) ro.observe(el);
    const onWin = () => sync(false);
    window.addEventListener("resize", onWin);
    window.addEventListener("axe:canvas-bounds", onWin);
    const raf = requestAnimationFrame(() => sync(false));
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onWin);
      window.removeEventListener("axe:canvas-bounds", onWin);
    };
  }, [api, measureBounds, pane.paneId, shouldShowNative]);

  // Update pane title, badge, and readiness in the host box.
  useEffect(() => {
    if (isTunnelExpiredOrClosed) {
      const label = tunnel?.name || effectiveTunnelId || "Tunnel POC";
      host.setTitle(label, { text: tunnel?.state === "closed" ? "Closed" : "Expired", tone: "warning" });
      host.setReadiness("stale", "Tunnel is no longer open");
      return;
    }
    if (browserState?.error) {
      host.setTitle(browserState.title || browserState.url || "Browser", { text: "Error", tone: "danger" });
      host.setReadiness("error", browserState.error.description);
      return;
    }
    const pageTitle = browserState?.title || tunnel?.name || browserState?.url || bindings.url || (effectiveTunnelId ? `Tunnel ${effectiveTunnelId}` : "Browser");
    const badge = effectiveTunnelId
      ? { text: tunnel?.visibility === "public" ? "POC · Public" : "POC", tone: "info" as const }
      : undefined;
    host.setTitle(pageTitle, badge);
    host.setReadiness(browserState?.loading ? "loading" : "ready");
  }, [bindings.url, browserState, effectiveTunnelId, host, isTunnelExpiredOrClosed, tunnel]);

  const currentUrl = browserState?.url || bindings.url || "";
  const blockedMessage = localBlocked ?? browserState?.blocked?.reason ?? null;

  const submitAddress = (e: FormEvent) => {
    e.preventDefault();
    setLocalBlocked(null);
    const raw = addressDraft.trim();
    if (!raw) return;
    const checked = validateBrowserUrl(raw);
    if (!checked.ok) {
      setLocalBlocked(checked.reason);
      return;
    }
    void api.browserNavigate?.(pane.paneId, { url: checked.url });
    workspace.getState().configurePane(pane.paneId, {
      mode: "replace",
      bindings: { url: checked.url },
    });
  };

  const applyZoom = (next: number) => {
    const clamped = clampBrowserZoom(next);
    setZoomFactor(clamped);
    void api.browserSetZoom?.(pane.paneId, clamped);
    workspace.getState().configurePane(pane.paneId, {
      mode: "patch",
      config: { zoomFactor: clamped },
    });
  };

  const openExternal = () => {
    const target = currentUrl || (effectiveTunnelId ? undefined : bindings.url);
    if (target) {
      void api.openExternal(target);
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

  const remaining = formatRemaining(tunnel?.expires_at);

  return (
    <div className={styles.root} data-testid={`browser-pane-${pane.paneId}`}>
      <div className={styles.toolbar} role="toolbar" aria-label="Browser navigation">
        <div className={styles.navGroup}>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Back"
            title="Back"
            disabled={!browserState?.canGoBack}
            onClick={() => void api.browserAction?.(pane.paneId, "back")}
          >
            ←
          </button>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Forward"
            title="Forward"
            disabled={!browserState?.canGoForward}
            onClick={() => void api.browserAction?.(pane.paneId, "forward")}
          >
            →
          </button>
          <button
            type="button"
            className={styles.navBtn}
            aria-label={browserState?.loading ? "Stop loading" : "Reload"}
            title={browserState?.loading ? "Stop" : "Reload"}
            onClick={() => void api.browserAction?.(pane.paneId, browserState?.loading ? "stop" : "reload")}
          >
            {browserState?.loading ? "×" : "↻"}
          </button>
        </div>

        <form className={styles.addressForm} onSubmit={submitAddress}>
          <input
            type="text"
            className={styles.addressInput}
            aria-label="Address"
            value={addressDraft}
            onFocus={() => {
              addressFocusedRef.current = true;
            }}
            onBlur={() => {
              addressFocusedRef.current = false;
            }}
            onChange={(e) => setAddressDraft(e.target.value)}
            spellCheck={false}
          />
        </form>

        <div className={styles.zoomGroup}>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Zoom out"
            title="Zoom out"
            disabled={zoomFactor <= 0.5}
            onClick={() => applyZoom(zoomFactor - 0.1)}
          >
            −
          </button>
          <span className={styles.zoomLabel} data-testid={`browser-zoom-${pane.paneId}`}>
            {Math.round(zoomFactor * 100)}%
          </span>
          <button
            type="button"
            className={styles.navBtn}
            aria-label="Zoom in"
            title="Zoom in"
            disabled={zoomFactor >= 2.0}
            onClick={() => applyZoom(zoomFactor + 0.1)}
          >
            +
          </button>
        </div>

        <button
          type="button"
          className={styles.navBtn}
          aria-label="Open in Browser"
          title="Open in system browser"
          onClick={openExternal}
        >
          ↗
        </button>
      </div>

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

      {blockedMessage && (
        <div className={styles.blockedBar} role="status" data-testid={`browser-blocked-${pane.paneId}`}>
          <span>{blockedMessage}</span>
          <button
            type="button"
            className={styles.dismissBtn}
            aria-label="Dismiss notice"
            onClick={() => setLocalBlocked(null)}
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
              <button type="button" className={styles.stateBtn} onClick={openExternal}>
                Open in Browser ↗
              </button>
            </div>
          </div>
        ) : browserState?.error ? (
          <div className={styles.stateCard} role="alert" data-testid={`browser-error-${pane.paneId}`}>
            <h3 className={styles.stateTitle}>Unable to load page</h3>
            <p className={styles.stateDesc}>
              {browserState.error.description} ({browserState.error.url})
            </p>
            <div className={styles.stateActions}>
              <button type="button" className={styles.stateBtn} onClick={retryLoad}>
                Retry
              </button>
              <button type="button" className={styles.stateBtn} onClick={openExternal}>
                Open in Browser ↗
              </button>
            </div>
          </div>
        ) : !api.browserMount ? (
          <div className={styles.fallbackPreview} data-testid={`browser-fallback-${pane.paneId}`}>
            <span>Isolated Electron WebContentsView host</span>
            <span className={styles.fallbackUrl}>{currentUrl || (effectiveTunnelId ? `tunnel:${effectiveTunnelId}` : "")}</span>
            <button type="button" className={styles.stateBtn} onClick={openExternal}>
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
