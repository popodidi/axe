/**
 * Restoring a saved canvas (`workspaces.json`) whose panes no longer all
 * resolve (task 4157): a pane whose primitive is gone is dropped, its split
 * collapses onto the sibling, and the other panes, tabs and sizes survive.
 */
import { describe, expect, it } from "vitest";
import { collectPaneIds } from "../../shared/canvas/split-tree";
import { createWorkspaceStore } from "../workspace-store";

const pane = (paneId: string, widgetId: string, bindings: Record<string, unknown>) => ({
  paneId,
  widgetId,
  version: "1.0.0",
  configRev: 1,
  bindings,
  config: {},
});

const saved = {
  version: 2,
  activeTabId: "tab_2",
  tabRail: { placement: "left", collapsed: false },
  tabs: [
    {
      id: "tab_1",
      title: "Docs",
      root: {
        type: "split",
        id: "split_1",
        direction: "horizontal",
        ratio: 0.3,
        first: { type: "leaf", paneId: "pane_1" },
        second: {
          type: "split",
          id: "split_2",
          direction: "vertical",
          ratio: 0.6,
          first: { type: "leaf", paneId: "pane_gone" },
          second: { type: "leaf", paneId: "pane_2" },
        },
      },
      panes: {
        pane_1: pane("pane_1", "axe.doc", { path: "notes/a.md" }),
        pane_gone: pane("pane_gone", "axe.no-longer-registered", {}),
        pane_2: pane("pane_2", "axe.task", { taskId: 7 }),
      },
      focusedPaneId: "pane_gone",
      lastActivePaneId: "pane_gone",
      zoomedPaneId: "pane_gone",
    },
    {
      id: "tab_2",
      title: "Tasks",
      root: { type: "leaf", paneId: "pane_3" },
      panes: { pane_3: pane("pane_3", "axe.task", { taskId: 8 }) },
      focusedPaneId: "pane_3",
      lastActivePaneId: "pane_3",
      zoomedPaneId: null,
    },
  ],
};

describe("canvas hydrate with a missing pane target", () => {
  it("drops only the pane that no longer resolves", () => {
    const ws = createWorkspaceStore();
    ws.getState().hydrate(structuredClone(saved));
    const s = ws.getState();
    expect(s.tabs.map((t) => t.id)).toEqual(["tab_1", "tab_2"]);
    expect(s.activeTabId).toBe("tab_2");
    expect(s.tabRail.placement).toBe("left");
    const t1 = s.tabs[0];
    expect(collectPaneIds(t1.root)).toEqual(["pane_1", "pane_2"]);
    expect(t1.root).toEqual({
      type: "split",
      id: "split_1",
      direction: "horizontal",
      ratio: 0.3,
      first: { type: "leaf", paneId: "pane_1" },
      second: { type: "leaf", paneId: "pane_2" },
    });
    expect(Object.keys(t1.panes).sort()).toEqual(["pane_1", "pane_2"]);
    expect(t1.focusedPaneId).toBe("pane_1");
    expect(t1.zoomedPaneId).toBeNull();
    expect(s.tabs[1].panes.pane_3.bindings).toEqual({ taskId: 8 });
  });

  it("restores panes saved before the widget rename under `componentId`", () => {
    const legacy = structuredClone(saved) as unknown as { tabs: { panes: Record<string, Record<string, unknown>> }[] };
    for (const tab of legacy.tabs) {
      for (const p of Object.values(tab.panes)) {
        p.componentId = p.widgetId;
        delete p.widgetId;
      }
    }
    const ws = createWorkspaceStore();
    ws.getState().hydrate(legacy);
    const s = ws.getState();
    expect(Object.keys(s.tabs[0].panes).sort()).toEqual(["pane_1", "pane_2"]);
    expect(s.tabs[1].panes.pane_3.widgetId).toBe("axe.task");
    expect(JSON.stringify(ws.getState().serialize())).not.toContain("componentId");
  });

  it("round-trips a 2-pane split and 2 tabs through serialize", () => {
    const a = createWorkspaceStore();
    a.getState().hydrate(structuredClone(saved));
    const b = createWorkspaceStore();
    b.getState().hydrate(JSON.parse(JSON.stringify(a.getState().serialize())));
    expect(b.getState().serialize()).toEqual(a.getState().serialize());
  });

  it("drops a tab when every pane is gone beside other tabs; defaults on corrupt data", () => {
    const ws = createWorkspaceStore();
    const broken = structuredClone(saved);
    broken.tabs[1].panes = { pane_3: pane("pane_3", "axe.gone", {}) };
    ws.getState().hydrate(broken);
    expect(ws.getState().tabs.map((t) => t.id)).toEqual([broken.tabs[0].id]);
    expect(ws.getState().root).not.toBeNull();
    ws.getState().hydrate("garbage");
    expect(ws.getState().tabs.map((t) => t.id)).toEqual(["tab_1"]);
    ws.getState().hydrate({ version: 3, tabs: [] });
    expect(ws.getState().tabs[0].root).toBeNull();
  });
});
