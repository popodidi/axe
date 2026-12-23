/**
 * Shared Preview Modal (task 4120): lightweight, centered overlay for clicking
 * any clickable item inside chat (docs, tasks, URLs/tunnels, blobs, and
 * message/draft attachment thumbnails).
 *
 * Reuses the bundled canvas presets (`DocPreset`, `TaskPreset`, `BlobPreset`,
 * `BrowserPreset`) via a local `CanvasBoxHost` so rendering logic is never
 * duplicated. A `widget:<id>` mounts the live store widget through the same
 * sandbox a canvas pane uses (`GeneratedWidgetPane`); closing the modal
 * destroys its view. Header and body form one continuous Quiet surface with low-key
 * actions to promote the preview into a canvas pane, open it in a new canvas
 * tab, or dismiss (`Esc` / backdrop click).
 */
import { StateBadge, type Tone } from "@axe-os/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { HubAction, HubActionResult, TouchScope, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type {
  CanvasBoxHost,
  PaneBadge,
  PaneConfigSnapshot,
  PaneInstance,
  ResourceOpenRef,
} from "../../shared/canvas/contract";
import { storeWidgetIdFromPath, storeWidgetRef } from "../../shared/canvas/store-widgets";
import { useAxe } from "../api";
import { LinkDispatchProvider } from "../canvas/link-context";
import { PaneHeaderSlotContext, type PaneHeaderSlotContextValue } from "../canvas/pane-header-slot";
import { CloseIcon, SplitRightIcon } from "../canvas/pane-icons";
import { BlobPreset } from "../canvas/presets/blob-preset";
import { BrowserPreset } from "../canvas/presets/browser-preset";
import { DocPreset } from "../canvas/presets/doc-preset";
import { GeneratedWidgetPane } from "../canvas/presets/generated-widget-pane";
import { loadStoreWidget } from "../canvas/store-widgets";
import { TaskPreset } from "../canvas/presets/task-preset";
import { hubClientFor } from "../hub-client";
import { focusActiveChatComposer, useHudStore, type PreviewModalItem } from "../hud-store";
import { useWorkspaceStore } from "../workspace-store";
import styles from "./preview-modal.module.css";

let previewSeq = 0;

function nextPreviewPaneId(kind: PreviewModalItem["kind"]): string {
  previewSeq += 1;
  return `preview_${kind}_${previewSeq}`;
}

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

function widgetIdFor(item: PreviewModalItem): string {
  switch (item.kind) {
    case "doc":
      return "axe.doc";
    case "task":
      return "axe.task";
    case "blob":
      return "axe.blob";
    case "browser":
      return "axe.browser";
    case "widget":
      return item.widgetId;
    case "local_image":
      return "axe.blob";
  }
}

function initialBindingsFor(item: PreviewModalItem): Record<string, unknown> {
  switch (item.kind) {
    case "doc":
      return { path: item.path, ...(item.version ? { version: item.version } : {}) };
    case "task":
      return { taskId: item.taskId };
    case "blob":
      return { sha256: item.sha256, ...(item.name ? { name: item.name } : {}) };
    case "browser":
      return { ...(item.url ? { url: item.url } : {}), ...(item.tunnelId ? { tunnelId: item.tunnelId } : {}) };
    case "widget":
    case "local_image":
      return {};
  }
}

function initialTitleFor(item: PreviewModalItem): string {
  switch (item.kind) {
    case "doc":
      return item.path || "Document";
    case "task":
      return `#${item.taskId}`;
    case "blob":
      return item.name || item.sha256.slice(0, 12);
    case "browser":
      return item.url || (item.tunnelId ? `tunnel:${item.tunnelId}` : "Browser");
    case "widget":
      return item.widgetId;
    case "local_image":
      return item.name || "Image";
  }
}

function previewKeyOf(item: PreviewModalItem): string {
  switch (item.kind) {
    case "doc":
      return `doc:${item.path}@${item.version ?? ""}`;
    case "task":
      return `task:${item.taskId}`;
    case "blob":
      return `blob:${item.sha256}:${item.name ?? ""}`;
    case "browser":
      return `browser:${item.url ?? ""}:${item.tunnelId ?? ""}`;
    case "widget":
      return `widget:${item.widgetId}`;
    case "local_image":
      return `local_image:${item.src}:${item.name}`;
  }
}

