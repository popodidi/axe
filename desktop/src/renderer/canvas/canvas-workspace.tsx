/**
 * In-canvas recursive split-tree renderer inside `[data-testid="workspace"]`.
 *
 * - Empty canvas renders `<DotCanvas />`.
 * - Populated canvas renders the inset binary split-tree with 0ms drag resize
 *   (plus double-click 50/50 reset and ratio pill), header drag-to-swap,
 *   non-destructive canvas-only pane zoom (`⌘⇧Z`), narrow focused-pane
 *   overflow with top switcher pills, and keyboard navigation.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent } from "react";
import { StateBadge, type Tone } from "@axe-os/ui";
import type { PaneInstance } from "../../shared/canvas/contract";
import {
  collectPaneIds,
  computeMinCanvasSize,
  DEFAULT_SPLIT_RATIO,
  type LayoutNode,
  type SplitNode,
} from "../../shared/canvas/split-tree";
import { DotCanvas } from "../components/dot-canvas";
import { useAxe } from "../api";
import { useWorkspace, useWorkspaceStore } from "../workspace-store";
import { useCanvasBoxHost } from "./box-host";
import { LinkDispatchProvider, useLinkDispatch } from "./link-context";
import { PaneContent } from "./pane-renderer";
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
};

function defaultTitle(pane: PaneInstance): string {
  switch (pane.componentId) {
    case "axe.doc":
      return String(pane.bindings.path ?? "Document");
    case "axe.blob":
      return String(pane.bindings.name ?? (typeof pane.bindings.sha256 === "string" ? pane.bindings.sha256.slice(0, 12) : "Blob"));
    case "axe.task":
      return `Task #${String(pane.bindings.taskId ?? "")}`;
    case "axe.chat":
      return `Chat #${String(pane.bindings.chatId ?? "")}`;
    case "axe.browser":
      return typeof pane.bindings.tunnelId === "string"
        ? `Tunnel ${pane.bindings.tunnelId}`
        : String(pane.bindings.url ?? "Browser");
    default:
      return pane.componentId;
  }
}

function PaneBox({
  pane,
  theme,
  reducedMotion,
  focused,
  visible,
  zoomed,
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
  onDragStartPane: (paneId: string) => void;
  onDropOnPane: (targetPaneId: string) => void;
  draggedPaneId: string | null;
}) {
  const store = useWorkspaceStore();
  const titleInfo = useWorkspace((s) => s.titles[pane.paneId]);
  const readiness = useWorkspace((s) => s.readiness[pane.paneId]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [dropOver, setDropOver] = useState(false);

  const host = useCanvasBoxHost({
    pane,
    theme,
    reducedMotion,
    focused,
    visible,
    containerRef,
  });

  const label = titleInfo?.title ?? defaultTitle(pane);
  const badge = titleInfo?.badge;
  const kindText = KIND_LABEL[pane.componentId] ?? pane.componentId;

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

  return (
    <LinkDispatchProvider originPaneId={pane.paneId}>
      <section
        ref={containerRef}
        className={styles.pane}
        data-testid={`canvas-pane-${pane.paneId}`}
        data-pane-id={pane.paneId}
        data-component-id={pane.componentId}
        data-focused={focused ? "" : undefined}
        data-zoomed={zoomed ? "" : undefined}
        data-readiness={readiness?.state ?? "ready"}
        data-drop-target={dropOver ? "" : undefined}
        aria-label={`${kindText}: ${label}`}
        onPointerDown={() => store.getState().focusPane(pane.paneId)}
        onFocusCapture={() => store.getState().focusPane(pane.paneId)}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <header className={styles.header} data-testid={`pane-header-${pane.paneId}`}>
          <div
            className={styles.headerMeta}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData("text/plain", pane.paneId);
              e.dataTransfer.effectAllowed = "move";
              onDragStartPane(pane.paneId);
            }}
            title={`${kindText} · ${label} (drag to swap)`}
          >
            <span className={styles.kind}>{kindText}</span>
            <span className={styles.title}>{label}</span>
            {badge && <StateBadge tone={badgeToTone(badge.tone)}>{badge.text}</StateBadge>}
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.actionBtn}
              aria-label={`Split ${label} right`}
              title="Split right (⌘D)"
              onClick={() =>
                store.getState().splitPaneManual({
                  targetPaneId: pane.paneId,
                  position: "right",
                  componentId: pane.componentId,
                  bindings: pane.bindings,
                  config: pane.config,
                })
              }
            >
              ◫
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              aria-label={`Split ${label} down`}
              title="Split down (⌘⇧D)"
              onClick={() =>
                store.getState().splitPaneManual({
                  targetPaneId: pane.paneId,
                  position: "bottom",
                  componentId: pane.componentId,
                  bindings: pane.bindings,
                  config: pane.config,
                })
              }
            >
              ⬓
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              aria-label={zoomed ? `Exit zoom for ${label}` : `Zoom ${label}`}
              aria-pressed={zoomed}
              title={zoomed ? "Restore split layout (⌘⇧Z)" : "Zoom pane in canvas (⌘⇧Z)"}
              onClick={() => store.getState().toggleZoom(pane.paneId)}
            >
              {zoomed ? "⤡" : "⤢"}
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              aria-label={`Close ${label}`}
              title="Close pane (⌘W)"
              onClick={() => store.getState().closePane(pane.paneId)}
            >
              ×
            </button>
          </div>
        </header>
        <div className={styles.body} data-pane-body="">
          <PaneContent key={`${pane.paneId}:${pane.version}`} pane={pane} host={host} />
        </div>
      </section>
    </LinkDispatchProvider>
  );
}

function SplitView({
  node,
  panes,
  focusedPaneId,
  theme,
  reducedMotion,
  onDragStartPane,
  onDropOnPane,
  draggedPaneId,
}: {
  node: LayoutNode;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  theme: "dark" | "light";
  reducedMotion: boolean;
  onDragStartPane: (paneId: string) => void;
  onDropOnPane: (targetPaneId: string) => void;
  draggedPaneId: string | null;
}) {
  const store = useWorkspaceStore();
  const splitRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const isSplit = node.type === "split";
  const splitRatio = isSplit ? node.ratio : DEFAULT_SPLIT_RATIO;

  useLayoutEffect(() => {
    if (!isSplit || !splitRef.current) return;
    splitRef.current.style.setProperty("--split-first", `${(splitRatio * 100).toFixed(2)}%`);
  }, [isSplit, splitRatio]);

  const startResize = useCallback(
    (split: SplitNode, e: PointerEvent<HTMLDivElement>) => {
      const container = splitRef.current;
      if (!container) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      const rect = container.getBoundingClientRect();

      const onMove = (ev: globalThis.PointerEvent) => {
        const nextRatio =
          split.direction === "horizontal"
            ? (ev.clientX - rect.left) / Math.max(1, rect.width)
            : (ev.clientY - rect.top) / Math.max(1, rect.height);
        store.getState().resizeSplit(split.id, nextRatio);
      };
      const onUp = () => {
        setDragging(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [store],
  );

  if (node.type === "leaf") {
    const pane = panes[node.paneId];
    if (!pane) return null;
    return (
      <PaneBox
        pane={pane}
        theme={theme}
        reducedMotion={reducedMotion}
        focused={focusedPaneId === pane.paneId}
        visible
        zoomed={false}
        onDragStartPane={onDragStartPane}
        onDropOnPane={onDropOnPane}
        draggedPaneId={draggedPaneId}
      />
    );
  }

  return (
    <div
      ref={splitRef}
      className={styles.split}
      data-testid={`canvas-split-${node.id}`}
      data-direction={node.direction}
    >
      <div className={styles.slot}>
        <SplitView
          node={node.first}
          panes={panes}
          focusedPaneId={focusedPaneId}
          theme={theme}
          reducedMotion={reducedMotion}
          onDragStartPane={onDragStartPane}
          onDropOnPane={onDropOnPane}
          draggedPaneId={draggedPaneId}
        />
      </div>
      <div
        role="separator"
        aria-orientation={node.direction === "horizontal" ? "vertical" : "horizontal"}
        aria-valuenow={Math.round(node.ratio * 100)}
        aria-valuemin={15}
        aria-valuemax={85}
        aria-label="Resize split"
        className={styles.gutter}
        data-dragging={dragging ? "" : undefined}
        onPointerDown={(e) => startResize(node, e)}
        onDoubleClick={() => store.getState().resizeSplit(node.id, DEFAULT_SPLIT_RATIO)}
      >
        {dragging && <span className={styles.ratioPill}>{Math.round(node.ratio * 100)}%</span>}
      </div>
      <div className={styles.slot}>
        <SplitView
          node={node.second}
          panes={panes}
          focusedPaneId={focusedPaneId}
          theme={theme}
          reducedMotion={reducedMotion}
          onDragStartPane={onDragStartPane}
          onDropOnPane={onDropOnPane}
          draggedPaneId={draggedPaneId}
        />
      </div>
    </div>
  );
}

export function CanvasWorkspace({
  theme = "dark",
  reducedMotion = false,
}: {
  theme?: "dark" | "light";
  reducedMotion?: boolean;
}) {
  const api = useAxe();
  const links = useLinkDispatch();
  const store = useWorkspaceStore();
  const root = useWorkspace((s) => s.root);
  const panes = useWorkspace((s) => s.panes);
  const focusedPaneId = useWorkspace((s) => s.focusedPaneId);
  const zoomedPaneId = useWorkspace((s) => s.zoomedPaneId);
  const titles = useWorkspace((s) => s.titles);
  const registry = useWorkspace((s) => s.registry);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 1200, height: 800 });
  const [draggedPaneId, setDraggedPaneId] = useState<string | null>(null);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setSize({ width: Math.round(r.width), height: Math.round(r.height) });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [root]);

  const paneIds = useMemo(() => collectPaneIds(root), [root]);
  const minSize = useMemo(() => computeMinCanvasSize(root, panes, registry), [root, panes, registry]);
  const narrowOverflow = paneIds.length > 1 && !zoomedPaneId && (size.width < minSize.minWidth || size.height < minSize.minHeight);

  // Coordinate Main-managed browser view events (focus sync & safe new-window routing).
  useEffect(() => {
    if (!api.onBrowserEvent) return;
    return api.onBrowserEvent((ev) => {
      if (ev.type === "focus") {
        store.getState().focusPane(ev.paneId);
      } else if (ev.type === "new_window") {
        void links?.openLink(ev.url, { originPaneId: ev.paneId });
      }
    });
  }, [api, links, store]);

  // Keyboard shortcuts for canvas split, focus, resize, zoom, close.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const s = store.getState();
      if (!s.root) return;

      // Avoid hijacking text inputs unless it's a canvas-specific chord with Alt/Shift.
      const target = e.target as HTMLElement | null;
      const inEditable = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      const inWorkspace = target && canvasRef.current?.contains(target);

      const key = e.key.toLowerCase();

      // ⌘⇧Z: toggle canvas-only pane zoom
      if (e.shiftKey && !e.altKey && key === "z" && !inEditable) {
        e.preventDefault();
        s.toggleZoom();
        return;
      }

      // ⌘D / ⌘⇧D: manual split right / down (does not advance autoSplitCount)
      if (!e.altKey && key === "d" && !inEditable) {
        const cur = s.focusedPaneId ? s.panes[s.focusedPaneId] : undefined;
        if (cur) {
          e.preventDefault();
          s.splitPaneManual({
            targetPaneId: cur.paneId,
            position: e.shiftKey ? "bottom" : "right",
            componentId: cur.componentId,
            bindings: cur.bindings,
            config: cur.config,
          });
        }
        return;
      }

      // ⌘W: close focused pane when focus is in workspace
      if (!e.shiftKey && !e.altKey && key === "w" && inWorkspace && !inEditable) {
        e.preventDefault();
        s.closePane();
        return;
      }

      // ⌘[ / ⌘]: cycle focused pane
      if (!e.shiftKey && !e.altKey && (e.key === "[" || e.key === "]") && !inEditable) {
        e.preventDefault();
        s.focusCycle(e.key === "]" ? 1 : -1);
        return;
      }

      // ⌘⌥Arrow: directional focus
      if (e.altKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const map = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const;
        s.focusDirection(map[e.key]);
        return;
      }

      // ⌘⌃Arrow: keyboard resize in 5% steps
      if (e.metaKey && e.ctrlKey && !e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const map = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const;
        s.resizeFocusedStep(map[e.key]);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store]);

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
    return <DotCanvas />;
  }

  const activePaneId = (zoomedPaneId && panes[zoomedPaneId] ? zoomedPaneId : null) ?? (focusedPaneId && panes[focusedPaneId] ? focusedPaneId : paneIds[0]);

  return (
    <div
      ref={canvasRef}
      className={styles.canvas}
      data-testid="canvas-workspace"
      data-layout-mode={zoomedPaneId ? "zoomed" : narrowOverflow ? "narrow" : "split"}
      data-pane-count={paneIds.length}
      onDragEnd={() => setDraggedPaneId(null)}
    >
      {narrowOverflow && (
        <div className={styles.switcher} role="tablist" aria-label="Open canvas panes" data-testid="canvas-narrow-switcher">
          {paneIds.map((id) => {
            const p = panes[id];
            if (!p) return null;
            const title = titles[id]?.title ?? defaultTitle(p);
            const selected = id === activePaneId;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={styles.pill}
                data-testid={`canvas-switcher-pill-${id}`}
                onClick={() => store.getState().focusPane(id)}
              >
                <span>{KIND_LABEL[p.componentId] ?? p.componentId}</span>
                <span>{title}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className={styles.tree}>
        {zoomedPaneId && panes[zoomedPaneId] ? (
          <PaneBox
            pane={panes[zoomedPaneId]}
            theme={theme}
            reducedMotion={reducedMotion}
            focused
            visible
            zoomed
            onDragStartPane={setDraggedPaneId}
            onDropOnPane={handleDropOnPane}
            draggedPaneId={draggedPaneId}
          />
        ) : narrowOverflow && panes[activePaneId] ? (
          <PaneBox
            pane={panes[activePaneId]}
            theme={theme}
            reducedMotion={reducedMotion}
            focused
            visible
            zoomed={false}
            onDragStartPane={setDraggedPaneId}
            onDropOnPane={handleDropOnPane}
            draggedPaneId={draggedPaneId}
          />
        ) : (
          <SplitView
            node={root}
            panes={panes}
            focusedPaneId={focusedPaneId}
            theme={theme}
            reducedMotion={reducedMotion}
            onDragStartPane={setDraggedPaneId}
            onDropOnPane={handleDropOnPane}
            draggedPaneId={draggedPaneId}
          />
        )}
      </div>
    </div>
  );
}
