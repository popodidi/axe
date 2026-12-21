/**
 * Renderer host for Tier-2 agent-generated canvas components (Phase 3 —
 * `axe-desktop-canvas-v1.md` §4, §8 D3).
 *
 * Mounts the verified immutable bundle in a Main-managed isolated
 * `WebContentsView` with a host-authorized `MessagePort` Shared Data Hub
 * bridge, syncs DIP bounds/visibility, delivers live config updates without
 * remounting, and renders a calm recovery view if the sandbox process crashes
 * or fails to load.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import type { ComponentBounds, ComponentPaneState } from "../../../shared/component-sandbox";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import styles from "./generated-component-pane.module.css";

function boundsEqual(a: ComponentBounds | null, b: ComponentBounds): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function GeneratedComponentPane({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const registered = workspace.getState().registry.get(pane.componentId);
  const manifest = registered?.manifest;

  const [compState, setCompState] = useState<ComponentPaneState | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [mountSeq, setMountSeq] = useState(0);
  const [visible, setVisible] = useState<boolean>(host.visible);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef<ComponentBounds | null>(null);
  const mountedRef = useRef(false);
  const wasVisibleRef = useRef(host.visible);

  const measureBounds = useCallback((): ComponentBounds => {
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

  const missingManifestError = !manifest ? `Manifest for component ${pane.componentId} is not registered.` : null;
  const effectiveError = missingManifestError ?? mountError ?? compState?.error ?? null;
  const hasError = !!effectiveError || compState?.status === "error" || compState?.status === "crashed";
  const shouldShowNative = visible && !hasError;

  // Forward live config/bindings updates without remounting.
  useEffect(() => {
    return host.onConfigChange(({ configRev, config, bindings }) => {
      api.componentUpdateConfig?.(pane.paneId, { configRev, config, bindings });
    });
  }, [api, host, pane.paneId]);

  // Forward visibility & focus changes to Main so hidden panes pause hub subs.
  useEffect(() => {
    return host.onVisibilityChange((v) => {
      setVisible(v);
      api.componentUpdateEnv?.(pane.paneId, { visible: v });
    });
  }, [api, host, pane.paneId]);

  useEffect(() => {
    if (!host.onFocusChange) return;
    return host.onFocusChange((f) => {
      api.componentUpdateEnv?.(pane.paneId, { focused: f });
    });
  }, [api, host, pane.paneId]);

  useEffect(() => {
    api.componentUpdateEnv?.(pane.paneId, { theme: host.theme, reducedMotion: host.reducedMotion });
  }, [api, host.theme, host.reducedMotion, pane.paneId]);

  // Subscribe to Main `ComponentEvent` updates for this pane.
  useEffect(() => {
    if (!api.onComponentEvent) return;
    return api.onComponentEvent((ev) => {
      if (ev.type === "state" && ev.state.paneId === pane.paneId) {
        setCompState(ev.state);
        host.setReadiness(ev.state.readiness, ev.state.readinessDetail ?? ev.state.error ?? undefined);
        if (ev.state.title) {
          host.setTitle(ev.state.title, ev.state.badge);
        }
      } else if (ev.type === "open_resource" && ev.paneId === pane.paneId) {
        host.openResource(ev.ref);
      } else if (ev.type === "ui_state" && ev.paneId === pane.paneId) {
        host.setState(ev.uiState);
      } else if (ev.type === "focus" && ev.paneId === pane.paneId) {
        workspace.getState().focusPane(pane.paneId);
      } else if (ev.type === "destroyed" && ev.evicted && ev.paneId === pane.paneId) {
        // Main dropped the view (client reconnect): mount a fresh one.
        setCompState(null);
        setMountSeq((n) => n + 1);
      }
    });
  }, [api, host, pane.paneId, workspace]);

  // Mount / remount the isolated `WebContentsView` in Main.
  useEffect(() => {
    if (!manifest) {
      host.setReadiness("error", "Manifest not registered");
      return;
    }
    if (!api.componentMount) {
      // Browser-lab fallback where Electron Main is absent: show honest contract status.
      host.setTitle(manifest.title, { text: `Generated · v${manifest.version}`, tone: "info" });
      host.setReadiness("ready");
      return;
    }
    let alive = true;
    mountedRef.current = false;
    host.setReadiness("loading");
    host.setTitle(manifest.title, { text: `v${manifest.version}`, tone: "info" });

    const initialBounds = measureBounds();
    lastBoundsRef.current = initialBounds;
    const cfg = host.getConfig();

    void api
      .componentMount(pane.paneId, {
        manifest,
        configRev: cfg.configRev,
        config: cfg.config,
        bindings: cfg.bindings,
        uiState: host.getState<Record<string, unknown>>(),
        theme: host.theme,
        reducedMotion: host.reducedMotion,
        focused: host.focused,
        visible: host.visible,
        bounds: initialBounds,
      })
      .then((res) => {
        if (!alive) return;
        if (!res.ok) {
          setMountError(res.error);
          host.setReadiness("error", res.error);
          return;
        }
        mountedRef.current = true;
        setMountError(null);
        setCompState(res.value);
        const latestBounds = measureBounds();
        lastBoundsRef.current = latestBounds;
        api.componentSetBounds?.(pane.paneId, latestBounds, host.visible);
      });

    return () => {
      alive = false;
      mountedRef.current = false;
      api.componentDestroy?.(pane.paneId);
    };
    // Intentionally remount ONLY when paneId, manifest entry/version, or explicit reload changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pane.paneId, manifest?.id, manifest?.version, mountSeq]);

  // Keep native `WebContentsView` bounds synced on resize/scroll/layout changes.
  // Hide synchronously before paint; defer hidden -> visible re-attach until after paint.
  useLayoutEffect(() => {
    if (!api.componentSetBounds) return;
    const prevVisible = wasVisibleRef.current;
    wasVisibleRef.current = shouldShowNative;

    if (!shouldShowNative) {
      const zero: ComponentBounds = { x: 0, y: 0, width: 0, height: 0 };
      lastBoundsRef.current = zero;
      api.componentSetBounds(pane.paneId, zero, false);
      return;
    }

    const sync = () => {
      const b = measureBounds();
      if (!boundsEqual(lastBoundsRef.current, b)) {
        lastBoundsRef.current = b;
      }
      api.componentSetBounds?.(pane.paneId, b, true);
    };

    let raf1 = 0;
    let raf2 = 0;
    if (!prevVisible) {
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => sync());
      });
    } else {
      sync();
    }

    const el = viewportRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (el && ro) ro.observe(el);
    window.addEventListener("resize", sync);
    const id = window.setInterval(sync, 250);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      ro?.disconnect();
      window.removeEventListener("resize", sync);
      window.clearInterval(id);
    };
  }, [api, measureBounds, pane.paneId, shouldShowNative]);

  if (!api.componentMount) {
    return (
      <div className={styles.fallback} data-testid={`generated-component-fallback-${pane.paneId}`} role="status">
        <div className={styles.fallbackTitle}>{manifest?.title ?? pane.componentId}</div>
        <div className={styles.fallbackDetail}>
          Tier-2 generated component <code>{pane.componentId}@{pane.version}</code> (rev {pane.configRev}) — sandboxed WebContentsView runs in Electron.
        </div>
      </div>
    );
  }

  return (
    <div className={styles.root} data-testid={`generated-component-${pane.paneId}`} data-status={compState?.status ?? "loading"}>
      <div ref={viewportRef} className={styles.viewport} data-testid={`generated-viewport-${pane.paneId}`}>
        {hasError && (
          <div className={styles.fallback} data-testid={`generated-error-${pane.paneId}`} role="alert">
            <div className={styles.fallbackTitle}>
              {compState?.status === "crashed" ? "Component process stopped" : "Component error"}
            </div>
            <div className={styles.fallbackDetail}>{effectiveError ?? "Unable to render component."}</div>
            <button
              type="button"
              className={styles.reloadBtn}
              data-testid={`generated-reload-${pane.paneId}`}
              onClick={() => {
                setMountError(null);
                setCompState(null);
                setMountSeq((n) => n + 1);
              }}
            >
              Reload component
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
