/**
 * Per-profile Canvas Workspace store (Zustand).
 *
 * Owns workspace tabs (each tab owns its own recursive binary split-tree,
 * mounted `canvas.widget.v1` pane instances validated through one
 * `WidgetRegistry`, and focus/zoom state), four-edge tab rail
 * placement/collapse state, and serialization/hydration (with lossless v1 -> v2
 * migration) for Main's `ProfileStateStore` (`workspaces.json`).
 *
 * Top-level `root`, `panes`, `focusedPaneId`, `lastActivePaneId`, and
 * `zoomedPaneId` always mirror the active tab so all existing single-canvas
 * callers and RC pane operations target the active tab seamlessly.
 *
 * Only the sole tab may be empty: closing a tab's last pane (user or RC) closes
 * the tab while others are open, and hydration drops empty tabs unless none
 * other remains. New tabs come from a pick (`openPaneInNewTab`); `createTab`
 * (RC `workspace.tab.create`) is the one blank-tab entry.
 *
 * Transient state (`readiness`, `titles`) is never persisted.
 */
import { createContext, useContext } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import {
  boundPaneUiState,
  type WidgetManifest,
  type WidgetRegistry,
  type ConfigureInput,
  type ConfigureOutcome,
  type ContractResult,
  type PaneBadge,
  type PaneInstance,
  type ReadinessState,
} from "../shared/canvas/contract";
import { createDefaultRegistry } from "../shared/canvas/presets";
import {
  clampRatio,
  collectPaneIds,
  defaultAutoSplitPosition,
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

import { isResizeDragging, onResizeDragEnd } from "./resize-drag";

export type TabRailPlacement = "top" | "left" | "right" | "bottom";

export type TabRailConfig = {
  placement: TabRailPlacement;
  collapsed: boolean;
};

export const DEFAULT_TAB_RAIL: TabRailConfig = {
  placement: "top",
  collapsed: false,
};

export type WorkspaceTab = {
  id: string;
  /** Optional user-defined title; null derives a readable label from the tab's content. */
  title: string | null;
  root: LayoutNode | null;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  lastActivePaneId: string | null;
  zoomedPaneId: string | null;
};

export type PersistedWorkspaceV1 = {
  version: 1;
  root: LayoutNode | null;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  lastActivePaneId: string | null;
  zoomedPaneId: string | null;
  /** Legacy alternation counter from earlier persisted workspaces; ignored on hydrate. */
  autoSplitCount?: number;
  storeManifests?: WidgetManifest[];
};

export type PersistedWorkspace = {
  version: 2;
  tabs: WorkspaceTab[];
  activeTabId: string;
  tabRail: TabRailConfig;
  storeManifests?: WidgetManifest[];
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
  readonly registry: WidgetRegistry;
  tabs: WorkspaceTab[];
  activeTabId: string;
  tabRail: TabRailConfig;

  /** Active tab mirrors (always in sync with the active entry in `tabs`). */
  root: LayoutNode | null;
  panes: Record<string, PaneInstance>;
  focusedPaneId: string | null;
  lastActivePaneId: string | null;
  zoomedPaneId: string | null;

  /** Transient per-pane readiness across all tabs (never persisted). */
  readiness: Record<string, PaneReadiness>;
  /** Transient per-pane title/badge across all tabs (never persisted). */
  titles: Record<string, PaneTitle>;
  /** Store widgets whose manifest doc is gone (never persisted): their panes
   * show a calm removed state now, and their cached manifests are left out of
   * `serialize()` so the next hydrate prunes those panes. */
  removedWidgets: Record<string, true>;
  /** Marks (or clears) a store widget as removed from the store. */
  setStoreWidgetRemoved(widgetId: string, removed: boolean): void;

  /** Creates a fresh blank canvas workspace tab (selected by default); RC `workspace.tab.create` only, for an agent to fill. */
  createTab(opts?: { title?: string | null; activate?: boolean }): WorkspaceTab;
  /** Switches to an existing tab by ID without remounting/reloading surviving tabs. */
  selectTab(tabId: string): boolean;
  /** Closes a tab (defaults to active tab), selects a neighbor, or retains a blank tab if last. */
  closeTab(tabId?: string | null): boolean;
  /** Sets a custom tab title, or clears to auto-derived when null/empty. */
  renameTab(tabId: string, title: string | null): boolean;
  /** Moves a tab to `toIndex` in the final order (clamped); the active tab and its panes are untouched. */
  moveTab(tabId: string, toIndex: number): boolean;
  /** Sets the tab rail edge (`top` | `left` | `right` | `bottom`). */
  setTabRailPlacement(placement: TabRailPlacement): void;
  /** Sets the collapsed state for left/right vertical rails. */
  setTabRailCollapsed(collapsed: boolean): void;
  /** Toggles the collapsed state for left/right vertical rails. */
  toggleTabRailCollapsed(): void;

  /** Creates and activates a new workspace tab containing a single validated widget pane. */
  openPaneInNewTab(input: {
    widgetId: string;
    bindings: Record<string, unknown>;
    config?: Record<string, unknown>;
    title?: string | null;
    manifestRef?: string;
  }): ContractResult<{ tab: WorkspaceTab; pane: PaneInstance }>;

  /** Opens a widget via automatic BSP alternating placement in the active tab (fill if empty, else right -> bottom -> right -> bottom). */
  openAutoSplitPane(input: {
    widgetId: string;
    bindings: Record<string, unknown>;
    config?: Record<string, unknown>;
    originPaneId?: string | null;
    manifestRef?: string;
  }): ContractResult<{ pane: PaneInstance; position: "fill" | "right" | "bottom"; anchorPaneId: string | null }>;

  /** Manual split (`⌘D` / `⌘⇧D` / header button / RC) in the active tab with an explicit direction. */
  splitPaneManual(input: {
    targetPaneId?: string | null;
    position: SplitPosition | "replace";
    widgetId: string;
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

  /** Closes a pane (UI view only; collapses tree, restores focus/zoom cleanly); closing a tab's last pane closes the tab unless it is the only one. */
  closePane(paneId?: string | null): boolean;

  focusPane(paneId: string | null): void;
  focusDirection(dir: FocusDirection): string | null;
  focusCycle(delta: 1 | -1): string | null;

  resizeSplit(splitId: string, ratio: number): void;
  resizeFocusedStep(dir: FocusDirection): void;
  swapPanes(paneA: string, paneB: string): void;

  toggleZoom(paneId?: string | null): void;
  setZoom(paneId: string | null): void;

  /** The canvas before each change of its layout (panes, tabs, sizes), oldest first, and those undone. */
  history: { undo: readonly PersistedWorkspace[]; redo: readonly PersistedWorkspace[] };
  /** Counts the changes `history` knows, undone ones too: two equal counts, the same canvas. */
  revision: number;
  /** Takes the last canvas change back; false: there is none. */
  undo(): boolean;
  redo(): boolean;
  /** Makes everything changed since `history.undo` was `depth` long one step. */
  asOneStep(depth: number): void;
  serialize(): PersistedWorkspace;
  hydrate(raw: unknown): void;
  /** Puts back an earlier `serialize()` of this window: the panes that stay mounted keep their readiness and title. */
  restore(raw: unknown): void;
  reset(): void;
};

let seqCounter = 1;
function nextId(prefix: string, taken: Set<string> = new Set()): string {
  while (true) {
    const id = `${prefix}_${seqCounter++}`;
    if (!taken.has(id)) return id;
  }
}

function takenPaneIds(tabs: WorkspaceTab[]): Set<string> {
  const ids = new Set<string>();
  for (const t of tabs) {
    for (const id of Object.keys(t.panes)) ids.add(id);
  }
  return ids;
}

function takenTabIds(tabs: WorkspaceTab[]): Set<string> {
  return new Set(tabs.map((t) => t.id));
}

function makeEmptyTab(id: string, title: string | null = null): WorkspaceTab {
  return {
    id,
    title,
    root: null,
    panes: {},
    focusedPaneId: null,
    lastActivePaneId: null,
    zoomedPaneId: null,
  };
}

function mirrorActiveTab(tab: WorkspaceTab) {
  return {
    root: tab.root,
    panes: tab.panes,
    focusedPaneId: tab.focusedPaneId,
    lastActivePaneId: tab.lastActivePaneId,
    zoomedPaneId: tab.zoomedPaneId,
  };
}

function getActiveTab(tabs: WorkspaceTab[], activeTabId: string): WorkspaceTab {
  return tabs.find((t) => t.id === activeTabId) ?? tabs[0];
}

function replaceTab(tabs: WorkspaceTab[], updated: WorkspaceTab): WorkspaceTab[] {
  return tabs.map((t) => (t.id === updated.id ? updated : t));
}

/** A tab with no pane: allowed only as the sole tab (no empty canvas tab beside others). */
function isEmptyTab(tab: WorkspaceTab): boolean {
  return !tab.root;
}

/**
 * Removes the tab at `idx` from a list of 2+ tabs; when it was active, the
 * neighbour at the same index (or the previous one when it was last) becomes
 * active, as in a browser.
 */
function withoutTab(tabs: WorkspaceTab[], idx: number, activeTabId: string): { tabs: WorkspaceTab[]; active: WorkspaceTab } {
  const closingId = tabs[idx].id;
  const nextTabs = tabs.filter((t) => t.id !== closingId);
  const nextActiveId =
    activeTabId === closingId ? (nextTabs[Math.min(idx, nextTabs.length - 1)] ?? nextTabs[0]).id : activeTabId;
  return { tabs: nextTabs, active: getActiveTab(nextTabs, nextActiveId) };
}

/**
 * `tabs` with the tab at `from` moved to index `to` of the result (clamped to
 * the list); the same array when nothing moves. Every tab strip renders
 * `tabs` in order, so this is the one place tab order changes.
 */
export function moveTabInList<T>(tabs: readonly T[], from: number, to: number): readonly T[] {
  if (from < 0 || from >= tabs.length || !Number.isFinite(to)) return tabs;
  const target = Math.max(0, Math.min(tabs.length - 1, Math.trunc(to)));
  if (target === from) return tabs;
  const next = tabs.slice();
  const [moved] = next.splice(from, 1);
  next.splice(target, 0, moved);
  return next;
}

function isValidPlacement(v: unknown): v is TabRailPlacement {
  return v === "top" || v === "left" || v === "right" || v === "bottom";
}

function normalizeTabTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 120);
  return trimmed ? trimmed : null;
}

/**
 * The saved split tree with only panes that still resolve: a leaf whose pane
 * is gone (its primitive no longer registered, or its config invalid) or
 * repeated is dropped and its split collapses onto the sibling, so the rest
 * of the layout and its sizes survive. Malformed nodes are dropped the same way.
 */
function pruneLayout(node: unknown, validPanes: Set<string>, seen: Set<string> = new Set()): LayoutNode | null {
  if (!node || typeof node !== "object") return null;
  const r = node as Record<string, unknown>;
  if (r.type === "leaf") {
    if (typeof r.paneId !== "string" || !validPanes.has(r.paneId) || seen.has(r.paneId)) return null;
    seen.add(r.paneId);
    return { type: "leaf", paneId: r.paneId };
  }
  if (r.type !== "split") return null;
  const first = pruneLayout(r.first, validPanes, seen);
  const second = pruneLayout(r.second, validPanes, seen);
  if (!first || !second) return first ?? second;
  if (typeof r.id !== "string" || (r.direction !== "horizontal" && r.direction !== "vertical")) return null;
  return { type: "split", id: r.id, direction: r.direction, ratio: clampRatio(typeof r.ratio === "number" ? r.ratio : DEFAULT_SPLIT_RATIO), first, second };
}

function hydrateTabFields(
  registry: WidgetRegistry,
  raw: Record<string, unknown>,
  tabId: string,
  title: string | null,
  usedPaneIds: Set<string>,
): WorkspaceTab {
  const cleanPanes: Record<string, PaneInstance> = {};
  if (raw.panes && typeof raw.panes === "object") {
    for (const [id, item] of Object.entries(raw.panes as Record<string, unknown>)) {
      if (usedPaneIds.has(id)) continue;
      if (!item || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      // Layouts saved before the widget rename (v0.15) keep `componentId`.
      const widgetId = typeof p.widgetId === "string" ? p.widgetId : p.componentId;
      if (typeof widgetId !== "string") continue;
      const checked = registry.createInstance(
        id,
        widgetId,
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
  }
  const validIds = new Set(Object.keys(cleanPanes));
  let root: LayoutNode | null = pruneLayout(raw.root, validIds);
  const treeIds = new Set(collectPaneIds(root));
  for (const id of Object.keys(cleanPanes)) {
    if (!treeIds.has(id)) delete cleanPanes[id];
  }
  if (treeIds.size === 0) root = null;
  for (const id of treeIds) usedPaneIds.add(id);

  const focusedPaneId =
    typeof raw.focusedPaneId === "string" && treeIds.has(raw.focusedPaneId)
      ? raw.focusedPaneId
      : (collectPaneIds(root)[0] ?? null);
  const lastActivePaneId =
    typeof raw.lastActivePaneId === "string" && treeIds.has(raw.lastActivePaneId)
      ? raw.lastActivePaneId
      : focusedPaneId;
  const zoomedPaneId =
    typeof raw.zoomedPaneId === "string" && treeIds.has(raw.zoomedPaneId) ? raw.zoomedPaneId : null;

  return {
    id: tabId,
    title,
    root,
    panes: cleanPanes,
    focusedPaneId,
    lastActivePaneId,
    zoomedPaneId,
  };
}

const UNDO_STEPS = 50;

/** Whether two canvases have the same tabs, panes and sizes. Focus, zoom and what a pane shows by itself (a page it went to) are no layout. */
function sameLayout(a: readonly WorkspaceTab[], b: readonly WorkspaceTab[]): boolean {
  return (
    a.length === b.length &&
    a.every((t, i) => {
      const u = b[i];
      if (t === u) return true;
      const ids = Object.keys(t.panes);
      return (
        t.id === u.id &&
        t.title === u.title &&
        t.root === u.root &&
        ids.length === Object.keys(u.panes).length &&
        ids.every((id) => t.panes[id].widgetId === u.panes[id]?.widgetId)
      );
    })
  );
}

/** `to`, with the panes that are still open as they are now. */
function withLivePanes(to: PersistedWorkspace, now: PersistedWorkspace): PersistedWorkspace {
  const live = Object.assign({}, ...now.tabs.map((t) => t.panes)) as Record<string, PaneInstance>;
  return { ...to, tabs: to.tabs.map((t) => ({ ...t, panes: Object.fromEntries(Object.entries(t.panes).map(([id, p]) => [id, live[id]?.widgetId === p.widgetId ? live[id] : p])) })) };
}

export function createWorkspaceStore(registry: WidgetRegistry = createDefaultRegistry()) {
  const initialTab = makeEmptyTab("tab_1");
  /** Undo, redo and a profile's saved canvas are no change of their own. */
  let silent = false;
  const silently = (fn: () => void) => {
    silent = true;
    try {
      fn();
    } finally {
      silent = false;
    }
  };
  /** The split being resized: a drag is one change. */
  let resizing: string | null = null;
  let lastDrag: string | null = null;
  onResizeDragEnd(() => (lastDrag = null));
  const store = createStore<WorkspaceState>()((set, get) => ({
    registry,
    tabs: [initialTab],
    activeTabId: initialTab.id,
    tabRail: { ...DEFAULT_TAB_RAIL },
    ...mirrorActiveTab(initialTab),
    readiness: {},
    titles: {},
    removedWidgets: {},
    history: { undo: [], redo: [] },
    revision: 0,

    undo() {
      const { undo, redo } = get().history;
      const to = undo[undo.length - 1];
      if (!to) return false;
      const now = get().serialize();
      get().restore(withLivePanes(to, now));
      set({ history: { undo: undo.slice(0, -1), redo: [...redo, now] } });
      return true;
    },

    redo() {
      const { undo, redo } = get().history;
      const to = redo[redo.length - 1];
      if (!to) return false;
      const now = get().serialize();
      get().restore(withLivePanes(to, now));
      set({ history: { undo: [...undo, now], redo: redo.slice(0, -1) } });
      return true;
    },

    asOneStep(depth) {
      const { undo } = get().history;
      if (undo.length > depth + 1) set({ history: { undo: undo.slice(0, depth + 1), redo: [] } });
    },

    setStoreWidgetRemoved(widgetId, removed) {
      const cur = get().removedWidgets;
      if (Boolean(cur[widgetId]) === removed) return;
      const next = { ...cur };
      if (removed) next[widgetId] = true;
      else delete next[widgetId];
      set({ removedWidgets: next });
    },

    createTab(opts = {}) {
      const s = get();
      const id = nextId("tab", takenTabIds(s.tabs));
      const tab = makeEmptyTab(id, normalizeTabTitle(opts.title));
      const nextTabs = [...s.tabs, tab];
      const activate = opts.activate !== false;
      if (activate) {
        set({
          tabs: nextTabs,
          activeTabId: tab.id,
          ...mirrorActiveTab(tab),
        });
      } else {
        set({ tabs: nextTabs });
      }
      return tab;
    },

    selectTab(tabId) {
      const s = get();
      const target = s.tabs.find((t) => t.id === tabId);
      if (!target) return false;
      if (s.activeTabId === target.id) return true;
      set({
        activeTabId: target.id,
        ...mirrorActiveTab(target),
      });
      return true;
    },

    closeTab(tabId) {
      const s = get();
      const targetId = tabId ?? s.activeTabId;
      const idx = s.tabs.findIndex((t) => t.id === targetId);
      if (idx < 0) return false;
      const closing = s.tabs[idx];

      // Clean up transient readiness/titles for panes in the closing tab.
      const nextReadiness = { ...s.readiness };
      const nextTitles = { ...s.titles };
      for (const pid of Object.keys(closing.panes)) {
        delete nextReadiness[pid];
        delete nextTitles[pid];
      }

      if (s.tabs.length === 1) {
        // Last tab removed: retain a fresh blank usable canvas tab.
        if (!closing.root && Object.keys(closing.panes).length === 0 && closing.title === null) {
          return false;
        }
        const freshId = nextId("tab", takenTabIds(s.tabs));
        const fresh = makeEmptyTab(freshId);
        set({
          tabs: [fresh],
          activeTabId: fresh.id,
          ...mirrorActiveTab(fresh),
          readiness: nextReadiness,
          titles: nextTitles,
        });
        return true;
      }

      const { tabs: nextTabs, active: nextActive } = withoutTab(s.tabs, idx, s.activeTabId);
      set({
        tabs: nextTabs,
        activeTabId: nextActive.id,
        ...mirrorActiveTab(nextActive),
        readiness: nextReadiness,
        titles: nextTitles,
      });
      return true;
    },

    renameTab(tabId, title) {
      const s = get();
      const target = s.tabs.find((t) => t.id === tabId);
      if (!target) return false;
      const nextTitle = normalizeTabTitle(title);
      if (target.title === nextTitle) return true;
      const updated: WorkspaceTab = { ...target, title: nextTitle };
      set({ tabs: replaceTab(s.tabs, updated) });
      return true;
    },

    moveTab(tabId, toIndex) {
      const s = get();
      const from = s.tabs.findIndex((t) => t.id === tabId);
      if (from < 0) return false;
      const next = moveTabInList(s.tabs, from, toIndex);
      if (next !== s.tabs) set({ tabs: next as WorkspaceTab[] });
      return true;
    },

    setTabRailPlacement(placement) {
      if (!isValidPlacement(placement)) return;
      set((s) => (s.tabRail.placement === placement ? s : { tabRail: { ...s.tabRail, placement } }));
    },

    setTabRailCollapsed(collapsed) {
      const next = Boolean(collapsed);
      set((s) => (s.tabRail.collapsed === next ? s : { tabRail: { ...s.tabRail, collapsed: next } }));
    },

    toggleTabRailCollapsed() {
      set((s) => ({ tabRail: { ...s.tabRail, collapsed: !s.tabRail.collapsed } }));
    },

    openPaneInNewTab({ widgetId, bindings, config = {}, title = null, manifestRef }) {
      const s = get();
      const paneId = nextId("pane", takenPaneIds(s.tabs));
      const created = s.registry.createInstance(paneId, widgetId, bindings, config, manifestRef);
      if (!created.ok) return created;

      const pane = created.value;
      const tabId = nextId("tab", takenTabIds(s.tabs));
      const tab: WorkspaceTab = {
        id: tabId,
        title: normalizeTabTitle(title),
        root: { type: "leaf", paneId },
        panes: { [paneId]: pane },
        focusedPaneId: paneId,
        lastActivePaneId: paneId,
        zoomedPaneId: null,
      };
      set({
        // The new tab is never beside an empty one: an empty (sole or RC-created) tab gives way.
        tabs: [...s.tabs.filter((t) => !isEmptyTab(t)), tab],
        activeTabId: tab.id,
        ...mirrorActiveTab(tab),
      });
      return { ok: true, value: { tab, pane } };
    },

    openAutoSplitPane({ widgetId, bindings, config = {}, originPaneId, manifestRef }) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      const paneId = nextId("pane", takenPaneIds(s.tabs));
      const created = s.registry.createInstance(paneId, widgetId, bindings, config, manifestRef);
      if (!created.ok) return created;

      const pane = created.value;
      if (!active.root) {
        const updated: WorkspaceTab = {
          ...active,
          root: { type: "leaf", paneId },
          panes: { ...active.panes, [paneId]: pane },
          focusedPaneId: paneId,
          lastActivePaneId: paneId,
          zoomedPaneId: null,
        };
        set({
          tabs: replaceTab(s.tabs, updated),
          ...mirrorActiveTab(updated),
        });
        return { ok: true, value: { pane, position: "fill", anchorPaneId: null } };
      }

      const ids = collectPaneIds(active.root);
      const anchor =
        (originPaneId && hasPane(active.root, originPaneId) ? originPaneId : null) ??
        (active.focusedPaneId && hasPane(active.root, active.focusedPaneId) ? active.focusedPaneId : null) ??
        (active.lastActivePaneId && hasPane(active.root, active.lastActivePaneId) ? active.lastActivePaneId : null) ??
        ids[0];

      const position = defaultAutoSplitPosition(active.root, anchor);
      const splitId = nextId("split");
      const nextRoot = splitLeaf(active.root, anchor, paneId, position, splitId, DEFAULT_SPLIT_RATIO);

      const updated: WorkspaceTab = {
        ...active,
        root: nextRoot,
        panes: { ...active.panes, [paneId]: pane },
        focusedPaneId: paneId,
        lastActivePaneId: paneId,
        // Opening a link while zoomed restores the split layout so the new pane is visible.
        zoomedPaneId: null,
      };
      set({
        tabs: replaceTab(s.tabs, updated),
        ...mirrorActiveTab(updated),
      });
      return { ok: true, value: { pane, position, anchorPaneId: anchor } };
    },

    splitPaneManual({
      targetPaneId,
      position,
      widgetId,
      bindings,
      config = {},
      ratio = DEFAULT_SPLIT_RATIO,
      focus = true,
      manifestRef,
      requireAnchor = false,
    }) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      if (requireAnchor && (!active.root || !targetPaneId || !hasPane(active.root, targetPaneId))) {
        return {
          ok: false,
          error: {
            status: 404,
            code: "rc_not_found",
            message: "Target split pane is no longer available",
          },
        };
      }
      if (position === "replace" && targetPaneId && active.root && hasPane(active.root, targetPaneId)) {
        const created = s.registry.createInstance(targetPaneId, widgetId, bindings, config, manifestRef);
        if (!created.ok) return created;
        const pane = created.value;
        const updated: WorkspaceTab = {
          ...active,
          panes: { ...active.panes, [targetPaneId]: pane },
          ...(focus ? { focusedPaneId: targetPaneId, lastActivePaneId: targetPaneId } : {}),
        };
        set({
          tabs: replaceTab(s.tabs, updated),
          ...mirrorActiveTab(updated),
        });
        return { ok: true, value: { pane } };
      }
      const paneId = nextId("pane", takenPaneIds(s.tabs));
      const created = s.registry.createInstance(paneId, widgetId, bindings, config, manifestRef);
      if (!created.ok) return created;

      const pane = created.value;
      if (!active.root) {
        const updated: WorkspaceTab = {
          ...active,
          root: { type: "leaf", paneId },
          panes: { ...active.panes, [paneId]: pane },
          focusedPaneId: paneId,
          lastActivePaneId: paneId,
          zoomedPaneId: null,
        };
        set({
          tabs: replaceTab(s.tabs, updated),
          ...mirrorActiveTab(updated),
        });
        return { ok: true, value: { pane } };
      }

      const ids = collectPaneIds(active.root);
      const anchor =
        (targetPaneId && hasPane(active.root, targetPaneId) ? targetPaneId : null) ??
        (active.focusedPaneId && hasPane(active.root, active.focusedPaneId) ? active.focusedPaneId : null) ??
        ids[0];

      const effectivePos: SplitPosition = position === "replace" ? "right" : position;
      const splitId = nextId("split");
      const nextRoot = splitLeaf(active.root, anchor, paneId, effectivePos, splitId, ratio);
      const updated: WorkspaceTab = {
        ...active,
        root: nextRoot,
        panes: { ...active.panes, [paneId]: pane },
        ...(focus ? { focusedPaneId: paneId, lastActivePaneId: paneId } : {}),
        zoomedPaneId: null,
      };
      set({
        tabs: replaceTab(s.tabs, updated),
        ...mirrorActiveTab(updated),
      });
      return { ok: true, value: { pane } };
    },

    configurePane(paneId, input) {
      const s = get();
      const ownerTab = s.tabs.find((t) => paneId in t.panes);
      if (!ownerTab) {
        return { ok: false, error: { status: 404, code: "rc_not_found", message: `pane ${paneId} not found` } };
      }
      const current = ownerTab.panes[paneId];
      const res = s.registry.configureInstance(current, input);
      if (!res.ok) return res;
      const updated: WorkspaceTab = {
        ...ownerTab,
        panes: { ...ownerTab.panes, [paneId]: res.value.instance },
      };
      const nextTabs = replaceTab(s.tabs, updated);
      set({
        tabs: nextTabs,
        ...(ownerTab.id === s.activeTabId ? mirrorActiveTab(updated) : {}),
      });
      return res;
    },

    setPaneUiState(paneId, next) {
      const s = get();
      const ownerTab = s.tabs.find((t) => paneId in t.panes);
      if (!ownerTab) return false;
      const current = ownerTab.panes[paneId];
      const bounded = boundPaneUiState(next);
      if (!bounded) return false;
      const updated: WorkspaceTab = {
        ...ownerTab,
        panes: { ...ownerTab.panes, [paneId]: { ...current, uiState: bounded } },
      };
      set({
        tabs: replaceTab(s.tabs, updated),
        ...(ownerTab.id === s.activeTabId ? mirrorActiveTab(updated) : {}),
      });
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
      const active = getActiveTab(s.tabs, s.activeTabId);
      const target = paneId ?? active.focusedPaneId;
      if (!target) return false;
      const ownerTab = paneId ? s.tabs.find((t) => hasPane(t.root, target)) : active;
      if (!ownerTab || !ownerTab.root || !hasPane(ownerTab.root, target)) return false;

      const beforeIds = collectPaneIds(ownerTab.root);
      const idx = beforeIds.indexOf(target);
      const nextRoot = removeLeaf(ownerTab.root, target);
      const nextPanes = { ...ownerTab.panes };
      delete nextPanes[target];
      const nextReadiness = { ...s.readiness };
      delete nextReadiness[target];
      const nextTitles = { ...s.titles };
      delete nextTitles[target];

      const afterIds = collectPaneIds(nextRoot);
      let nextFocused = ownerTab.focusedPaneId === target ? null : ownerTab.focusedPaneId;
      if (nextFocused && !hasPane(nextRoot, nextFocused)) nextFocused = null;
      if (!nextFocused && afterIds.length > 0) {
        nextFocused = afterIds[Math.min(idx, afterIds.length - 1)] ?? afterIds[0];
      }

      const nextLastActive =
        ownerTab.lastActivePaneId && ownerTab.lastActivePaneId !== target && hasPane(nextRoot, ownerTab.lastActivePaneId)
          ? ownerTab.lastActivePaneId
          : nextFocused;
      const nextZoomed =
        ownerTab.zoomedPaneId === target || (ownerTab.zoomedPaneId && !hasPane(nextRoot, ownerTab.zoomedPaneId))
          ? null
          : ownerTab.zoomedPaneId;

      const updated: WorkspaceTab = {
        ...ownerTab,
        root: nextRoot,
        panes: nextPanes,
        focusedPaneId: nextFocused,
        lastActivePaneId: nextLastActive,
        zoomedPaneId: nextZoomed,
      };
      if (isEmptyTab(updated) && s.tabs.length > 1) {
        // No empty canvas tab beside others: closing a tab's last pane closes the tab.
        const { tabs: nextTabs, active: nextActive } = withoutTab(
          s.tabs,
          s.tabs.findIndex((t) => t.id === ownerTab.id),
          s.activeTabId,
        );
        set({
          tabs: nextTabs,
          activeTabId: nextActive.id,
          ...mirrorActiveTab(nextActive),
          readiness: nextReadiness,
          titles: nextTitles,
        });
        return true;
      }
      set({
        tabs: replaceTab(s.tabs, updated),
        ...(ownerTab.id === s.activeTabId ? mirrorActiveTab(updated) : {}),
        readiness: nextReadiness,
        titles: nextTitles,
      });
      return true;
    },

    focusPane(paneId) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      if (paneId === null) {
        if (active.focusedPaneId === null) return;
        const updated: WorkspaceTab = { ...active, focusedPaneId: null };
        set({ tabs: replaceTab(s.tabs, updated), focusedPaneId: null });
        return;
      }
      if (!hasPane(active.root, paneId)) return;
      if (active.focusedPaneId === paneId && active.lastActivePaneId === paneId) return;
      const updated: WorkspaceTab = { ...active, focusedPaneId: paneId, lastActivePaneId: paneId };
      set({
        tabs: replaceTab(s.tabs, updated),
        focusedPaneId: paneId,
        lastActivePaneId: paneId,
      });
    },

    focusDirection(dir) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      if (!active.root) return null;
      const from = active.focusedPaneId ?? active.lastActivePaneId ?? collectPaneIds(active.root)[0];
      if (!from) return null;
      const neighbor = findDirectionalNeighbor(active.root, from, dir);
      if (!neighbor) return null;
      const updated: WorkspaceTab = { ...active, focusedPaneId: neighbor, lastActivePaneId: neighbor };
      set({
        tabs: replaceTab(s.tabs, updated),
        focusedPaneId: neighbor,
        lastActivePaneId: neighbor,
      });
      return neighbor;
    },

    focusCycle(delta) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      const ids = collectPaneIds(active.root);
      if (ids.length === 0) return null;
      const cur = active.focusedPaneId ? ids.indexOf(active.focusedPaneId) : -1;
      const next = cur < 0 ? ids[0] : ids[(cur + delta + ids.length) % ids.length];
      const updated: WorkspaceTab = { ...active, focusedPaneId: next, lastActivePaneId: next };
      set({
        tabs: replaceTab(s.tabs, updated),
        focusedPaneId: next,
        lastActivePaneId: next,
      });
      return next;
    },

    resizeSplit(splitId, ratio) {
      resizing = isResizeDragging() ? splitId : null;
      set((s) => {
        const active = getActiveTab(s.tabs, s.activeTabId);
        const nextRoot = resizeTreeSplit(active.root, splitId, ratio);
        if (nextRoot === active.root) return s;
        const updated: WorkspaceTab = { ...active, root: nextRoot };
        return {
          tabs: replaceTab(s.tabs, updated),
          root: nextRoot,
        };
      });
    },

    resizeFocusedStep(dir) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      if (!active.root || !active.focusedPaneId) return;
      const axis = dir === "left" || dir === "right" ? "horizontal" : "vertical";
      const enc = findEnclosingSplit(active.root, active.focusedPaneId, axis);
      if (!enc) return;
      const sign = dir === "right" || dir === "down" ? 1 : -1;
      const delta = enc.inFirst ? sign * RESIZE_STEP : -sign * RESIZE_STEP;
      const nextRoot = resizeTreeSplit(active.root, enc.splitId, enc.ratio + delta);
      const updated: WorkspaceTab = { ...active, root: nextRoot };
      set({
        tabs: replaceTab(s.tabs, updated),
        root: nextRoot,
      });
    },

    swapPanes(paneA, paneB) {
      set((s) => {
        const active = getActiveTab(s.tabs, s.activeTabId);
        const nextRoot = swapLeaves(active.root, paneA, paneB);
        if (nextRoot === active.root) return s;
        const updated: WorkspaceTab = { ...active, root: nextRoot };
        return {
          tabs: replaceTab(s.tabs, updated),
          root: nextRoot,
        };
      });
    },

    toggleZoom(paneId) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      const target = paneId ?? active.focusedPaneId;
      if (!target || !hasPane(active.root, target)) return;
      const updated: WorkspaceTab =
        active.zoomedPaneId === target
          ? { ...active, zoomedPaneId: null }
          : { ...active, zoomedPaneId: target, focusedPaneId: target, lastActivePaneId: target };
      set({
        tabs: replaceTab(s.tabs, updated),
        ...mirrorActiveTab(updated),
      });
    },

    setZoom(paneId) {
      const s = get();
      const active = getActiveTab(s.tabs, s.activeTabId);
      if (paneId === null) {
        const updated: WorkspaceTab = { ...active, zoomedPaneId: null };
        set({ tabs: replaceTab(s.tabs, updated), zoomedPaneId: null });
        return;
      }
      if (!hasPane(active.root, paneId)) return;
      const updated: WorkspaceTab = { ...active, zoomedPaneId: paneId, focusedPaneId: paneId, lastActivePaneId: paneId };
      set({
        tabs: replaceTab(s.tabs, updated),
        ...mirrorActiveTab(updated),
      });
    },

    serialize(): PersistedWorkspace {
      const s = get();
      const storeManifests = s.registry
        .list()
        .filter((r) => r.manifest.source === "store" && !s.removedWidgets[r.manifest.id])
        .map((r) => r.manifest);
      return {
        version: 2,
        tabs: s.tabs,
        activeTabId: s.activeTabId,
        tabRail: s.tabRail,
        ...(storeManifests.length > 0 ? { storeManifests } : {}),
      };
    },

    hydrate(raw) {
      silently(() => load(raw));
      set({ history: { undo: [], redo: [] } });
    },

    restore(raw) {
      const before = get();
      const was = before.serialize();
      silently(() => load(raw));
      const stay = (id: string) => {
        const old = before.tabs.find((t) => id in t.panes)?.panes[id];
        const now = get().tabs.find((t) => id in t.panes)?.panes[id];
        return !!old && !!now && old.widgetId === now.widgetId && old.version === now.version && old.entryRef === now.entryRef;
      };
      const kept = <T>(of: Record<string, T>) => Object.fromEntries(Object.entries(of).filter(([id]) => stay(id)));
      set({
        readiness: kept(before.readiness),
        titles: kept(before.titles),
        removedWidgets: before.removedWidgets,
        history: { undo: [...before.history.undo, was].slice(-UNDO_STEPS), redo: [] },
        revision: before.revision + 1,
      });
    },

    restore(raw) {
      const before = get();
      before.hydrate(raw);
      const stay = (id: string) => {
        const was = before.tabs.find((t) => id in t.panes)?.panes[id];
        const now = get().tabs.find((t) => id in t.panes)?.panes[id];
        return !!was && !!now && was.widgetId === now.widgetId && was.version === now.version && was.entryRef === now.entryRef;
      };
      const kept = <T>(of: Record<string, T>) => Object.fromEntries(Object.entries(of).filter(([id]) => stay(id)));
      set({ readiness: kept(before.readiness), titles: kept(before.titles), removedWidgets: before.removedWidgets });
    },

    reset() {
      silently(() => blank());
      set({ history: { undo: [], redo: [] } });
    },
  }));
  const blank = () => {
    const fresh = makeEmptyTab("tab_1");
    store.setState({
      tabs: [fresh],
      activeTabId: fresh.id,
      tabRail: { ...DEFAULT_TAB_RAIL },
      ...mirrorActiveTab(fresh),
      readiness: {},
      titles: {},
      removedWidgets: {},
    });
  };
  const load = (raw: unknown) => {
    const { getState: get, setState: set } = store;
    const s = get();
    if (!raw || typeof raw !== "object") {
      blank();
      return;
    }
    const r = raw as Record<string, unknown>;
    if (Array.isArray(r.storeManifests)) {
      for (const m of r.storeManifests) {
        s.registry.registerStore(m);
      }
    }

    // Lossless migration from v1 single-canvas persisted workspace -> initial tab_1.
    if (r.version === 1) {
      if (!r.panes || typeof r.panes !== "object") {
        blank();
        return;
      }
      const usedPaneIds = new Set<string>();
      const tab = hydrateTabFields(s.registry, r, "tab_1", null, usedPaneIds);
      set({
        tabs: [tab],
        activeTabId: tab.id,
        tabRail: { ...DEFAULT_TAB_RAIL },
        ...mirrorActiveTab(tab),
        readiness: {},
        titles: {},
        removedWidgets: {},
      });
      return;
    }

    if (r.version !== 2 || !Array.isArray(r.tabs)) {
      blank();
      return;
    }

    const usedTabIds = new Set<string>();
    const usedPaneIds = new Set<string>();
    const loadedTabs: WorkspaceTab[] = [];

    for (const rawTab of r.tabs) {
      if (!rawTab || typeof rawTab !== "object") continue;
      const t = rawTab as Record<string, unknown>;
      const candidateId = typeof t.id === "string" && t.id.trim() ? t.id.trim() : nextId("tab", usedTabIds);
      const tabId = usedTabIds.has(candidateId) ? nextId("tab", usedTabIds) : candidateId;
      usedTabIds.add(tabId);
      loadedTabs.push(hydrateTabFields(s.registry, t, tabId, normalizeTabTitle(t.title), usedPaneIds));
    }

    // Drop empty tabs (saved empty, or every pane gone) unless nothing else is left;
    // a dropped active tab hands over to its neighbour, as on close.
    const cleanTabs = loadedTabs.filter((t) => !isEmptyTab(t));
    const rawActiveIdx = loadedTabs.findIndex((t) => t.id === r.activeTabId);
    let activeTabId: string;
    if (cleanTabs.length === 0) {
      const kept = loadedTabs[Math.max(rawActiveIdx, 0)] ?? makeEmptyTab("tab_1");
      cleanTabs.push(kept);
      activeTabId = kept.id;
    } else if (rawActiveIdx < 0) {
      activeTabId = cleanTabs[0].id;
    } else {
      const nonEmptyBefore = loadedTabs.slice(0, rawActiveIdx).filter((t) => !isEmptyTab(t)).length;
      activeTabId = isEmptyTab(loadedTabs[rawActiveIdx])
        ? cleanTabs[Math.min(nonEmptyBefore, cleanTabs.length - 1)].id
        : loadedTabs[rawActiveIdx].id;
    }

    const rawRail = r.tabRail && typeof r.tabRail === "object" ? (r.tabRail as Record<string, unknown>) : {};
    const tabRail: TabRailConfig = {
      placement: isValidPlacement(rawRail.placement) ? rawRail.placement : DEFAULT_TAB_RAIL.placement,
      collapsed: typeof rawRail.collapsed === "boolean" ? rawRail.collapsed : DEFAULT_TAB_RAIL.collapsed,
    };

    const active = getActiveTab(cleanTabs, activeTabId);
    set({
      tabs: cleanTabs,
      activeTabId: active.id,
      tabRail,
      ...mirrorActiveTab(active),
      readiness: {},
      titles: {},
      removedWidgets: {},
    });
  };
  store.subscribe((cur, prev) => {
    if (silent || (cur.tabs === prev.tabs && cur.tabRail === prev.tabRail)) return;
    if (cur.tabRail === prev.tabRail && sameLayout(cur.tabs, prev.tabs)) return;
    const { undo } = prev.history;
    const drag = resizing;
    resizing = null;
    if (drag !== null && drag === lastDrag && undo.length) {
      store.setState({ revision: prev.revision + 1 });
      return;
    }
    lastDrag = drag;
    const before: PersistedWorkspace = { ...cur.serialize(), tabs: prev.tabs, activeTabId: prev.activeTabId, tabRail: prev.tabRail };
    store.setState({ history: { undo: [...undo, before].slice(-UNDO_STEPS), redo: [] }, revision: prev.revision + 1 });
  });
  return store;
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
