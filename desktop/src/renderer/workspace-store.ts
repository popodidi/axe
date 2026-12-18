/**
 * Per-profile Canvas Workspace store (Zustand).
 *
 * Owns the recursive binary split-tree, mounted `canvas.component.v1` pane
 * instances (all validated through one `ComponentRegistry`), focus/zoom state,
 * automatic link-split alternation counter (`right -> bottom -> right -> bottom`),
 * and serialization/hydration for Main's `WorkspaceStore`.
 *
 * Transient state (`readiness`, `titles`) is never persisted.
 */
import { createContext, useContext } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import {
  boundPaneUiState,
  type ComponentManifest,
  type ComponentRegistry,
  type ConfigureInput,
  type ConfigureOutcome,
  type ContractResult,
  type PaneBadge,
  type PaneInstance,
  type ReadinessState,
} from "../shared/canvas/contract";
import { createDefaultRegistry } from "../shared/canvas/presets";
import {
  collectPaneIds,
  DEFAULT_SPLIT_RATIO,
  findDirectionalNeighbor,
  findEnclosingSplit,
  hasPane,
  removeLeaf,
  RESIZE_STEP,
  resizeSplit as resizeTreeSplit,
  splitLeaf,
  swapLeaves,
  type FocusDirection,
  type LayoutNode,
  type SplitPosition,
} from "../shared/canvas/split-tree";

export type PersistedWorkspace = {
  version: 1;
  root: LayoutNode | null;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  lastActivePaneId: string | null;
  zoomedPaneId: string | null;
  autoSplitCount: number;
  storeManifests?: ComponentManifest[];
};

export type PaneReadiness = {
  state: ReadinessState;
  detail?: string;
};

export type PaneTitle = {
  title: string;
  badge?: PaneBadge;
};

export type WorkspaceState = {
  readonly registry: ComponentRegistry;
  root: LayoutNode | null;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  lastActivePaneId: string | null;
  zoomedPaneId: string | null;
  /** Counts ONLY successful automatic link splits (even -> right, odd -> bottom). */
  autoSplitCount: number;
  /** Transient per-pane readiness (never persisted). */
  readiness: Record<string, PaneReadiness>;
  /** Transient per-pane title/badge (never persisted). */
  titles: Record<string, PaneTitle>;

  /** Opens a component via automatic link-split rules (fill if empty, else right/bottom alternating). */
  openAutoSplitPane(input: {
    componentId: string;
    bindings: Record<string, unknown>;
    config?: Record<string, unknown>;
    originPaneId?: string | null;
  }): ContractResult<{ pane: PaneInstance; position: "fill" | "right" | "bottom"; anchorPaneId: string | null }>;

  /** Manual split (`⌘D` / `⌘⇧D` / header button / RC): does NOT advance `autoSplitCount`. */
  splitPaneManual(input: {
    targetPaneId?: string | null;
    position: SplitPosition | "replace";
    componentId: string;
    bindings: Record<string, unknown>;
    config?: Record<string, unknown>;
    ratio?: number;
    focus?: boolean;
    manifestRef?: string;
    /** When true, fails honestly if `targetPaneId` is no longer present in `root` instead of falling back. */
    requireAnchor?: boolean;
  }): ContractResult<{ pane: PaneInstance }>;

  /** Validates and applies `replace` or `patch` config/bindings with optimistic concurrency & rollback. */
  configurePane(paneId: string, input: ConfigureInput): ContractResult<ConfigureOutcome>;

  /** Updates bounded transient-like persisted UI state (<= 16 KiB JSON). */
  setPaneUiState(paneId: string, next: Record<string, unknown>): boolean;

  /** Transient readiness & title updates from `CanvasBoxHost`. */
  setPaneReadiness(paneId: string, state: ReadinessState, detail?: string): void;
  setPaneTitle(paneId: string, title: string, badge?: PaneBadge): void;

  /** Closes a pane (UI view only; collapses tree, restores focus/zoom cleanly). */
  closePane(paneId?: string | null): boolean;

  focusPane(paneId: string | null): void;
  focusDirection(dir: FocusDirection): string | null;
  focusCycle(delta: 1 | -1): string | null;

  resizeSplit(splitId: string, ratio: number): void;
  resizeFocusedStep(dir: FocusDirection): void;
  swapPanes(paneA: string, paneB: string): void;

  toggleZoom(paneId?: string | null): void;
  setZoom(paneId: string | null): void;

  serialize(): PersistedWorkspace;
  hydrate(raw: unknown): void;
  reset(): void;
};

