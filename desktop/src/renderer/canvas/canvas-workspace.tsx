/**
 * In-canvas split-tree renderer inside `[data-testid="workspace"]`.
 *
 * - Empty canvas renders `<DotCanvas />`.
 * - Populated canvas renders a flat positioned pane layer keyed by stable
 *   `paneId` (never unmounting surviving panes on split, close, swap, or zoom),
 *   with single-boundary frame/clip motion on split and close, 0ms direct
 *   pointer resize (plus double-click 50/50 reset and ratio pill), header
 *   drag-to-swap, non-destructive canvas-only pane zoom (`⌘⇧Z`), narrow
 *   focused-pane overflow with top switcher pills, and keyboard navigation.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type PointerEvent,
} from "react";
import { StateBadge, type Tone } from "@axe-os/ui";
import type { PaneInstance } from "../../shared/canvas/contract";
import {
  collectPaneIds,
  computeMinCanvasSize,
  DEFAULT_SPLIT_RATIO,
} from "../../shared/canvas/split-tree";
import { useWidgetWindows } from "./widget-window";
import { supportsWindow } from "../../shared/widget-window";
import { useProfileId } from "../draft-store";
import { useAxe } from "../api";
import { HubActiveContext } from "../hub-client";
import { DotCanvas, reducedMotion as systemReducedMotion } from "../components/dot-canvas";
import { HudContext, executeChatCommand, type Form, type HudStore } from "../hud-store";
import { SHORTCUTS, matchTabNumberShortcut, shortcutKeycap } from "../../shared/shortcuts";
import { beginResizeDrag, endResizeDrag, isResizeDragging, onResizeDragEnd, onWorkspaceWidthDelta } from "../resize-drag";
import { useWorkspace, useWorkspaceStore, type WorkspaceTab } from "../workspace-store";
import { useCanvasBoxHost } from "./box-host";
import {
  computeEnteringStartRect,
  computeGutterStartRect,
  computePixelLayout,
  lerpRect,
  parseEasing,
  rectsEqual,
  type GutterLayout,
  type Rect,
} from "./canvas-layout";
import { CanvasTabRail } from "./canvas-tab-rail";
import { windowOpenOptions } from "../link-router";
import { itemMenu, type ItemActions } from "../link-menu";
import { LinkDispatchProvider, useLinkDispatch } from "./link-context";
import {
  closeActiveCanvasPane,
  confirmTabCloseIfDirty,
  createCanvasTabCommand,
  hasBlockingModal,
  selectCanvasTabCommand,
} from "./close-active-pane";
import {
  CloseIcon,
  ExternalOpenIcon,
  MoreIcon,
  ReadingModeIcon,
  SplitDownIcon,
  SplitRightIcon,
  ZoomExpandIcon,
  ZoomRestoreIcon,
} from "./pane-icons";
import { PaneHeaderSlotContext, type PaneHeaderSlotContextValue } from "./pane-header-slot";
import { PaneContent } from "./pane-renderer";
import { noteChildViewFocus } from "../key-scope";
import styles from "./canvas-workspace.module.css";

function badgeToTone(tone?: "neutral" | "info" | "warning" | "danger"): Tone {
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

const KIND_LABEL: Record<string, string> = {
  "axe.doc": "Doc",
  "axe.blob": "Blob",
  "axe.task": "Task",
  "axe.chat": "Chat",
  "axe.browser": "Browser",
  "axe.tasks": "Tasks",
  "axe.cost": "Cost",
  "axe.runs": "Runs",
  "axe.run": "Run",
  "axe.attention": "Attention",
  "axe.services": "Services",
  "axe.fleet": "Fleet",
  "axe.goals": "Goals",
  "axe.pulse": "Pulse",
  "axe.terminal": "Terminal",
};

function defaultTitle(pane: PaneInstance): string {
  switch (pane.widgetId) {
    case "axe.doc":
      return String(pane.bindings.path ?? "Document");
    case "axe.blob":
      return String(
        pane.bindings.name ??
          (typeof pane.bindings.sha256 === "string" ? pane.bindings.sha256.slice(0, 12) : "Blob"),
      );
    case "axe.task":
      return `Task #${String(pane.bindings.taskId ?? "")}`;
    case "axe.chat":
      return `Chat #${String(pane.bindings.chatId ?? "")}`;
    case "axe.browser":
      return typeof pane.bindings.tunnelId === "string"
        ? `Tunnel ${pane.bindings.tunnelId}`
        : String(pane.bindings.url ?? "Browser");
    case "axe.tasks":
      return "Overview";
    case "axe.cost":
      return "Usage";
    case "axe.runs":
      return "Activity";
    case "axe.run":
      return pane.bindings.source === "bot" ? `Bot run #${String(pane.bindings.runId ?? "")}` : `Run #${String(pane.bindings.runId ?? "")}`;
    case "axe.attention":
      return "Waiting on you";
    case "axe.services":
      return "All services";
    case "axe.fleet":
      return "Nodes and runtimes";
    case "axe.goals":
      return "Goals";
    case "axe.pulse":
      return "All bots";
    case "axe.terminal":
      return pane.bindings.source === "local" ? "Local" : "Choose a shell";
    default:
      return pane.widgetId;
  }
}

function readTokenPx(name: string, fallback: number): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function readTokenMs(name: string, fallback: number): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  return raw.endsWith("ms") ? n : raw.endsWith("s") ? n * 1000 : n;
}

function readTokenEase(name: string): (t: number) => number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return parseEasing("");
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return parseEasing(raw);
}

function roundPx(n: number): number {
  return Math.round(n * 100) / 100;
}

function applySlotRect(el: HTMLElement | null, rect: Rect, freezeWidth?: number | null) {
  if (!el) return;
  const w = Math.max(0, rect.w);
  const h = Math.max(0, rect.h);
  el.style.transform = `translate3d(${roundPx(rect.x)}px, ${roundPx(rect.y)}px, 0)`;
  el.style.width = `${roundPx(w)}px`;
  el.style.height = `${roundPx(h)}px`;
  el.style.opacity = w <= 0.5 || h <= 0.5 ? "0" : "";
  if (freezeWidth !== undefined && freezeWidth !== null && freezeWidth > 0) {
    el.style.setProperty("--pane-freeze-w", `${roundPx(freezeWidth)}px`);
  } else {
    el.style.removeProperty("--pane-freeze-w");
  }
}

function applyGutterRect(el: HTMLElement | null, rect: Rect) {
  if (!el) return;
  el.style.transform = `translate3d(${roundPx(rect.x)}px, ${roundPx(rect.y)}px, 0)`;
  el.style.width = `${roundPx(Math.max(0, rect.w))}px`;
  el.style.height = `${roundPx(Math.max(0, rect.h))}px`;
}

/** Native panes measure their place again. */
export function notifyCanvasBounds() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("axe:canvas-bounds"));
  }
}

