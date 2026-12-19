/**
 * Model-Based Test (MBT) for multi-tab Canvas Workspace store:
 * randomized sequences of tab creation, selection, rename, close, independent
 * split trees/focus/zoom, four-edge rail placement, vertical rail collapse,
 * lossless v1 -> v2 migration, and serialize/hydrate restart round-trips.
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtConfig } from "@axe-os/ui/testing";
import { collectPaneIds, hasPane } from "../../shared/canvas/split-tree";
import {
  createWorkspaceStore,
  type PersistedWorkspaceV1,
  type TabRailPlacement,
  type WorkspaceStoreApi,
} from "../workspace-store";

type ModelTab = {
  id: string;
  title: string | null;
  paneIds: string[];
  focusedPaneId: string | null;
  zoomedPaneId: string | null;
};

type Model = {
  tabs: ModelTab[];
  activeTabId: string;
  placement: TabRailPlacement;
  collapsed: boolean;
};

type Real = {
  store: WorkspaceStoreApi;
};

const SEED = Number(process.env.AXE_MBT_SEED ?? 20261219);
const config = mbtConfig({ cases: 120, seed: SEED });
const PLACEMENTS: TabRailPlacement[] = ["top", "left", "right", "bottom"];

const cov = new Coverage("workspace-tabs", {
  states: ["single_empty", "single_populated", "multi_tab", "vertical_collapsed"],
  transitions: [
    "create_tab",
    "select_tab",
    "close_tab",
    "rename_tab",
    "open_pane",
    "open_pane_new_tab",
    "close_pane",
    "toggle_zoom",
    "set_placement",
    "toggle_collapsed",
    "restart_roundtrip",
    "migrate_v1",
  ],
  invariants: [
    "at_least_one_tab",
    "active_tab_exists",
    "active_mirrors_match",
    "unique_pane_ids",
    "model_matches_real",
  ],
});

function stateOf(m: Model): string {
  if ((m.placement === "left" || m.placement === "right") && m.collapsed) return "vertical_collapsed";
  if (m.tabs.length > 1) return "multi_tab";
  return m.tabs[0].paneIds.length > 0 ? "single_populated" : "single_empty";
}

function checkInvariants(m: Model, r: Real) {
  const s = r.store.getState();

  expect(s.tabs.length).toBeGreaterThanOrEqual(1);
  cov.invariant("at_least_one_tab");

  const active = s.tabs.find((t) => t.id === s.activeTabId);
  expect(active).toBeDefined();
  cov.invariant("active_tab_exists");

  expect(s.root).toEqual(active!.root);
  expect(s.panes).toEqual(active!.panes);
  expect(s.focusedPaneId).toBe(active!.focusedPaneId);
  expect(s.zoomedPaneId).toBe(active!.zoomedPaneId);
  expect(s.autoSplitCount).toBe(active!.autoSplitCount);
  cov.invariant("active_mirrors_match");

  const seenPanes = new Set<string>();
  for (const t of s.tabs) {
    for (const pid of Object.keys(t.panes)) {
      expect(seenPanes.has(pid)).toBe(false);
      seenPanes.add(pid);
      expect(hasPane(t.root, pid)).toBe(true);
    }
    expect(collectPaneIds(t.root).length).toBe(Object.keys(t.panes).length);
  }
  cov.invariant("unique_pane_ids");

  expect(s.tabs.length).toBe(m.tabs.length);
  expect(s.activeTabId).toBe(m.activeTabId);
  expect(s.tabRail.placement).toBe(m.placement);
  expect(s.tabRail.collapsed).toBe(m.collapsed);
  for (let i = 0; i < m.tabs.length; i++) {
    expect(s.tabs[i].id).toBe(m.tabs[i].id);
    expect(s.tabs[i].title).toBe(m.tabs[i].title);
    expect(collectPaneIds(s.tabs[i].root)).toEqual(m.tabs[i].paneIds);
    expect(s.tabs[i].focusedPaneId).toBe(m.tabs[i].focusedPaneId);
    expect(s.tabs[i].zoomedPaneId).toBe(m.tabs[i].zoomedPaneId);
  }
  cov.invariant("model_matches_real");
}

function syncModelFromReal(m: Model, r: Real) {
  const s = r.store.getState();
  m.tabs = s.tabs.map((t) => ({
    id: t.id,
    title: t.title,
    paneIds: collectPaneIds(t.root),
    focusedPaneId: t.focusedPaneId,
    zoomedPaneId: t.zoomedPaneId,
  }));
  m.activeTabId = s.activeTabId;
  m.placement = s.tabRail.placement;
  m.collapsed = s.tabRail.collapsed;
}

abstract class TabCmd implements fc.Command<Model, Real> {
  abstract readonly name: string;
  check: (m: Readonly<Model>) => boolean = () => true;
  abstract apply(m: Model, r: Real): void;
  run(m: Model, r: Real): void {
    const before = stateOf(m);
    this.apply(m, r);
    const after = stateOf(m);
    cov.state(after);
    cov.transition(before, this.name, after);
    checkInvariants(m, r);
  }
  toString(): string {
    return this.name;
  }
}

class CreateTabCmd extends TabCmd {
  name = "create_tab";
  constructor(
    readonly title: string | null,
    readonly activate: boolean,
  ) {
    super();
  }
  check = (m: Readonly<Model>) => m.tabs.length < 8;
  apply(m: Model, r: Real) {
    const tab = r.store.getState().createTab({ title: this.title, activate: this.activate });
    m.tabs.push({
      id: tab.id,
      title: tab.title,
      paneIds: [],
      focusedPaneId: null,
      zoomedPaneId: null,
    });
    if (this.activate) m.activeTabId = tab.id;
  }
}

class SelectTabCmd extends TabCmd {
  name = "select_tab";
  constructor(readonly idx: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.tabs.length > 1;
  apply(m: Model, r: Real) {
    const target = m.tabs[this.idx % m.tabs.length];
    expect(r.store.getState().selectTab(target.id)).toBe(true);
    m.activeTabId = target.id;
  }
}

class CloseTabCmd extends TabCmd {
  name = "close_tab";
  constructor(readonly idx: number) {
    super();
  }
  apply(m: Model, r: Real) {
    const target = m.tabs[this.idx % m.tabs.length];
    const wasSingleEmpty = m.tabs.length === 1 && target.paneIds.length === 0 && target.title === null;
    const closed = r.store.getState().closeTab(target.id);
    expect(closed).toBe(!wasSingleEmpty);
    syncModelFromReal(m, r);
  }
}

class RenameTabCmd extends TabCmd {
  name = "rename_tab";
  constructor(
    readonly idx: number,
    readonly nextTitle: string | null,
  ) {
    super();
  }
  apply(m: Model, r: Real) {
    const target = m.tabs[this.idx % m.tabs.length];
    expect(r.store.getState().renameTab(target.id, this.nextTitle)).toBe(true);
    target.title = this.nextTitle && this.nextTitle.trim() ? this.nextTitle.trim() : null;
  }
}

class OpenPaneCmd extends TabCmd {
  name = "open_pane";
  constructor(readonly docNum: number) {
    super();
  }
  check = (m: Readonly<Model>) => {
    const cur = m.tabs.find((t) => t.id === m.activeTabId)!;
    return cur.paneIds.length < 4;
  };
  apply(m: Model, r: Real) {
    const res = r.store.getState().openAutoSplitPane({
      componentId: "axe.doc",
      bindings: { path: `notes/doc-${this.docNum}.md` },
    });
    expect(res.ok).toBe(true);
    syncModelFromReal(m, r);
  }
}

class OpenPaneNewTabCmd extends TabCmd {
  name = "open_pane_new_tab";
  constructor(readonly taskId: number) {
    super();
  }
  check = (m: Readonly<Model>) => m.tabs.length < 8;
  apply(m: Model, r: Real) {
    const res = r.store.getState().openPaneInNewTab({
      componentId: "axe.task",
      bindings: { taskId: this.taskId },
    });
    expect(res.ok).toBe(true);
    syncModelFromReal(m, r);
  }
}

class ClosePaneCmd extends TabCmd {
  name = "close_pane";
  check = (m: Readonly<Model>) => {
    const cur = m.tabs.find((t) => t.id === m.activeTabId)!;
    return cur.paneIds.length > 0;
  };
  apply(m: Model, r: Real) {
    expect(r.store.getState().closePane()).toBe(true);
    syncModelFromReal(m, r);
  }
}

class ToggleZoomCmd extends TabCmd {
  name = "toggle_zoom";
  check = (m: Readonly<Model>) => {
    const cur = m.tabs.find((t) => t.id === m.activeTabId)!;
    return cur.paneIds.length > 0;
  };
  apply(m: Model, r: Real) {
    r.store.getState().toggleZoom();
    syncModelFromReal(m, r);
  }
}

class SetPlacementCmd extends TabCmd {
  name = "set_placement";
  constructor(readonly placement: TabRailPlacement) {
    super();
  }
  apply(m: Model, r: Real) {
    r.store.getState().setTabRailPlacement(this.placement);
    m.placement = this.placement;
  }
}

class ToggleCollapsedCmd extends TabCmd {
  name = "toggle_collapsed";
  apply(m: Model, r: Real) {
    r.store.getState().toggleTabRailCollapsed();
    m.collapsed = !m.collapsed;
  }
}

class RestartRoundtripCmd extends TabCmd {
  name = "restart_roundtrip";
  apply(m: Model, r: Real) {
    const snap = JSON.parse(JSON.stringify(r.store.getState().serialize()));
    const fresh = createWorkspaceStore();
    fresh.getState().hydrate(snap);
    r.store = fresh;
    // All tabs, activeTabId, pane layouts, focus, zoom, and tabRail survive restart identically.
    checkInvariants(m, r);
  }
}

class MigrateV1Cmd extends TabCmd {
  name = "migrate_v1";
  constructor(readonly docNum: number) {
    super();
  }
  apply(m: Model, r: Real) {
    const legacy: PersistedWorkspaceV1 = {
      version: 1,
      root: { type: "leaf", paneId: `legacy_${this.docNum}` },
      panes: {
        [`legacy_${this.docNum}`]: {
          paneId: `legacy_${this.docNum}`,
          componentId: "axe.doc",
          version: "1.0.0",
          configRev: 2,
          bindings: { path: `legacy/doc-${this.docNum}.md` },
          config: { railTab: "info", tocOpen: true },
        },
      },
      focusedPaneId: `legacy_${this.docNum}`,
      lastActivePaneId: `legacy_${this.docNum}`,
      zoomedPaneId: null,
      autoSplitCount: 3,
    };
    const fresh = createWorkspaceStore();
    fresh.getState().hydrate(legacy);
    r.store = fresh;
    syncModelFromReal(m, r);
  }
}

describe("Canvas Workspace Tabs (MBT)", () => {
  it("preserves tab isolation, persistence, v1 migration, and rail invariants over generated sequences", () => {
    const cmds = fc.commands(
      [
        fc.record({ title: fc.option(fc.constantFrom("Design", "Specs", "   "), { nil: null }), activate: fc.boolean() }).map(
          ({ title, activate }) => new CreateTabCmd(title, activate),
        ),
        fc.nat(10).map((i) => new SelectTabCmd(i)),
        fc.nat(10).map((i) => new CloseTabCmd(i)),
        fc.record({ idx: fc.nat(10), title: fc.option(fc.constantFrom("Alpha", "Long Workspace Tab Title", ""), { nil: null }) }).map(
          ({ idx, title }) => new RenameTabCmd(idx, title),
        ),
        fc.integer({ min: 1, max: 20 }).map((n) => new OpenPaneCmd(n)),
        fc.integer({ min: 1, max: 50 }).map((n) => new OpenPaneNewTabCmd(n)),
        fc.constant(new ClosePaneCmd()),
        fc.constant(new ToggleZoomCmd()),
        fc.constantFrom(...PLACEMENTS).map((p) => new SetPlacementCmd(p)),
        fc.constant(new ToggleCollapsedCmd()),
        fc.constant(new RestartRoundtripCmd()),
        fc.integer({ min: 1, max: 5 }).map((n) => new MigrateV1Cmd(n)),
      ],
      { maxCommands: 24 },
    );

    fc.assert(
      fc.property(cmds, (seq) => {
        const store = createWorkspaceStore();
        const s = store.getState();
        const model: Model = {
          tabs: [{ id: s.activeTabId, title: null, paneIds: [], focusedPaneId: null, zoomedPaneId: null }],
          activeTabId: s.activeTabId,
          placement: "top",
          collapsed: false,
        };
        const real: Real = { store };
        cov.state(stateOf(model));
        fc.modelRun(() => ({ model, real }), seq);
      }),
      { numRuns: config.cases, seed: config.seed },
    );

    const missing = cov.missing();
    expect(missing.states).toEqual([]);
    expect(missing.invariants).toEqual([]);
  });
});