let seqCounter = 1;
function nextId(prefix: string, taken: Record<string, unknown> = {}): string {
  while (true) {
    const id = `${prefix}_${seqCounter++}`;
    if (!(id in taken)) return id;
  }
}

function isValidLayoutNode(node: unknown, validPanes: Set<string>): node is LayoutNode {
  if (!node || typeof node !== "object") return false;
  const r = node as Record<string, unknown>;
  if (r.type === "leaf") {
    return typeof r.paneId === "string" && validPanes.has(r.paneId);
  }
  if (r.type === "split") {
    return (
      typeof r.id === "string" &&
      (r.direction === "horizontal" || r.direction === "vertical") &&
      typeof r.ratio === "number" &&
      Number.isFinite(r.ratio) &&
      isValidLayoutNode(r.first, validPanes) &&
      isValidLayoutNode(r.second, validPanes)
    );
  }
  return false;
}

export function createWorkspaceStore(registry: ComponentRegistry = createDefaultRegistry()) {
  return createStore<WorkspaceState>()((set, get) => ({
    registry,
    root: null,
    panes: {},
    focusedPaneId: null,
    lastActivePaneId: null,
    zoomedPaneId: null,
    autoSplitCount: 0,
    readiness: {},
    titles: {},

    openAutoSplitPane({ componentId, bindings, config = {}, originPaneId }) {
      const s = get();
      const paneId = nextId("pane", s.panes);
      const created = s.registry.createInstance(paneId, componentId, bindings, config);
      if (!created.ok) return created;

      const pane = created.value;
      if (!s.root) {
        set({
          root: { type: "leaf", paneId },
          panes: { ...s.panes, [paneId]: pane },
          focusedPaneId: paneId,
          lastActivePaneId: paneId,
          zoomedPaneId: null,
        });
        return { ok: true, value: { pane, position: "fill", anchorPaneId: null } };
      }

      const ids = collectPaneIds(s.root);
      const anchor =
        (originPaneId && hasPane(s.root, originPaneId) ? originPaneId : null) ??
        (s.focusedPaneId && hasPane(s.root, s.focusedPaneId) ? s.focusedPaneId : null) ??
        (s.lastActivePaneId && hasPane(s.root, s.lastActivePaneId) ? s.lastActivePaneId : null) ??
        ids[0];

      const position: "right" | "bottom" = s.autoSplitCount % 2 === 0 ? "right" : "bottom";
      const splitId = nextId("split");
      const nextRoot = splitLeaf(s.root, anchor, paneId, position, splitId, DEFAULT_SPLIT_RATIO);

      set({
        root: nextRoot,
        panes: { ...s.panes, [paneId]: pane },
        focusedPaneId: paneId,
        lastActivePaneId: paneId,
        // Opening a link while zoomed restores the split layout so the new pane is visible.
        zoomedPaneId: null,
        autoSplitCount: s.autoSplitCount + 1,
      });
      return { ok: true, value: { pane, position, anchorPaneId: anchor } };
    },

    splitPaneManual({ targetPaneId, position, componentId, bindings, config = {}, ratio = DEFAULT_SPLIT_RATIO, focus = true, manifestRef, requireAnchor = false }) {
      const s = get();
      if (requireAnchor && (!s.root || !targetPaneId || !hasPane(s.root, targetPaneId))) {
        return {
          ok: false,
          error: {
            status: 404,
            code: "rc_not_found",
            message: "Target split pane is no longer available",
          },
        };
      }
      if (position === "replace" && targetPaneId && s.root && hasPane(s.root, targetPaneId)) {
        const created = s.registry.createInstance(targetPaneId, componentId, bindings, config, manifestRef);
        if (!created.ok) return created;
        const pane = created.value;
        set({
          panes: { ...s.panes, [targetPaneId]: pane },
          ...(focus ? { focusedPaneId: targetPaneId, lastActivePaneId: targetPaneId } : {}),
        });
        return { ok: true, value: { pane } };
      }
      const paneId = nextId("pane", s.panes);
      const created = s.registry.createInstance(paneId, componentId, bindings, config, manifestRef);
      if (!created.ok) return created;

      const pane = created.value;
      if (!s.root) {
        set({
          root: { type: "leaf", paneId },
          panes: { ...s.panes, [paneId]: pane },
          focusedPaneId: paneId,
          lastActivePaneId: paneId,
          zoomedPaneId: null,
        });
        return { ok: true, value: { pane } };
      }

      const ids = collectPaneIds(s.root);
      const anchor =
        (targetPaneId && hasPane(s.root, targetPaneId) ? targetPaneId : null) ??
        (s.focusedPaneId && hasPane(s.root, s.focusedPaneId) ? s.focusedPaneId : null) ??
        ids[0];

      const effectivePos: SplitPosition = position === "replace" ? "right" : position;
      const splitId = nextId("split");
      const nextRoot = splitLeaf(s.root, anchor, paneId, effectivePos, splitId, ratio);
      set({
        root: nextRoot,
        panes: { ...s.panes, [paneId]: pane },
        ...(focus ? { focusedPaneId: paneId, lastActivePaneId: paneId } : {}),
        zoomedPaneId: null,
      });
      return { ok: true, value: { pane } };
    },

    configurePane(paneId, input) {
      const s = get();
      const current = s.panes[paneId];
      if (!current) {
        return { ok: false, error: { status: 404, code: "rc_not_found", message: `pane ${paneId} not found` } };
      }
      const res = s.registry.configureInstance(current, input);
      if (!res.ok) return res;
      set({ panes: { ...s.panes, [paneId]: res.value.instance } });
      return res;
    },

    setPaneUiState(paneId, next) {
      const s = get();
      const current = s.panes[paneId];
      if (!current) return false;
      const bounded = boundPaneUiState(next);
      if (!bounded) return false;
      set({ panes: { ...s.panes, [paneId]: { ...current, uiState: bounded } } });
      return true;
    },

    setPaneReadiness(paneId, state, detail) {
      set((s) => {
        const prev = s.readiness[paneId];
        if (prev?.state === state && prev?.detail === detail) return s;
        return { readiness: { ...s.readiness, [paneId]: { state, ...(detail ? { detail } : {}) } } };
      });
    },

    setPaneTitle(paneId, title, badge) {
      set((s) => {
        const prev = s.titles[paneId];
        if (prev?.title === title && prev?.badge?.text === badge?.text && prev?.badge?.tone === badge?.tone) return s;
        return { titles: { ...s.titles, [paneId]: { title, ...(badge ? { badge } : {}) } } };
      });
    },

    closePane(paneId) {
      const s = get();
      const target = paneId ?? s.focusedPaneId;
      if (!target || !s.root || !hasPane(s.root, target)) return false;

      const beforeIds = collectPaneIds(s.root);
      const idx = beforeIds.indexOf(target);
      const nextRoot = removeLeaf(s.root, target);
      const nextPanes = { ...s.panes };
      delete nextPanes[target];
      const nextReadiness = { ...s.readiness };
      delete nextReadiness[target];
      const nextTitles = { ...s.titles };
      delete nextTitles[target];

      const afterIds = collectPaneIds(nextRoot);
      let nextFocused = s.focusedPaneId === target ? null : s.focusedPaneId;
      if (nextFocused && !hasPane(nextRoot, nextFocused)) nextFocused = null;
      if (!nextFocused && afterIds.length > 0) {
        nextFocused = afterIds[Math.min(idx, afterIds.length - 1)] ?? afterIds[0];
      }

      const nextLastActive =
        s.lastActivePaneId && s.lastActivePaneId !== target && hasPane(nextRoot, s.lastActivePaneId)
          ? s.lastActivePaneId
          : nextFocused;
      const nextZoomed = s.zoomedPaneId === target || (s.zoomedPaneId && !hasPane(nextRoot, s.zoomedPaneId)) ? null : s.zoomedPaneId;

      set({
        root: nextRoot,
        panes: nextPanes,
        readiness: nextReadiness,
        titles: nextTitles,
        focusedPaneId: nextFocused,
        lastActivePaneId: nextLastActive,
        zoomedPaneId: nextZoomed,
      });
      return true;
    },

    focusPane(paneId) {
      const s = get();
      if (paneId === null) {
        set({ focusedPaneId: null });
        return;
      }
      if (!hasPane(s.root, paneId)) return;
      set({ focusedPaneId: paneId, lastActivePaneId: paneId });
    },

    focusDirection(dir) {
      const s = get();
      if (!s.root) return null;
      const from = s.focusedPaneId ?? s.lastActivePaneId ?? collectPaneIds(s.root)[0];
      if (!from) return null;
      const neighbor = findDirectionalNeighbor(s.root, from, dir);
      if (!neighbor) return null;
      set({ focusedPaneId: neighbor, lastActivePaneId: neighbor });
      return neighbor;
    },

    focusCycle(delta) {
      const s = get();
      const ids = collectPaneIds(s.root);
      if (ids.length === 0) return null;
      const cur = s.focusedPaneId ? ids.indexOf(s.focusedPaneId) : -1;
      const next = cur < 0 ? ids[0] : ids[(cur + delta + ids.length) % ids.length];
      set({ focusedPaneId: next, lastActivePaneId: next });
      return next;
    },

    resizeSplit(splitId, ratio) {
      set((s) => ({ root: resizeTreeSplit(s.root, splitId, ratio) }));
    },

    resizeFocusedStep(dir) {
      const s = get();
      if (!s.root || !s.focusedPaneId) return;
      const axis = dir === "left" || dir === "right" ? "horizontal" : "vertical";
      const enc = findEnclosingSplit(s.root, s.focusedPaneId, axis);
      if (!enc) return;
      const sign = dir === "right" || dir === "down" ? 1 : -1;
      const delta = enc.inFirst ? sign * RESIZE_STEP : -sign * RESIZE_STEP;
      set({ root: resizeTreeSplit(s.root, enc.splitId, enc.ratio + delta) });
    },

    swapPanes(paneA, paneB) {
      set((s) => ({ root: swapLeaves(s.root, paneA, paneB) }));
    },

    toggleZoom(paneId) {
      const s = get();
      const target = paneId ?? s.focusedPaneId;
      if (!target || !hasPane(s.root, target)) return;
      if (s.zoomedPaneId === target) {
        set({ zoomedPaneId: null });
      } else {
        set({ zoomedPaneId: target, focusedPaneId: target, lastActivePaneId: target });
      }
    },

    setZoom(paneId) {
      const s = get();
      if (paneId === null) {
        set({ zoomedPaneId: null });
        return;
      }
      if (!hasPane(s.root, paneId)) return;
      set({ zoomedPaneId: paneId, focusedPaneId: paneId, lastActivePaneId: paneId });
    },

    serialize(): PersistedWorkspace {
      const s = get();
      const storeManifests = s.registry
        .list()
        .filter((r) => r.manifest.source === "store")
        .map((r) => r.manifest);
      return {
        version: 1,
        root: s.root,
        panes: s.panes,
        focusedPaneId: s.focusedPaneId,
        lastActivePaneId: s.lastActivePaneId,
        zoomedPaneId: s.zoomedPaneId,
        autoSplitCount: s.autoSplitCount,
        ...(storeManifests.length > 0 ? { storeManifests } : {}),
      };
    },

    hydrate(raw) {
      const s = get();
      if (!raw || typeof raw !== "object") {
        s.reset();
        return;
      }
      const r = raw as Record<string, unknown>;
      if (r.version !== 1 || !r.panes || typeof r.panes !== "object") {
        s.reset();
        return;
      }
      if (Array.isArray(r.storeManifests)) {
        for (const m of r.storeManifests) {
          s.registry.registerStore(m);
        }
      }
      const cleanPanes: Record<string, PaneInstance> = {};
      for (const [id, item] of Object.entries(r.panes as Record<string, unknown>)) {
        if (!item || typeof item !== "object") continue;
        const p = item as Record<string, unknown>;
        if (typeof p.componentId !== "string") continue;
        const checked = s.registry.createInstance(
          id,
          p.componentId,
          (p.bindings && typeof p.bindings === "object" ? p.bindings : {}) as Record<string, unknown>,
          (p.config && typeof p.config === "object" ? p.config : {}) as Record<string, unknown>,
          typeof p.manifestRef === "string" ? p.manifestRef : undefined,
        );
        if (!checked.ok) continue;
        const uiState = boundPaneUiState(p.uiState);
        cleanPanes[id] = {
          ...checked.value,
          configRev: typeof p.configRev === "number" && Number.isSafeInteger(p.configRev) && p.configRev >= 1 ? p.configRev : 1,
          ...(uiState ? { uiState } : {}),
        };
      }
      const validIds = new Set(Object.keys(cleanPanes));
      let root: LayoutNode | null = isValidLayoutNode(r.root, validIds) ? r.root : null;
      // Prune panes not referenced by the hydrated tree.
      const treeIds = new Set(collectPaneIds(root));
      for (const id of Object.keys(cleanPanes)) {
        if (!treeIds.has(id)) delete cleanPanes[id];
      }
      if (treeIds.size === 0) root = null;

      const focusedPaneId = typeof r.focusedPaneId === "string" && treeIds.has(r.focusedPaneId) ? r.focusedPaneId : collectPaneIds(root)[0] ?? null;
      const lastActivePaneId = typeof r.lastActivePaneId === "string" && treeIds.has(r.lastActivePaneId) ? r.lastActivePaneId : focusedPaneId;
      const zoomedPaneId = typeof r.zoomedPaneId === "string" && treeIds.has(r.zoomedPaneId) ? r.zoomedPaneId : null;
      const autoSplitCount = typeof r.autoSplitCount === "number" && Number.isSafeInteger(r.autoSplitCount) && r.autoSplitCount >= 0 ? r.autoSplitCount : 0;

      set({
        root,
        panes: cleanPanes,
        focusedPaneId,
        lastActivePaneId,
        zoomedPaneId,
        autoSplitCount,
        readiness: {},
        titles: {},
      });
    },

    reset() {
      set({
        root: null,
        panes: {},
        focusedPaneId: null,
        lastActivePaneId: null,
        zoomedPaneId: null,
        autoSplitCount: 0,
        readiness: {},
        titles: {},
      });
    },
  }));
}

export type WorkspaceStoreApi = StoreApi<WorkspaceState>;
export const WorkspaceContext = createContext<WorkspaceStoreApi | null>(null);

export function useWorkspace<T>(pick: (s: WorkspaceState) => T): T {
  const store = useContext(WorkspaceContext);
  if (!store) throw new Error("no WorkspaceContext");
  return useStore(store, pick);
}

export function useWorkspaceStore(): WorkspaceStoreApi {
  const store = useContext(WorkspaceContext);
  if (!store) throw new Error("no WorkspaceContext");
  return store;
}