function useOptionalHudForm(hudStore: HudStore | null): Form | null {
  return useSyncExternalStore(
    (onStoreChange) => (hudStore ? hudStore.subscribe(onStoreChange) : () => {}),
    () => (hudStore ? hudStore.getState().form : null),
    () => (hudStore ? hudStore.getState().form : null),
  );
}

function PaneBox({
  pane,
  theme,
  reducedMotion,
  focused,
  visible,
  zoomed,
  rcTouched = false,
  onDragStartPane,
  onDropOnPane,
  draggedPaneId,
}: {
  pane: PaneInstance;
  theme: "dark" | "light";
  reducedMotion: boolean;
  focused: boolean;
  visible: boolean;
  zoomed: boolean;
  rcTouched?: boolean;
  onDragStartPane: (paneId: string) => void;
  onDropOnPane: (targetPaneId: string) => void;
  draggedPaneId: string | null;
}) {
  const store = useWorkspaceStore();
  const hudStore = useContext(HudContext);
  const api = useAxe();
  const profile = useProfileId();
  const manifest = store.getState().registry.get(pane.widgetId)?.manifest;
  const removed = useWorkspace((s) => s.removedWidgets[pane.widgetId]);
  const titleInfo = useWorkspace((s) => s.titles[pane.paneId]);
  const readiness = useWorkspace((s) => s.readiness[pane.paneId]);
  const containerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const overflowRef = useRef<HTMLDivElement>(null);
  const [dropOver, setDropOver] = useState(false);
  const [primaryEl, setPrimaryEl] = useState<HTMLDivElement | null>(null);
  const [extraActionsEl, setExtraActionsEl] = useState<HTMLDivElement | null>(null);
  const [hasCustomPrimary, setHasCustomPrimary] = useState(false);
  const [hasExtraActions, setHasExtraActions] = useState(false);
  const [headerWidth, setHeaderWidth] = useState(0);
  const [overflowOpen, setOverflowOpen] = useState(false);

  const compactActions = headerWidth > 0 && headerWidth < (hasCustomPrimary ? 400 : 240);
  const effectiveOverflowOpen = compactActions && overflowOpen;

  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setHeaderWidth((prev) => (prev === w ? prev : w));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!effectiveOverflowOpen) return;
    const onPointerDown = (e: globalThis.PointerEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOverflowOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [effectiveOverflowOpen]);

  const headerSlotCtx = useMemo<PaneHeaderSlotContextValue>(
    () => ({
      primaryEl,
      extraActionsEl,
      setHasCustomPrimary,
      setHasExtraActions,
    }),
    [primaryEl, extraActionsEl],
  );

  const host = useCanvasBoxHost({
    pane,
    theme,
    reducedMotion,
    focused,
    visible: visible && !effectiveOverflowOpen,
    containerRef,
  });

  const label = titleInfo?.title ?? defaultTitle(pane);
  const badge = titleInfo?.badge;
  const kindText = KIND_LABEL[pane.widgetId] ?? pane.widgetId;
  const isDocPane = pane.widgetId === "axe.doc";
  const readingMode = isDocPane && pane.config.readingMode === true;

  const zoom = () => store.getState().toggleZoom(pane.paneId);
  /** What can be done with the pane now, for its header's buttons and right-click menu. */
  const actions = {
    splitRight: () => hudStore?.getState().openCmdkForSplit(pane.paneId, "right"),
    splitDown: () => hudStore?.getState().openCmdkForSplit(pane.paneId, "bottom"),
    ...(zoomed ? { restore: zoom } : { zoom }),
    ...(api.syncWidgetWindow && manifest && supportsWindow(manifest) && !removed
      ? { window: () => api.syncWidgetWindow?.(profile, pane.paneId, { pane, manifest, theme }, true) }
      : {}),
    close: () => store.getState().closePane(pane.paneId),
  } satisfies ItemActions;

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!draggedPaneId || draggedPaneId === pane.paneId) return;
    e.preventDefault();
    setDropOver(true);
  };
  const onDragLeave = () => setDropOver(false);
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDropOver(false);
    if (draggedPaneId && draggedPaneId !== pane.paneId) {
      onDropOnPane(pane.paneId);
    }
  };

  const handleHeaderDragStart = (e: DragEvent<HTMLElement>) => {
    if ((e.target as HTMLElement | null)?.closest?.("button, input, textarea, a, [role='button']")) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData("text/plain", pane.paneId);
    e.dataTransfer.effectAllowed = "move";
    onDragStartPane(pane.paneId);
  };

  return (
    <LinkDispatchProvider originPaneId={pane.paneId}>
      <PaneHeaderSlotContext.Provider value={headerSlotCtx}>
        <section data-command="pane.focus"
          ref={containerRef}
          className={styles.pane}
          data-testid={`canvas-pane-${pane.paneId}`}
          data-pane-id={pane.paneId}
          data-widget-id={pane.widgetId}
          data-focused={focused ? "" : undefined}
          data-zoomed={zoomed ? "" : undefined}
          data-reading-mode={readingMode ? "" : undefined}
          data-rc-touched={rcTouched ? "" : undefined}
          data-readiness={readiness?.state ?? "ready"}
          data-drop-target={dropOver ? "" : undefined}
          aria-label={`${kindText}: ${label}`}
          onPointerDown={() => store.getState().focusPane(pane.paneId)}
          onFocusCapture={(e) => {
            if ((e.target as HTMLElement | null)?.closest?.("[data-split-trigger]")) return;
            store.getState().focusPane(pane.paneId);
          }}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          <header
            ref={(el) => {
              headerRef.current = el;
              itemMenu(actions)(el);
            }}
            className={styles.header}
            data-testid={`pane-header-${pane.paneId}`}
            data-custom-primary={hasCustomPrimary ? "" : undefined}
            data-compact-actions={compactActions ? "" : undefined}
          >
            {!hasCustomPrimary && (
              <div
                className={styles.headerMeta}
                draggable
                onDragStart={handleHeaderDragStart}
                title={`${kindText} · ${label} (drag to swap)`}
              >
                <span className={styles.kind}>{kindText}</span>
                <span className={styles.title}>{label}</span>
                {badge && <StateBadge tone={badgeToTone(badge.tone)}>{badge.text}</StateBadge>}
              </div>
            )}
            <div
              ref={setPrimaryEl}
              className={styles.headerPrimarySlot}
              hidden={!hasCustomPrimary}
              draggable={hasCustomPrimary}
              onDragStart={handleHeaderDragStart}
            />
            <div className={styles.actions}>
              <div ref={setExtraActionsEl} className={styles.extraActions} hidden={!hasExtraActions} />
              {hasExtraActions && <span className={styles.actionDivider} aria-hidden="true" />}
              {isDocPane && (
                <button data-command="pane.settings"
                  data-control="pane-reading-mode"
                  type="button"
                  className={styles.actionBtn}
                  data-reading-mode-toggle=""
                  aria-label={readingMode ? "Exit reading mode" : "Enter reading mode"}
                  aria-pressed={readingMode}
                  title={readingMode ? "Exit reading mode" : "Enter reading mode"}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    store.getState().configurePane(pane.paneId, {
                      mode: "patch",
                      config: { readingMode: !readingMode },
                    })
                  }
                >
                  <ReadingModeIcon className={styles.actionIcon} />
                </button>
              )}
              {actions.window && (
                <button data-command="pane.window"
                  type="button"
                  data-control="pane-window"
                  className={styles.actionBtn}
                  aria-label="Open in new window"
                  title="Open in new window"
                  onClick={actions.window}
                >
                  <ExternalOpenIcon className={styles.actionIcon} />
                </button>
              )}
              {compactActions ? (
                <div ref={overflowRef} className={styles.overflowWrap}>
                  <button data-command="pane.press"
                    data-control="pane-more"
                    type="button"
                    className={styles.actionBtn}
                    aria-label={`More actions for ${label}`}
                    aria-haspopup="menu"
                    aria-expanded={effectiveOverflowOpen}
                    title="More pane actions"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => setOverflowOpen((v) => !v)}
                  >
                    <MoreIcon className={styles.actionIcon} />
                  </button>
                  {effectiveOverflowOpen && (
                    <div className={styles.overflowMenu} role="menu" aria-label={`Pane actions for ${label}`}>
                      <button data-command="pane.split"
                        data-control="pane-split-right"
                        type="button"
                        role="menuitem"
                        className={styles.overflowItem}
                        data-split-trigger=""
                        onClick={() => {
                          setOverflowOpen(false);
                          actions.splitRight();
                        }}
                      >
                        <SplitRightIcon className={styles.actionIcon} />
                        <span>Split right</span>
                        <kbd className={styles.overflowHint}>⌘D</kbd>
                      </button>
                      <button data-command="pane.split"
                        data-control="pane-split-down"
                        type="button"
                        role="menuitem"
                        className={styles.overflowItem}
                        data-split-trigger=""
                        onClick={() => {
                          setOverflowOpen(false);
                          actions.splitDown();
                        }}
                      >
                        <SplitDownIcon className={styles.actionIcon} />
                        <span>Split down</span>
                        <kbd className={styles.overflowHint}>⌘⇧D</kbd>
                      </button>
                      <button data-command="pane.zoom"
                        data-control="pane-zoom"
                        type="button"
                        role="menuitem"
                        className={styles.overflowItem}
                        onClick={() => {
                          setOverflowOpen(false);
                          zoom();
                        }}
                      >
                        {zoomed ? (
                          <ZoomRestoreIcon className={styles.actionIcon} />
                        ) : (
                          <ZoomExpandIcon className={styles.actionIcon} />
                        )}
                        <span>{zoomed ? "Restore split layout" : "Zoom pane"}</span>
                        <kbd className={styles.overflowHint}>⌘⇧Z</kbd>
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <button data-command="pane.split"
                    data-control="pane-split-right"
                    type="button"
                    className={styles.actionBtn}
                    data-split-trigger=""
                    aria-label={`Split ${label} right`}
                    title="Split right (⌘D)"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={actions.splitRight}
                  >
                    <SplitRightIcon className={styles.actionIcon} />
                  </button>
                  <button data-command="pane.split"
                    data-control="pane-split-down"
                    type="button"
                    className={styles.actionBtn}
                    data-split-trigger=""
                    aria-label={`Split ${label} down`}
                    title="Split down (⌘⇧D)"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={actions.splitDown}
                  >
                    <SplitDownIcon className={styles.actionIcon} />
                  </button>
                  <button data-command="pane.zoom"
                    data-control="pane-zoom"
                    type="button"
                    className={styles.actionBtn}
                    aria-label={zoomed ? `Exit zoom for ${label}` : `Zoom ${label}`}
                    aria-pressed={zoomed}
                    title={zoomed ? "Restore split layout (⌘⇧Z)" : "Zoom pane in canvas (⌘⇧Z)"}
                    onClick={zoom}
                  >
                    {zoomed ? (
                      <ZoomRestoreIcon className={styles.actionIcon} />
                    ) : (
                      <ZoomExpandIcon className={styles.actionIcon} />
                    )}
                  </button>
                </>
              )}
              <button data-command="pane.close"
                data-control="pane-close"
                type="button"
                className={styles.actionBtn}
                aria-label={`Close ${label}`}
                title="Close pane (⌘W)"
                onClick={actions.close}
              >
                <CloseIcon className={styles.actionIcon} />
              </button>
            </div>
          </header>
          <div className={styles.body} data-pane-body="">
            <div className={styles.bodyInner}>
              <HubActiveContext.Provider value={visible}>
                <PaneContent key={`${pane.paneId}:${pane.version}`} pane={pane} host={host} />
              </HubActiveContext.Provider>
            </div>
          </div>
        </section>
      </PaneHeaderSlotContext.Provider>
    </LinkDispatchProvider>
  );
}