function resourceRefToPreview(ref: ResourceOpenRef): PreviewModalItem | null {
  switch (ref.kind) {
    case "doc":
      return typeof ref.resource.path === "string"
        ? { kind: "doc", path: ref.resource.path, target: `doc:${ref.resource.path}` }
        : null;
    case "task":
      return typeof ref.resource.taskId === "number"
        ? { kind: "task", taskId: ref.resource.taskId, target: `task:${ref.resource.taskId}` }
        : null;
    case "blob":
      return typeof ref.resource.sha256 === "string"
        ? { kind: "blob", sha256: ref.resource.sha256.toLowerCase(), target: `blob:${ref.resource.sha256.toLowerCase()}` }
        : null;
    case "browser":
      return typeof ref.resource.url === "string"
        ? { kind: "browser", url: ref.resource.url, target: ref.resource.url }
        : null;
    default:
      return null;
  }
}

function PreviewKindIcon({ kind }: { kind: PreviewModalItem["kind"] }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "doc" ? (
        <>
          <path d="M4 2h5.2L12.5 5.3V14H4z" />
          <path d="M9.2 2v3.3h3.3M6 8.2h4M6 10.8h4" />
        </>
      ) : kind === "task" ? (
        <>
          <rect x="2.5" y="2.5" width="11" height="11" rx="2.5" />
          <path d="m5.5 8.2 1.8 1.8 3.4-3.8" />
        </>
      ) : kind === "widget" ? (
        <>
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1.25" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1.25" />
          <rect x="2.5" y="9" width="4.5" height="4.5" rx="1.25" />
          <rect x="9" y="9" width="4.5" height="4.5" rx="2.25" />
        </>
      ) : kind === "browser" ? (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M2.5 8h11M8 2.5c1.6 1.5 2.3 3.3 2.3 5.5S9.6 12 8 13.5C6.4 12 5.7 10.2 5.7 8S6.4 4 8 2.5" />
        </>
      ) : (
        <>
          <rect x="2.5" y="3" width="11" height="10" rx="2" />
          <circle cx="6" cy="6.5" r="1" />
          <path d="m3.5 11.5 3-3 2 2 2-2.2 2 3.2" />
        </>
      )}
    </svg>
  );
}

function OpenInTabIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M8 6v4M6 8h4" />
    </svg>
  );
}

function LocalImagePreview({
  src,
  name,
  fitMode,
}: {
  src: string;
  name: string;
  fitMode: "fit" | "actual";
}) {
  const [imgState, setImgState] = useState<{ src: string; status: "loaded" | "error" } | null>(null);
  const status = !src ? "error" : imgState?.src === src ? imgState.status : "loading";
  const unavailable = status === "error";

  if (unavailable) {
    return (
      <div className={styles.localImageStage} data-status={status}>
        <div className={styles.fallback} role="status">
          <span className={styles.fallbackTitle}>Preview unavailable</span>
          <span className={styles.fallbackName}>{name}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.localImageStage} data-status={status}>
      <img
        className={fitMode === "fit" ? styles.localImageFit : styles.localImageActual}
        src={src}
        alt={name}
        onLoad={() => setImgState({ src, status: "loaded" })}
        onError={() => setImgState({ src, status: "error" })}
      />
    </div>
  );
}

