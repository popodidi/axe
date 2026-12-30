/**
 * Renderer host for Tier-2 agent-generated canvas widgets (Phase 3 —
 * `axe-desktop-canvas-v1.md` §4, §8 D3).
 *
 * Mounts the verified immutable bundle in a Main-managed isolated
 * `WebContentsView` with a host-authorized `MessagePort` Shared Data Hub
 * bridge, syncs DIP bounds/visibility, delivers live config updates without
 * remounting, and renders a calm recovery view if the sandbox process crashes
 * or fails to load.
 *
 * Live dev: a new bundle (`entry.ref`) remounts the pane even at the same
 * semver. The header's Reload re-fetches the store manifest and remounts; when
 * the manifest doc moves past the mounted bundle, an "Update available" pill
 * offers the same reload instead of swapping the view mid-read.
 *
 * Removal: when the manifest doc leaves the store (`docs.list` on its path
 * comes back empty), the pane hides the view and shows a calm "removed"
 * state; the workspace then leaves the cached manifest out of what it saves,
 * so the next start prunes the pane and collapses its split.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@axe-os/ui";
import { nativeSlotBounds } from "../../../shared/browser";
import {
  isStoreManifestUpdate,
  storeManifestDocPath,
  type CanvasBoxHost,
  type PaneInstance,
} from "../../../shared/canvas/contract";
import type { WidgetBounds, WidgetPaneState } from "../../../shared/widget-sandbox";
import { useAxe } from "../../api";
import { useViewFind } from "../../find/find";
import { useWorkspaceStore } from "../../workspace-store";
import { noteChildViewFocus } from "../../key-scope";
import { PaneHeaderSlot } from "../pane-header-slot";
import { ReloadIcon } from "../pane-icons";
import styles from "./generated-widget-pane.module.css";

function boundsEqual(a: WidgetBounds | null, b: WidgetBounds): boolean {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** `overlay`: mounted in the Preview Modal, above the (hidden) canvas views. */
export function GeneratedWidgetPane({ pane, host, overlay = false }: { pane: PaneInstance; host: CanvasBoxHost; overlay?: boolean }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const registered = workspace.getState().registry.get(pane.widgetId);
  const manifest = registered?.manifest;
  const entryRef = manifest?.entry.kind === "blob" ? manifest.entry.ref : undefined;
  const manifestDocPath = storeManifestDocPath(pane.manifestRef);

  const [compState, setCompState] = useState<WidgetPaneState | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [mountSeq, setMountSeq] = useState(0);
  const [visible, setVisible] = useState<boolean>(host.visible);
  const [reloading, setReloading] = useState(false);
  const [storeDocContent, setStoreDocContent] = useState<string | undefined>(undefined);
  const [removed, setRemoved] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastBoundsRef = useRef<WidgetBounds | null>(null);
  const mountedRef = useRef(false);
  const wasVisibleRef = useRef(host.visible);

  const measureBounds = useCallback((): WidgetBounds => {
    const el = viewportRef.current;
    if (!el) return { x: 0, y: 0, width: 0, height: 0 };
    return nativeSlotBounds(el.getBoundingClientRect());
  }, []);

  const missingManifestError = !manifest ? `Manifest for widget ${pane.widgetId} is not registered.` : null;
  const effectiveError = missingManifestError ?? mountError ?? compState?.error ?? null;
  const hasError = !!effectiveError || compState?.status === "error" || compState?.status === "crashed";
  const shouldShowNative = visible && !hasError && !removed;
  useViewFind(pane.paneId, !hasError && !removed);

  // Watch the store manifest doc so the header can offer a newer bundle.
  useEffect(() => {
    if (!manifestDocPath) return;
    return host.hub.subscribe({ kind: "doc.detail", path: manifestDocPath }, (snap) => {
      if (snap.status === "ready" && snap.doc) setStoreDocContent(snap.doc.content);
    });
  }, [host, manifestDocPath]);
  const updateAvailable = !removed && !!manifest && isStoreManifestUpdate(manifest, storeDocContent);

  // Watch whether the manifest doc is still in the store (Topic::Docs refreshes it).
  useEffect(() => {
    if (!manifestDocPath) return;
    return host.hub.subscribe({ kind: "docs.list", prefix: manifestDocPath }, (snap) => {
      if (snap.status === "ready") setRemoved(!snap.docs.some((d) => d.path === manifestDocPath));
    });
  }, [host, manifestDocPath]);
  useEffect(() => {
    workspace.getState().setStoreWidgetRemoved(pane.widgetId, removed);
    if (removed) {
      host.setReadiness("stale", "Removed from the store");
      host.setTitle(manifest?.title ?? pane.widgetId, { text: "Removed", tone: "neutral" });
    } else if (manifest && mountedRef.current) {
      host.setReadiness("ready");
      host.setTitle(manifest.title, { text: `v${manifest.version}`, tone: "info" });
    }
  }, [host, manifest, pane.widgetId, removed, workspace]);

  // Re-fetch the store manifest (when the pane has one) and remount.
  const reload = useCallback(async () => {
    setReloading(true);
    setMountError(null);
    setCompState(null);
    try {
      if (pane.manifestRef && api.widgetLoadManifest) {
        const loaded = await api.widgetLoadManifest(pane.manifestRef);
        const ws = workspace.getState();
        const failure = !loaded.ok
          ? loaded.error
          : loaded.value.id !== pane.widgetId
            ? `manifest id ${loaded.value.id} does not match widget ${pane.widgetId}`
            : null;
        if (failure || !loaded.ok) {
          setMountError(failure ?? "Unable to load the widget manifest.");
          return;
        }
        const registeredNext = ws.registry.registerStore(loaded.value);
        if (!registeredNext.ok) {
          setMountError(registeredNext.error.message);
          return;
        }
        ws.configurePane(pane.paneId, {
          mode: "patch",
          version: loaded.value.version,
          ...(loaded.value.entry.kind === "blob" ? { entryRef: loaded.value.entry.ref } : {}),
        });
      }
      setMountSeq((n) => n + 1);
    } finally {
      setReloading(false);
    }
  }, [api, pane.widgetId, pane.manifestRef, pane.paneId, workspace]);

  // Forward live config/bindings updates without remounting.
  useEffect(() => {
    return host.onConfigChange(({ configRev, config, bindings }) => {
      api.widgetUpdateConfig?.(pane.paneId, { configRev, config, bindings });
    });
  }, [api, host, pane.paneId]);

  // Forward visibility & focus changes to Main so hidden panes pause hub subs.
  useEffect(() => {
    return host.onVisibilityChange((v) => {
      setVisible(v);
      api.widgetUpdateEnv?.(pane.paneId, { visible: v });
    });
  }, [api, host, pane.paneId]);

  useEffect(() => {
    if (!host.onFocusChange) return;
    return host.onFocusChange((f) => {
      api.widgetUpdateEnv?.(pane.paneId, { focused: f });
    });
  }, [api, host, pane.paneId]);

  useEffect(() => {
    api.widgetUpdateEnv?.(pane.paneId, { theme: host.theme, reducedMotion: host.reducedMotion });
  }, [api, host.theme, host.reducedMotion, pane.paneId]);

  // Subscribe to Main `WidgetEvent` updates for this pane.
  useEffect(() => {
    if (!api.onWidgetEvent) return;
    return api.onWidgetEvent((ev) => {
      if (ev.type === "state" && ev.state.paneId === pane.paneId) {
        setCompState(ev.state);
        host.setReadiness(ev.state.readiness, ev.state.readinessDetail ?? ev.state.error ?? undefined);
        if (ev.state.title) {
          host.setTitle(ev.state.title, ev.state.badge);
        }
      } else if (ev.type === "open_resource" && ev.paneId === pane.paneId) {
        host.openResource(ev.ref, ev.modifiers);
      } else if (ev.type === "ui_state" && ev.paneId === pane.paneId) {
        host.setState(ev.uiState);
      } else if (ev.type === "focus" && ev.paneId === pane.paneId) {
        noteChildViewFocus();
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
    if (!api.widgetMount) {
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
      .widgetMount(pane.paneId, {
        ...(overlay ? { overlay: true } : {}),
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
        api.widgetSetBounds?.(pane.paneId, latestBounds, host.visible);
      });

    return () => {
      alive = false;
      mountedRef.current = false;
      api.widgetDestroy?.(pane.paneId);
    };
    // Intentionally remount ONLY when paneId, manifest bundle/version, or explicit reload changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pane.paneId, manifest?.id, manifest?.version, entryRef, mountSeq]);

  // Keep native `WebContentsView` bounds synced on resize/scroll/layout changes.
  // Hide synchronously before paint; defer hidden -> visible re-attach until after paint.
  useLayoutEffect(() => {
    if (!api.widgetSetBounds) return;
    const prevVisible = wasVisibleRef.current;
    wasVisibleRef.current = shouldShowNative;

    if (!shouldShowNative) {
      const zero: WidgetBounds = { x: 0, y: 0, width: 0, height: 0 };
      lastBoundsRef.current = zero;
      api.widgetSetBounds(pane.paneId, zero, false);
      return;
    }

    const sync = () => {
      const b = measureBounds();
      if (!boundsEqual(lastBoundsRef.current, b)) {
        lastBoundsRef.current = b;
      }
      api.widgetSetBounds?.(pane.paneId, b, true);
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

  if (!api.widgetMount) {
    return (
      <div className={styles.fallback} data-testid={`generated-widget-fallback-${pane.paneId}`} role="status">
        <div className={styles.fallbackTitle}>{manifest?.title ?? pane.widgetId}</div>
        <div className={styles.fallbackDetail}>
          Tier-2 generated widget <code>{pane.widgetId}@{pane.version}</code> (rev {pane.configRev}) — sandboxed WebContentsView runs in Electron.
        </div>
      </div>
    );
  }

  const headerActions = removed ? null : (
    <>
      {updateAvailable && (
        <button data-command="pane.press"
          type="button"
          className={styles.updatePill}
          data-testid={`generated-update-${pane.paneId}`}
          title="A newer version is saved in the store. Reload to show it."
          disabled={reloading}
          onClick={() => void reload()}
        >
          <span className={styles.updateDot} aria-hidden="true" />
          Update available
        </button>
      )}
      <button data-command="pane.press"
        type="button"
        className={styles.headerBtn}
        data-testid={`generated-header-reload-${pane.paneId}`}
        aria-label="Reload widget"
        title={pane.manifestRef ? "Reload from the store" : "Reload widget"}
        disabled={reloading}
        onClick={() => void reload()}
      >
        <ReloadIcon className={styles.headerIcon} />
      </button>
    </>
  );

  return (
    <div className={styles.root} data-testid={`generated-widget-${pane.paneId}`} data-status={compState?.status ?? "loading"}>
      <PaneHeaderSlot extraActions={headerActions} />
      <div ref={viewportRef} className={styles.viewport} data-testid={`generated-viewport-${pane.paneId}`}>
        {removed && (
          <div className={styles.fallback} data-testid={`generated-removed-${pane.paneId}`} role="status">
            <div className={styles.removedCard}>
              <div className={styles.removedTitle}>
                <span className={styles.removedDot} aria-hidden="true" />
                Removed from the store
              </div>
              <div className={styles.fallbackDetail}>
                {manifest?.title ?? pane.widgetId} is no longer saved. This pane closes the next time Desktop starts; the
                rest of the canvas stays as it is.
              </div>
            </div>
          </div>
        )}
        {!removed && hasError && (
          <div className={styles.fallback} data-testid={`generated-error-${pane.paneId}`} role="alert">
            <div className={styles.fallbackTitle}>
              {compState?.status === "crashed" ? "Widget process stopped" : "Widget error"}
            </div>
            <div className={styles.fallbackDetail}>{effectiveError ?? "Unable to render widget."}</div>
            <Button data-command="pane.press"
              size="sm"
              data-testid={`generated-reload-${pane.paneId}`}
              disabled={reloading}
              onClick={() => void reload()}
            >
              Reload widget
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