function CanvasTabSurface({
  tab,
  active,
  theme,
  reducedMotion,
  flashedPaneIds,
  loading,
  hudForm,
  hudStore,
  instantNextRef,
}: {
  tab: WorkspaceTab;
  active: boolean;
  theme: "dark" | "light";
  reducedMotion: boolean;
  flashedPaneIds?: ReadonlySet<string>;
  loading: boolean;
  hudForm: Form | null;
  hudStore: HudStore | null;
  instantNextRef: React.MutableRefObject<boolean>;
}) {
  const store = useWorkspaceStore();
  const titles = useWorkspace((s) => s.titles);
  const registry = useWorkspace((s) => s.registry);
  const { root, panes, focusedPaneId, zoomedPaneId } = tab;

  const canvasRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef(new Map<string, HTMLDivElement>());
  const gutterRefs = useRef(new Map<string, HTMLDivElement>());

  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({ width: 1200, height: 800 });
  const [treeSize, setTreeSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [draggedPaneId, setDraggedPaneId] = useState<string | null>(null);
  const [draggingSplitId, setDraggingSplitId] = useState<string | null>(null);

  // Motion state refs: kept outside React state so frame ticks never re-render panes.
  const presentedPanesRef = useRef(new Map<string, Rect>());
  const presentedGuttersRef = useRef(new Map<string, Rect>());
  const prevTreeSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const canvasSizeRef = useRef<{ width: number; height: number }>({ width: 1200, height: 800 });
  const draggingSplitRef = useRef<string | null>(null);
  const animRafRef = useRef(0);

  const gutterPx = readTokenPx("--canvas-gutter", 7);
  const hasRoot = Boolean(root);

  const layoutStateRef = useRef({
    root,
    paneIds: [] as string[],
    minSize: { minWidth: 0, minHeight: 0 },
    layoutMode: "split" as "zoomed" | "narrow" | "split",
    activePaneId: undefined as string | undefined,
    zoomedPaneId,
  });

  useEffect(() => {
    if (!active) return;
    const el = canvasRef.current;
    if (!hasRoot || !el || typeof ResizeObserver === "undefined") return;
    const applySize = (width: number, height: number) => {
      const w = Math.round(width);
      const h = Math.round(height);
      if (w <= 0 || h <= 0) return;
      canvasSizeRef.current = { width: w, height: h };
      if (isResizeDragging()) {
        const st = layoutStateRef.current;
        const currentlyNarrow = st.layoutMode === "narrow";
        const wouldBeNarrow =
          st.paneIds.length > 1 &&
          !st.zoomedPaneId &&
          (w < st.minSize.minWidth || h < st.minSize.minHeight);
        if (currentlyNarrow === wouldBeNarrow) return;
      }
      setCanvasSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    const r = el.getBoundingClientRect();
    applySize(r.width, r.height);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.borderBoxSize?.[0];
      if (box) applySize(box.inlineSize, box.blockSize);
      else applySize(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRoot, active]);

  useEffect(() => {
    if (!active) return;
    const el = treeRef.current;
    if (!hasRoot || !el || typeof ResizeObserver === "undefined") return;
    const applySize = (width: number, height: number) => {
      const w = Math.round(width);
      const h = Math.round(height);
      if (w <= 0 || h <= 0) return;
      if (
        isResizeDragging() &&
        prevTreeSizeRef.current.width === w &&
        prevTreeSizeRef.current.height === h
      ) {
        return;
      }
      setTreeSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    const r = el.getBoundingClientRect();
    applySize(r.width, r.height);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const box = entry.borderBoxSize?.[0];
      if (box) applySize(box.inlineSize, box.blockSize);
      else applySize(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasRoot, active]);

  // Cancel any in-flight animation on unmount.
  useEffect(() => {
    return () => {
      if (animRafRef.current) {
        cancelAnimationFrame(animRafRef.current);
        animRafRef.current = 0;
      }
    };
  }, []);

  // Clear cached rects when canvas empties.
  useEffect(() => {
    if (!root) {
      if (animRafRef.current) {
        cancelAnimationFrame(animRafRef.current);
        animRafRef.current = 0;
      }
      presentedPanesRef.current.clear();
      presentedGuttersRef.current.clear();
    }
  }, [root]);

  const paneIds = useMemo(() => collectPaneIds(root), [root]);
  const minSize = useMemo(() => computeMinCanvasSize(root, panes, registry, gutterPx), [root, panes, registry, gutterPx]);
  const narrowOverflow =
    paneIds.length > 1 &&
    !zoomedPaneId &&
    (canvasSize.width < minSize.minWidth || canvasSize.height < minSize.minHeight);

  const activePaneId =
    (zoomedPaneId && panes[zoomedPaneId] ? zoomedPaneId : null) ??
    (focusedPaneId && panes[focusedPaneId] ? focusedPaneId : paneIds[0]);

  const layoutMode: "zoomed" | "narrow" | "split" = zoomedPaneId && panes[zoomedPaneId]
    ? "zoomed"
    : narrowOverflow
      ? "narrow"
      : "split";

  useLayoutEffect(() => {
    layoutStateRef.current = {
      root,
      paneIds,
      minSize,
      layoutMode,
      activePaneId,
      zoomedPaneId,
    };
  }, [root, paneIds, minSize, layoutMode, activePaneId, zoomedPaneId]);

  // Single-pass workspace resize: apply pane/gutter rects synchronously before
  // Layout #1 when the docked side-chat changes workspace width, and reconcile
  // React size state once the drag settles.
  useEffect(() => {
    const unsubDelta = onWorkspaceWidthDelta((deltaW) => {
      const st = layoutStateRef.current;
      const curRoot = st.root;
      const curMode = st.layoutMode;
      const curTree = prevTreeSizeRef.current;
      const curCanvas = canvasSizeRef.current;
      if (!curRoot || st.paneIds.length === 0 || curTree.width <= 0 || curTree.height <= 0) return;
      const nextCanvasW = Math.round(curCanvas.width + deltaW);
      const nextTreeW = Math.round(curTree.width + deltaW);
      if (nextCanvasW <= 0 || nextTreeW <= 0) return;
      const wouldBeNarrow =
        st.paneIds.length > 1 &&
        !st.zoomedPaneId &&
        (nextCanvasW < st.minSize.minWidth || curCanvas.height < st.minSize.minHeight);
      if (curMode === "narrow" || wouldBeNarrow) return;
      if (animRafRef.current) {
        cancelAnimationFrame(animRafRef.current);
        animRafRef.current = 0;
      }
      const nextLayout =
        curMode === "zoomed"
          ? {
              panes: st.activePaneId
                ? new Map<string, Rect>([[st.activePaneId, { x: 0, y: 0, w: nextTreeW, h: curTree.height }]])
                : new Map<string, Rect>(),
              gutters: [] as GutterLayout[],
            }
          : computePixelLayout(curRoot, nextTreeW, curTree.height, gutterPx);
      const nextPresentedPanes = new Map<string, Rect>();
      for (const [id, rect] of nextLayout.panes) {
        const el = slotRefs.current.get(id) ?? null;
        if (el) {
          delete el.dataset.animating;
          applySlotRect(el, rect, null);
        }
        nextPresentedPanes.set(id, rect);
      }
      presentedPanesRef.current = nextPresentedPanes;
      const nextPresentedGutters = new Map<string, Rect>();
      for (const g of nextLayout.gutters) {
        const el = gutterRefs.current.get(g.id) ?? null;
        applyGutterRect(el, g.rect);
        nextPresentedGutters.set(g.id, g.rect);
      }
      presentedGuttersRef.current = nextPresentedGutters;
      prevTreeSizeRef.current = { width: nextTreeW, height: curTree.height };
      canvasSizeRef.current = { width: nextCanvasW, height: curCanvas.height };
      notifyCanvasBounds();
    });
    const unsubEnd = onResizeDragEnd(() => {
      const c = canvasSizeRef.current;
      if (c.width > 0 && c.height > 0) {
        setCanvasSize((prev) => (prev.width === c.width && prev.height === c.height ? prev : c));
      }
      const t = prevTreeSizeRef.current;
      if (t.width > 0 && t.height > 0) {
        setTreeSize((prev) => (prev.width === t.width && prev.height === t.height ? prev : t));
      }
    });
    return () => {
      unsubDelta();
      unsubEnd();
    };
  }, [gutterPx]);

  // Effective tree dimensions: prefer live measured treeSize, fall back to canvasSize inset estimate on first paint.
  const effectiveTreeW = treeSize.width > 0 ? treeSize.width : Math.max(0, canvasSize.width - gutterPx * 2);
  const effectiveTreeH = treeSize.height > 0 ? treeSize.height : Math.max(0, canvasSize.height - gutterPx * 2);

  const targetLayout = useMemo(() => {
    if (!root || paneIds.length === 0 || effectiveTreeW <= 0 || effectiveTreeH <= 0) {
      return { panes: new Map<string, Rect>(), gutters: [] as GutterLayout[] };
    }
    if (layoutMode === "zoomed" || layoutMode === "narrow") {
      const m = new Map<string, Rect>();
      if (activePaneId) {
        m.set(activePaneId, { x: 0, y: 0, w: effectiveTreeW, h: effectiveTreeH });
      }
      return { panes: m, gutters: [] as GutterLayout[] };
    }
    return computePixelLayout(root, effectiveTreeW, effectiveTreeH, gutterPx);
  }, [root, paneIds.length, effectiveTreeW, effectiveTreeH, layoutMode, activePaneId, gutterPx]);

  const startResize = useCallback(
    (gutter: GutterLayout, e: PointerEvent<HTMLDivElement>) => {
      const treeEl = treeRef.current;
      if (!treeEl) return;
      e.preventDefault();
      const target = e.currentTarget;
      target.setPointerCapture(e.pointerId);
      draggingSplitRef.current = gutter.id;
      setDraggingSplitId(gutter.id);
      beginResizeDrag();
      const treeRect = treeEl.getBoundingClientRect();
      const splitOriginX = treeRect.left + gutter.splitRect.x;
      const splitOriginY = treeRect.top + gutter.splitRect.y;
      const splitW = Math.max(1, gutter.splitRect.w);
      const splitH = Math.max(1, gutter.splitRect.h);

      let rafId = 0;
      let pendingPos: { x: number; y: number } | null = null;
      const apply = (pos: { x: number; y: number }) => {
        const nextRatio =
          gutter.direction === "horizontal"
            ? (pos.x - splitOriginX) / splitW
            : (pos.y - splitOriginY) / splitH;
        store.getState().resizeSplit(gutter.id, nextRatio);
      };
      const flush = () => {
        rafId = 0;
        if (!pendingPos) return;
        const pos = pendingPos;
        pendingPos = null;
        apply(pos);
      };
      const onMove = (ev: globalThis.PointerEvent) => {
        pendingPos = { x: ev.clientX, y: ev.clientY };
        if (typeof requestAnimationFrame !== "function") {
          flush();
        } else if (!rafId) {
          rafId = requestAnimationFrame(flush);
        }
      };
      const onUp = (ev: globalThis.PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (pendingPos) {
          const pos = pendingPos;
          pendingPos = null;
          apply(pos);
        }
        try {
          target.releasePointerCapture?.(ev.pointerId);
        } catch {
          // Already released by the browser on pointerup/pointercancel.
        }
        draggingSplitRef.current = null;
        setDraggingSplitId(null);
        endResizeDrag();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [store],
  );

  // Single-boundary frame & clip motion driver.
  useLayoutEffect(() => {
    if (!active || !root || paneIds.length === 0 || effectiveTreeW <= 0 || effectiveTreeH <= 0) return;

    if (animRafRef.current) {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = 0;
    }

    const prevSize = prevTreeSizeRef.current;
    const sizeChanged =
      prevSize.width !== effectiveTreeW || prevSize.height !== effectiveTreeH;
    prevTreeSizeRef.current = { width: effectiveTreeW, height: effectiveTreeH };

    const isReduced = reducedMotion || systemReducedMotion();
    const durationMs = isReduced ? 0 : readTokenMs("--canvas-motion-duration", 275);
    const hasPrior = presentedPanesRef.current.size > 0;
    const shouldSnap =
      !hasPrior ||
      sizeChanged ||
      draggingSplitRef.current !== null ||
      instantNextRef.current ||
      durationMs <= 0 ||
      layoutMode === "narrow" ||
      typeof requestAnimationFrame !== "function";
    instantNextRef.current = false;

    const snapAll = () => {
      const nextPresentedPanes = new Map<string, Rect>();
      for (const [id, rect] of targetLayout.panes) {
        const el = slotRefs.current.get(id) ?? null;
        if (el) {
          delete el.dataset.animating;
          applySlotRect(el, rect, null);
        }
        nextPresentedPanes.set(id, rect);
      }
      presentedPanesRef.current = nextPresentedPanes;

      const nextPresentedGutters = new Map<string, Rect>();
      for (const g of targetLayout.gutters) {
        const el = gutterRefs.current.get(g.id) ?? null;
        applyGutterRect(el, g.rect);
        nextPresentedGutters.set(g.id, g.rect);
      }
      presentedGuttersRef.current = nextPresentedGutters;
      notifyCanvasBounds();
    };

    if (shouldSnap) {
      snapAll();
      return;
    }

    // Build start -> target pairs from current presented rects (retargets cleanly mid-flight).
    const prevPresented = presentedPanesRef.current;
    const fromPanes = new Map<string, Rect>();
    const freezeWidths = new Map<string, number | null>();
    let anyMoved = false;

    for (const [id, target] of targetLayout.panes) {
      let from = prevPresented.get(id);
      if (!from) {
        from =
          computeEnteringStartRect(id, root, prevPresented, targetLayout.panes, gutterPx) ??
          target;
      }
      fromPanes.set(id, from);
      if (!rectsEqual(from, target)) {
        anyMoved = true;
        // Freeze inner body width at target so container queries and text wrap evaluate ONCE.
        freezeWidths.set(id, Math.abs(from.w - target.w) > 1 ? target.w : null);
      } else {
        freezeWidths.set(id, null);
      }
    }

    if (!anyMoved) {
      snapAll();
      return;
    }

    const fromGutters = new Map<string, Rect>();
    for (const g of targetLayout.gutters) {
      const prevG = presentedGuttersRef.current.get(g.id);
      fromGutters.set(
        g.id,
        prevG ?? computeGutterStartRect(g, root, fromPanes, gutterPx),
      );
    }

    const ease = readTokenEase("--canvas-motion-ease");
    const startTs = performance.now();

    // Paint frame 0 synchronously inside useLayoutEffect so there is zero flash of the end state.
    const paintAt = (p: number, done: boolean) => {
      const curPanes = new Map<string, Rect>();
      for (const [id, target] of targetLayout.panes) {
        const from = fromPanes.get(id) ?? target;
        const rect = done || rectsEqual(from, target) ? target : lerpRect(from, target, p);
        curPanes.set(id, rect);
        const el = slotRefs.current.get(id) ?? null;
        if (el) {
          if (done || rectsEqual(from, target)) {
            delete el.dataset.animating;
            applySlotRect(el, rect, null);
          } else {
            el.dataset.animating = "";
            applySlotRect(el, rect, freezeWidths.get(id) ?? null);
          }
        }
      }
      presentedPanesRef.current = curPanes;

      const curGutters = new Map<string, Rect>();
      for (const g of targetLayout.gutters) {
        const from = fromGutters.get(g.id) ?? g.rect;
        const rect = done || rectsEqual(from, g.rect) ? g.rect : lerpRect(from, g.rect, p);
        curGutters.set(g.id, rect);
        applyGutterRect(gutterRefs.current.get(g.id) ?? null, rect);
      }
      presentedGuttersRef.current = curGutters;
      notifyCanvasBounds();
    };

    paintAt(0, false);

    const step = (now: number) => {
      const raw = Math.min(1, Math.max(0, (now - startTs) / durationMs));
      const eased = ease(raw);
      const done = raw >= 1;
      paintAt(eased, done);
      if (!done) {
        animRafRef.current = requestAnimationFrame(step);
      } else {
        animRafRef.current = 0;
      }
    };

    animRafRef.current = requestAnimationFrame(step);
  }, [active, root, paneIds, targetLayout, effectiveTreeW, effectiveTreeH, gutterPx, reducedMotion, layoutMode, instantNextRef]);

  const handleDropOnPane = useCallback(
    (targetPaneId: string) => {
      if (draggedPaneId && draggedPaneId !== targetPaneId) {
        store.getState().swapPanes(draggedPaneId, targetPaneId);
      }
      setDraggedPaneId(null);
    },
    [draggedPaneId, store],
  );

  if (!root || paneIds.length === 0) {
    const showEmptyHint = active && !loading && hudForm !== "full" && hudStore !== null;
    const visibilityKey = shortcutKeycap("toggleChatVisibility");
    const layoutKey = shortcutKeycap("toggleChatLayout");
    const searchKey = shortcutKeycap("search");
    return (
      <div
        role="tabpanel"
        id={`canvas-tabpanel-${tab.id}`}
        aria-labelledby={`canvas-tab-${tab.id}`}
        className={styles.tabPanel}
        data-testid={`canvas-tab-panel-${tab.id}`}
        data-tab-id={tab.id}
        data-active={active ? "" : undefined}
        hidden={!active}
        inert={!active}
      >
        <div className={styles.emptyCanvas} data-testid={active ? "canvas-empty" : undefined}>
          {active && <DotCanvas />}
          {showEmptyHint && (
            <div className={styles.emptyHintLayer} data-testid="canvas-empty-hints">
              <div className={styles.emptyHintGroup} role="group" aria-label="Keyboard shortcuts">
                <button data-command="search.toggle"
                  type="button"
                  className={styles.emptyHint}
                  aria-label={`${SHORTCUTS.search.ariaAction} (${searchKey})`}
                  data-testid="canvas-empty-hint"
                  onClick={() => hudStore.getState().setCmdk(true)}
                >
                  <kbd className={styles.emptyHintKey} aria-hidden="true">
                    {searchKey}
                  </kbd>
                  <span className={styles.emptyHintLabel}>{SHORTCUTS.search.hint}</span>
                </button>
                <div className={styles.emptyHintSecondaryRow}>
                  <button data-command="chat.visibility"
                    type="button"
                    className={styles.emptyHintRow}
                    aria-label={`${SHORTCUTS.toggleChatVisibility.ariaAction} (${visibilityKey})`}
                    data-testid="canvas-empty-hint-toggle-chat"
                    onClick={() => executeChatCommand("toggle_chat_visibility", hudStore)}
                  >
                    <kbd className={styles.emptyHintKey} aria-hidden="true">
                      {visibilityKey}
                    </kbd>
                    <span className={styles.emptyHintSecondaryLabel}>{SHORTCUTS.toggleChatVisibility.hint}</span>
                  </button>
                  <button data-command="chat.layout"
                    type="button"
                    className={styles.emptyHintRow}
                    aria-label={`${SHORTCUTS.toggleChatLayout.ariaAction} (${layoutKey})`}
                    data-testid="canvas-empty-hint-toggle-layout"
                    onClick={() => executeChatCommand("toggle_chat_layout", hudStore)}
                  >
                    <kbd className={styles.emptyHintKey} aria-hidden="true">
                      {layoutKey}
                    </kbd>
                    <span className={styles.emptyHintSecondaryLabel}>{SHORTCUTS.toggleChatLayout.hint}</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      role="tabpanel"
      id={`canvas-tabpanel-${tab.id}`}
      aria-labelledby={`canvas-tab-${tab.id}`}
      className={styles.tabPanel}
      data-testid={`canvas-tab-panel-${tab.id}`}
      data-tab-id={tab.id}
      data-active={active ? "" : undefined}
      hidden={!active}
      inert={!active}
    >
      <div
        ref={canvasRef}
        className={styles.canvas}
        data-testid={active ? "canvas-workspace" : undefined}
        data-layout-mode={layoutMode}
        data-pane-count={paneIds.length}
        onDragEnd={() => setDraggedPaneId(null)}
      >
        {layoutMode === "narrow" && (
          <div
            className={styles.switcher}
            role="tablist"
            aria-label="Open canvas panes"
            data-testid={active ? "canvas-narrow-switcher" : undefined}
          >
            {paneIds.map((id) => {
              const p = panes[id];
              if (!p) return null;
              const title = titles[id]?.title ?? defaultTitle(p);
              const selected = id === activePaneId;
              return (
                <button data-command="pane.focus"
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={styles.pill}
                  data-testid={`canvas-switcher-pill-${id}`}
                  onClick={() => store.getState().focusPane(id)}
                >
                  <span>{KIND_LABEL[p.widgetId] ?? p.widgetId}</span>
                  <span>{title}</span>
                </button>
              );
            })}
          </div>
        )}
        <div ref={treeRef} className={styles.tree}>
          {paneIds.map((id) => {
            const pane = panes[id];
            if (!pane) return null;
            const visible = active && (layoutMode === "split" || id === activePaneId);
            const zoomed = layoutMode === "zoomed" && id === activePaneId;
            const focused = active && (layoutMode === "split" ? focusedPaneId === id : id === activePaneId);
            return (
              <div
                key={id}
                ref={(el) => {
                  if (el) slotRefs.current.set(id, el);
                  else slotRefs.current.delete(id);
                }}
                className={styles.paneSlot}
                data-hidden={visible ? undefined : ""}
              >
                <PaneBox
                  pane={pane}
                  theme={theme}
                  reducedMotion={reducedMotion}
                  focused={focused}
                  visible={visible}
                  zoomed={zoomed}
                  rcTouched={flashedPaneIds?.has(id)}
                  onDragStartPane={setDraggedPaneId}
                  onDropOnPane={handleDropOnPane}
                  draggedPaneId={draggedPaneId}
                />
              </div>
            );
          })}
          {layoutMode === "split" &&
            targetLayout.gutters.map((g) => {
              const dragging = draggingSplitId === g.id;
              return (
                <div data-command="pane.resize"
                  key={g.id}
                  ref={(el) => {
                    if (el) gutterRefs.current.set(g.id, el);
                    else gutterRefs.current.delete(g.id);
                  }}
                  role="separator"
                  aria-orientation={g.direction === "horizontal" ? "vertical" : "horizontal"}
                  aria-valuenow={Math.round(g.ratio * 100)}
                  aria-valuemin={15}
                  aria-valuemax={85}
                  aria-label="Resize split"
                  className={styles.gutter}
                  data-testid={`canvas-split-${g.id}`}
                  data-direction={g.direction}
                  data-dragging={dragging ? "" : undefined}
                  onPointerDown={(e) => startResize(g, e)}
                  onDoubleClick={() => store.getState().resizeSplit(g.id, DEFAULT_SPLIT_RATIO)}
                >
                  {dragging && <span className={styles.ratioPill}>{Math.round(g.ratio * 100)}%</span>}
                </div>
              );
            })}
        </div>
      </div>
    </div>
  );
}

export function CanvasWorkspace({
  theme = "dark",
  reducedMotion = false,
  flashedPaneIds,
  loading = false,
  profileId = null,
}: {
  theme?: "dark" | "light";
  reducedMotion?: boolean;
  flashedPaneIds?: ReadonlySet<string>;
  loading?: boolean;
  profileId?: string | null;
}) {
  const api = useAxe();
  useWidgetWindows(loading ? null : profileId, theme);
  const links = useLinkDispatch();
  const store = useWorkspaceStore();
  const hudStore = useContext(HudContext);
  const hudForm = useOptionalHudForm(hudStore);
  const tabs = useWorkspace((s) => s.tabs);
  const activeTabId = useWorkspace((s) => s.activeTabId);
  const tabRail = useWorkspace((s) => s.tabRail);
  const titles = useWorkspace((s) => s.titles);
  const instantNextRef = useRef(false);

  const showTabRail = tabs.length > 1;

  // Notify native child views to resync bounds whenever tab selection or rail geometry changes.
  useLayoutEffect(() => {
    notifyCanvasBounds();
  }, [activeTabId, showTabRail, tabRail.placement, tabRail.collapsed]);

  // Coordinate Main-managed browser view events (focus sync & safe new-window routing).
  useEffect(() => {
    if (!api.onBrowserEvent) return;
    return api.onBrowserEvent((ev) => {
      if (ev.type === "focus") {
        // Focus sync stays strictly scoped to the active tab.
        if (ev.paneId in store.getState().panes) {
          noteChildViewFocus();
          store.getState().focusPane(ev.paneId);
        }
      } else if (ev.type === "new_window") {
        if (ev.paneId in store.getState().panes) {
          void links?.openLink(ev.url, { originPaneId: ev.paneId, ...windowOpenOptions(ev.disposition) });
        }
      }
    });
  }, [api, links, store]);

  // Canonical close-active-pane/tab command from Main (native menu, Cmd/Ctrl-W, or focused child view).
  useEffect(() => {
    if (!api.onCloseActivePane) return;
    return api.onCloseActivePane((cmd) => {
      closeActiveCanvasPane({
        cmd,
        store,
        activeProfileId: profileId,
        loading,
        hudForm,
      });
    });
  }, [api, store, profileId, loading, hudForm]);

  // Canonical new-tab command from Main (native File -> New Tab, Cmd/Ctrl-T, or focused child view).
  useEffect(() => {
    if (!api.onNewTab) return;
    return api.onNewTab((cmd) => {
      createCanvasTabCommand({
        cmd,
        hudStore,
        activeProfileId: profileId,
        loading,
      });
    });
  }, [api, hudStore, profileId, loading]);

  // Canonical select-tab command from Main (Cmd/Ctrl+1..9 in the host window or a focused child view).
  useEffect(() => {
    if (!api.onSelectTab) return;
    return api.onSelectTab((cmd) => {
      selectCanvasTabCommand({
        cmd,
        store,
        hudStore,
        activeProfileId: profileId,
        loading,
      });
    });
  }, [api, store, hudStore, profileId, loading]);

  // Keyboard shortcuts for canvas tab creation, split, focus, resize, zoom, close.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (hasBlockingModal()) return;
      const s = store.getState();

      // Avoid hijacking text inputs unless it's a canvas-specific chord with Alt/Shift or Cmd-T.
      const target = e.target as HTMLElement | null;
      const inEditable =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) &&
        // A shell gets its own keys (terminal-view.ts): what comes here is the app's.
        !target.closest("[data-terminal]");

      const key = e.key.toLowerCase();

      // ⌘1-⌘9 / Ctrl+1-Ctrl+9 fallback when running outside Electron Main (e.g. browser lab);
      // works from text inputs too (composer). In Electron, Main intercepts it first.
      const tabNumber = matchTabNumberShortcut(
        { key: e.key, code: e.code, meta: e.metaKey, control: e.ctrlKey, shift: e.shiftKey, alt: e.altKey },
        { allowEitherPrimaryMod: true },
      );
      if (tabNumber) {
        e.preventDefault();
        if (!e.repeat) {
          selectCanvasTabCommand({
            cmd: { tab: tabNumber, source: "shortcut", profileId },
            store,
            hudStore,
            activeProfileId: profileId,
            loading,
          });
        }
        return;
      }

      // ⌘T / Ctrl+T fallback when running outside Electron Main (e.g. browser lab).
      // In Electron, Main intercepts `before-input-event` with `preventDefault()` so this does not double-fire.
      if (!e.shiftKey && !e.altKey && key === "t") {
        const opened = createCanvasTabCommand({
          cmd: { source: "shortcut", profileId },
          hudStore,
          activeProfileId: profileId,
          loading,
        });
        if (opened) e.preventDefault();
        return;
      }

      // ⌘W / Ctrl+W fallback when running outside Electron Main (e.g. browser lab).
      if (!e.shiftKey && !e.altKey && key === "w") {
        const closed = closeActiveCanvasPane({
          cmd: { source: "shortcut", profileId },
          store,
          activeProfileId: profileId,
          loading,
          hudForm,
        });
        if (closed || !inEditable) {
          e.preventDefault();
        }
        return;
      }

      if (!s.root) return;

      // ⌘⇧Z: toggle canvas-only pane zoom
      if (e.shiftKey && !e.altKey && key === "z" && !inEditable) {
        e.preventDefault();
        s.toggleZoom();
        return;
      }

      // ⌘D / ⌘⇧D: open global ⌘K search anchored to the focused pane with explicit split intent
      if (!e.altKey && key === "d" && !inEditable) {
        const anchorId =
          (s.focusedPaneId && s.panes[s.focusedPaneId] ? s.focusedPaneId : null) ??
          (s.lastActivePaneId && s.panes[s.lastActivePaneId] ? s.lastActivePaneId : null);
        if (anchorId && hudStore) {
          e.preventDefault();
          hudStore.getState().openCmdkForSplit(anchorId, e.shiftKey ? "bottom" : "right");
        }
        return;
      }

      // ⌘[ / ⌘]: cycle focused pane
      if (!e.shiftKey && !e.altKey && (e.key === "[" || e.key === "]") && !inEditable) {
        e.preventDefault();
        s.focusCycle(e.key === "]" ? 1 : -1);
        return;
      }

      // ⌘⌥Arrow: directional focus
      if (
        e.altKey &&
        !e.shiftKey &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        e.preventDefault();
        const map = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const;
        s.focusDirection(map[e.key]);
        return;
      }

      // ⌘⌃Arrow: keyboard resize in 5% steps (0ms direct step)
      if (
        e.metaKey &&
        e.ctrlKey &&
        !e.altKey &&
        (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        e.preventDefault();
        instantNextRef.current = true;
        const map = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const;
        s.resizeFocusedStep(map[e.key]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store, hudStore, profileId, loading, hudForm]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      if (!confirmTabCloseIfDirty(tabId)) return;
      store.getState().closeTab(tabId);
    },
    [store],
  );

  // Tab rail +: same as ⌘T, pick first in ⌘K (new-tab mode); dismissing creates nothing.
  const handleCreateTab = useCallback(() => {
    hudStore?.getState().openCmdkForNewTab();
  }, [hudStore]);

  const isVertical = tabRail.placement === "left" || tabRail.placement === "right";

  return (
    <div
      className={styles.workspaceShell}
      data-testid="canvas-workspace-shell"
      data-rail-placement={tabRail.placement}
      data-rail-collapsed={isVertical && tabRail.collapsed ? "" : undefined}
      onTransitionEnd={(e) => {
        if (e.propertyName === "width") notifyCanvasBounds();
      }}
    >
      {showTabRail && (
        <CanvasTabRail
          tabs={tabs}
          activeTabId={activeTabId}
          titles={titles}
          placement={tabRail.placement}
          collapsed={tabRail.collapsed}
          onSelectTab={(id) => store.getState().selectTab(id)}
          onCreateTab={handleCreateTab}
          onCloseTab={handleCloseTab}
          onRenameTab={(id, title) => store.getState().renameTab(id, title)}
          onMoveTab={(id, toIndex) => store.getState().moveTab(id, toIndex)}
          onSetPlacement={(p) => store.getState().setTabRailPlacement(p)}
          onToggleCollapsed={() => store.getState().toggleTabRailCollapsed()}
          onLayouts={() => hudStore?.getState().setLayouts(true)}
        />
      )}
      <div className={styles.tabViewport}>
        {tabs.map((tab) => (
          <CanvasTabSurface
            key={tab.id}
            tab={tab}
            active={tab.id === activeTabId}
            theme={theme}
            reducedMotion={reducedMotion}
            flashedPaneIds={flashedPaneIds}
            loading={loading}
            hudForm={hudForm}
            hudStore={hudStore}
            instantNextRef={instantNextRef}
          />
        ))}
      </div>
    </div>
  );
}