function PreviewPresetBody({
  item,
  paneId,
  theme,
  visible,
  onTitleChange,
  onReplace,
}: {
  item: Exclude<PreviewModalItem, { kind: "local_image" }>;
  paneId: string;
  theme: "dark" | "light";
  visible: boolean;
  onTitleChange: (title: string, badge?: PaneBadge) => void;
  onReplace?: (next: PreviewModalItem) => void;
}) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const [pane, setPane] = useState<PaneInstance>(() => ({
    paneId,
    widgetId: widgetIdFor(item),
    version: "1.0.0",
    configRev: 1,
    bindings: initialBindingsFor(item),
    config: {},
  }));

  const stateRef = useRef({
    theme,
    reducedMotion,
    focused: true,
    visible,
    pane,
    uiState: {} as Record<string, unknown>,
  });
  const onTitleRef = useRef(onTitleChange);
  const onReplaceRef = useRef(onReplace);
  useLayoutEffect(() => {
    onTitleRef.current = onTitleChange;
    onReplaceRef.current = onReplace;
  });

  // A store widget: load and register its manifest, then mount it as this pane.
  const widgetId = item.kind === "widget" ? item.widgetId : null;
  const [widgetLoad, setWidgetLoad] = useState<{ status: "loading" | "ready" } | { status: "error"; message: string }>({
    status: "loading",
  });
  useEffect(() => {
    if (widgetId === null) return;
    let alive = true;
    const registry = workspace.getState().registry;
    void loadStoreWidget(api, registry, widgetId).then((loaded) => {
      if (!alive) return;
      if (!loaded) return setWidgetLoad({ status: "error", message: "Widgets run in Axe Desktop." });
      if (!loaded.ok) return setWidgetLoad({ status: "error", message: loaded.message });
      const inst = registry.createInstance(paneId, widgetId, {}, {}, storeWidgetRef(widgetId));
      if (!inst.ok) return setWidgetLoad({ status: "error", message: inst.error.message });
      setPane(inst.value);
      setWidgetLoad({ status: "ready" });
    });
    return () => {
      alive = false;
    };
  }, [api, paneId, widgetId, workspace]);

  const configListenersRef = useRef(new Set<(next: PaneConfigSnapshot) => void>());
  const visibilityListenersRef = useRef(new Set<(v: boolean) => void>());
  const focusListenersRef = useRef(new Set<(f: boolean) => void>());
  const resizeListenersRef = useRef(new Set<(rect: { width: number; height: number }) => void>());
  const hubSubsRef = useRef(new Set<{ spec: ViewSpec; listener: () => void; unsub: () => void }>());

  useLayoutEffect(() => {
    const prev = stateRef.current;
    const configChanged =
      prev.pane.configRev !== pane.configRev ||
      prev.pane.config !== pane.config ||
      prev.pane.bindings !== pane.bindings;
    const visChanged = prev.visible !== visible;

    stateRef.current = {
      ...prev,
      theme,
      reducedMotion,
      visible,
      pane,
    };

    if (configChanged) {
      const snap: PaneConfigSnapshot = {
        configRev: pane.configRev,
        config: pane.config,
        bindings: pane.bindings,
      };
      for (const cb of configListenersRef.current) cb(snap);
    }
    if (visChanged) {
      const client = hubClientFor(api);
      for (const sub of hubSubsRef.current) {
        client.setListenerPaused(sub.spec, sub.listener, !visible);
      }
      for (const cb of visibilityListenersRef.current) cb(visible);
    }
  }, [api, theme, reducedMotion, visible, pane]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      for (const cb of resizeListenersRef.current) {
        cb({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const subs = hubSubsRef.current;
    const cfgListeners = configListenersRef.current;
    const visListeners = visibilityListenersRef.current;
    const focListeners = focusListenersRef.current;
    const resListeners = resizeListenersRef.current;
    return () => {
      for (const s of subs) s.unsub();
      subs.clear();
      cfgListeners.clear();
      visListeners.clear();
      focListeners.clear();
      resListeners.clear();
    };
  }, [paneId]);

  const host = useMemo<CanvasBoxHost>(() => {
    const client = hubClientFor(api);
    return {
      get paneId() {
        return paneId;
      },
      windowId: "main",
      get theme() {
        return stateRef.current.theme;
      },
      get reducedMotion() {
        return stateRef.current.reducedMotion;
      },
      get focused() {
        return stateRef.current.focused;
      },
      get visible() {
        return stateRef.current.visible;
      },
      hub: {
        subscribe<S extends ViewSpec>(spec: S, onSnapshot: (snap: ViewSnapshotFor<S>, rev: number) => void) {
          const listener = () => {
            onSnapshot(client.getSnapshot(spec), client.getRev(spec));
          };
          const unsub = client.subscribe(spec, listener, !stateRef.current.visible);
          const rec = { spec, listener, unsub };
          hubSubsRef.current.add(rec);
          onSnapshot(client.getSnapshot(spec), client.getRev(spec));
          return () => {
            if (!hubSubsRef.current.delete(rec)) return;
            unsub();
          };
        },
        touch(scope: TouchScope, opts?: { force?: boolean }) {
          api.hubTouch(scope, opts);
        },
        action<A extends HubAction>(a: A): Promise<HubActionResult<A>> {
          return api.hubAction(a);
        },
      },
      setReadiness() {
        // Modal presets render their own loading/error states cleanly.
      },
      setTitle(title: string, badge?: PaneBadge) {
        onTitleRef.current(title, badge);
      },
      onResize(cb) {
        resizeListenersRef.current.add(cb);
        return () => void resizeListenersRef.current.delete(cb);
      },
      onVisibilityChange(cb) {
        visibilityListenersRef.current.add(cb);
        return () => void visibilityListenersRef.current.delete(cb);
      },
      openResource(ref: ResourceOpenRef) {
        const next = resourceRefToPreview(ref);
        if (next) onReplaceRef.current?.(next);
      },
      getConfig<C = Record<string, unknown>>() {
        return {
          configRev: stateRef.current.pane.configRev,
          config: stateRef.current.pane.config as C,
          bindings: stateRef.current.pane.bindings,
        };
      },
      onConfigChange<C = Record<string, unknown>>(cb: (next: PaneConfigSnapshot<C>) => void) {
        const fn = cb as (next: PaneConfigSnapshot) => void;
        configListenersRef.current.add(fn);
        return () => void configListenersRef.current.delete(fn);
      },
      configurePane(patch) {
        setPane((cur) => ({
          ...cur,
          configRev: cur.configRev + 1,
          config:
            patch.config !== undefined
              ? patch.mode === "replace"
                ? { ...patch.config }
                : { ...cur.config, ...patch.config }
              : cur.config,
          bindings:
            patch.bindings !== undefined
              ? patch.mode === "replace"
                ? { ...patch.bindings }
                : { ...cur.bindings, ...patch.bindings }
              : cur.bindings,
        }));
      },
      getState<T>() {
        return stateRef.current.uiState as T | undefined;
      },
      setState<T>(next: T) {
        if (next && typeof next === "object" && !Array.isArray(next)) {
          stateRef.current.uiState = next as Record<string, unknown>;
        }
      },
      onFocusChange(cb) {
        focusListenersRef.current.add(cb);
        return () => void focusListenersRef.current.delete(cb);
      },
    };
  }, [api, paneId]);

  let content: React.ReactNode;
  switch (item.kind) {
    case "doc":
      content = <DocPreset pane={pane} host={host} />;
      break;
    case "task":
      content = <TaskPreset pane={pane} host={host} />;
      break;
    case "blob":
      content = <BlobPreset pane={pane} host={host} />;
      break;
    case "browser":
      content = (
        <div className={styles.browserFrame}>
          <BrowserPreset pane={pane} host={host} overlay />
        </div>
      );
      break;
    case "widget":
      content =
        widgetLoad.status === "ready" ? (
          <div className={styles.browserFrame}>
            <GeneratedWidgetPane pane={pane} host={host} overlay />
          </div>
        ) : (
          <div className={styles.fallback} role={widgetLoad.status === "error" ? "alert" : "status"} data-testid="preview-widget-status">
            <span className={styles.fallbackTitle}>{widgetLoad.status === "error" ? "Widget unavailable" : "Loading widget…"}</span>
            {widgetLoad.status === "error" && <span className={styles.fallbackName}>{widgetLoad.message}</span>}
          </div>
        );
      break;
  }

  return (
    <div ref={containerRef} className={styles.body} data-pane-body="" data-kind={item.kind}>
      {content}
    </div>
  );
}

export function PreviewModal({
  item,
  theme = "dark",
  occluded = false,
  onClose,
  onPromotePane,
  onPromoteNewTab,
  onReplace,
}: {
  item: PreviewModalItem;
  theme?: "dark" | "light";
  /** True when a higher-priority overlay (Settings, Pairing, ⌘K, RC consent) sits above the preview modal. */
  occluded?: boolean;
  onClose: () => void;
  onPromotePane: (target: string, opts?: { name?: string; altKey?: boolean }) => void;
  onPromoteNewTab: (target: string, opts?: { name?: string; altKey?: boolean }) => void;
  onReplace?: (next: PreviewModalItem) => void;
}) {
  const api = useAxe();
  const hud = useHudStore();
  const closeRef = useRef<HTMLButtonElement>(null);
  const itemKey = previewKeyOf(item);
  const paneId = useMemo(() => {
    void itemKey;
    return nextPreviewPaneId(item.kind);
  }, [itemKey, item.kind]);

  const [headerMeta, setHeaderMeta] = useState<{ key: string; title: string; badge?: PaneBadge }>(() => ({
    key: itemKey,
    title: initialTitleFor(item),
  }));
  const [liveBrowserUrl, setLiveBrowserUrl] = useState<{ paneId: string; url: string } | null>(null);
  const [localFitMode, setLocalFitMode] = useState<"fit" | "actual">("fit");

  const [primaryEl, setPrimaryEl] = useState<HTMLDivElement | null>(null);
  const [extraActionsEl, setExtraActionsEl] = useState<HTMLDivElement | null>(null);
  const [hasCustomPrimary, setHasCustomPrimary] = useState(false);
  const [hasExtraActions, setHasExtraActions] = useState(false);

  const headerSlotCtx = useMemo<PaneHeaderSlotContextValue>(
    () => ({
      primaryEl,
      extraActionsEl,
      setHasCustomPrimary,
      setHasExtraActions,
    }),
    [primaryEl, extraActionsEl],
  );

  // Restore focus cleanly to the opener (or active chat composer) when the modal closes.
  useLayoutEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      api.focusHost?.();
      if (prev?.isConnected) prev.focus();
      else focusActiveChatComposer(hud);
    };
  }, [api, hud]);

  // Listen to Main browser events for the modal's embedded WebContentsView:
  // - Esc / Cmd-W pressed while focus is inside the WebContentsView closes the modal reliably.
  // - Live URL updates keep "Open in pane" / "Open in new tab" synced with in-modal navigation.
  // - Safe `target="_blank"` popups navigate inside the preview modal.
  const onCloseRef = useRef(onClose);
  const onReplaceRef = useRef(onReplace);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    onReplaceRef.current = onReplace;
  });

  // Esc / ⌘W inside the widget's own view close the modal too.
  useEffect(() => {
    if (item.kind !== "widget" || !api.onWidgetEvent) return;
    return api.onWidgetEvent((ev) => {
      if (ev.type === "escape" && ev.paneId === paneId) {
        api.focusHost?.();
        onCloseRef.current();
      }
    });
  }, [api, item.kind, paneId]);

  useEffect(() => {
    if (item.kind !== "browser" || !api.onBrowserEvent) return;
    return api.onBrowserEvent((ev) => {
      if (ev.type === "escape" && ev.paneId === paneId) {
        api.focusHost?.();
        onCloseRef.current();
      } else if (ev.type === "state" && ev.state.paneId === paneId && ev.state.url) {
        setLiveBrowserUrl({ paneId, url: ev.state.url });
      } else if (ev.type === "new_window" && ev.paneId === paneId) {
        onReplaceRef.current?.({ kind: "browser", url: ev.url, target: ev.url });
      }
    });
  }, [api, item.kind, paneId]);

  const handleTitleChange = useCallback(
    (title: string, badge?: PaneBadge) => {
      setHeaderMeta({ key: itemKey, title, badge });
    },
    [itemKey],
  );

  const title = headerMeta.key === itemKey ? headerMeta.title : initialTitleFor(item);
  const badge = headerMeta.key === itemKey ? headerMeta.badge : undefined;

  const promoteTarget =
    item.kind === "local_image"
      ? null
      : item.kind === "browser"
        ? (liveBrowserUrl?.paneId === paneId ? liveBrowserUrl.url : item.target)
        : item.target;
  const promoteName = item.kind === "blob" ? item.name : undefined;
  const promoteOptions = (altKey: boolean) =>
    promoteName || altKey ? { ...(promoteName ? { name: promoteName } : {}), ...(altKey ? { altKey } : {}) } : undefined;
  // A store widget manifest promotes to the mounted widget, not its JSON.
  const promotesWidget =
    item.kind === "widget" || (item.kind === "doc" && !item.version && storeWidgetIdFromPath(item.path) !== null);

  return (
    <div
      className={styles.scrim}
      data-axe-layer=""
      data-hud-layer=""
      data-preview-modal=""
      data-scrim=""
      data-testid="preview-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className={styles.sheet}
        data-kind={item.kind}
        data-testid="preview-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <PaneHeaderSlotContext.Provider value={headerSlotCtx}>
          <header className={styles.header}>
            <div className={styles.headerLeft}>
              <div ref={setPrimaryEl} className={styles.primarySlot} hidden={!hasCustomPrimary} />
              {!hasCustomPrimary && (
                <>
                  <span className={styles.kindIcon} aria-hidden="true">
                    <PreviewKindIcon kind={item.kind} />
                  </span>
                  <h2 className={styles.title}>{title}</h2>
                  {badge && (
                    <span className={styles.badgeWrap}>
                      <StateBadge tone={badgeToTone(badge.tone)}>{badge.text}</StateBadge>
                    </span>
                  )}
                </>
              )}
            </div>

            <div className={styles.actions}>
              <div ref={setExtraActionsEl} className={styles.extraSlot} hidden={!hasExtraActions} />
              {item.kind === "local_image" && (
                <>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    aria-pressed={localFitMode === "fit"}
                    onClick={() => setLocalFitMode("fit")}
                  >
                    Fit
                  </button>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    aria-pressed={localFitMode === "actual"}
                    onClick={() => setLocalFitMode("actual")}
                  >
                    Actual
                  </button>
                  {item.download !== false && item.src && (
                    <a className={styles.actionLink} href={item.src} download={item.name}>
                      Download
                    </a>
                  )}
                </>
              )}
              {promoteTarget && (
                <>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="preview-open-pane"
                    aria-label="Open in pane"
                    title={promotesWidget ? "Open this widget in a canvas pane" : "Open in canvas pane"}
                    data-widget={promotesWidget || undefined}
                    onClick={(e) => onPromotePane(promoteTarget, promoteOptions(e.altKey))}
                  >
                    <SplitRightIcon className={styles.actionIcon} />
                    <span>Open in pane</span>
                  </button>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    data-testid="preview-open-tab"
                    aria-label="Open in new tab"
                    title={promotesWidget ? "Open this widget in a new canvas tab" : "Open in new canvas tab"}
                    onClick={(e) => onPromoteNewTab(promoteTarget, promoteOptions(e.altKey))}
                  >
                    <OpenInTabIcon className={styles.actionIcon} />
                    <span>New tab</span>
                  </button>
                </>
              )}
              <button
                ref={closeRef}
                type="button"
                className={styles.closeBtn}
                data-testid="preview-close"
                aria-label="Close"
                title="Close (Esc)"
                onClick={onClose}
              >
                <CloseIcon className={styles.actionIcon} />
              </button>
            </div>
          </header>

          {item.kind === "local_image" ? (
            <LocalImagePreview key={itemKey} src={item.src} name={item.name} fitMode={localFitMode} />
          ) : (
            <LinkDispatchProvider defaultPreview>
              <PreviewPresetBody
                key={itemKey}
                item={item}
                paneId={paneId}
                theme={theme}
                visible={!occluded}
                onTitleChange={handleTitleChange}
                onReplace={onReplace}
              />
            </LinkDispatchProvider>
          )}
        </PaneHeaderSlotContext.Provider>
      </div>
    </div>
  );
}
