/** Undo and redo of the canvas's layout (workspace-store.ts `history`). */
import { describe, expect, it } from "vitest";
import { collectPaneIds } from "../shared/canvas/split-tree";
import { beginResizeDrag, endResizeDrag } from "./resize-drag";
import { createWorkspaceStore } from "./workspace-store";

const setup = () => {
  const ws = createWorkspaceStore();
  const open = (widgetId: string) => {
    const r = ws.getState().openAutoSplitPane({ widgetId, bindings: {}, config: {} });
    if (!r.ok) throw new Error(r.error.message);
    return r.value.pane.paneId;
  };
  return { ws, open, s: () => ws.getState(), panes: () => collectPaneIds(ws.getState().root) };
};

describe("canvas undo", () => {
  it("takes back opening, closing, moving and tabs, one at a time, and does them again", () => {
    const t = setup();
    const a = t.open("axe.tasks");
    const b = t.open("axe.pulse");
    t.s().swapPanes(a, b);
    t.s().closePane(a);
    t.s().openPaneInNewTab({ widgetId: "axe.runs", bindings: {}, config: {} });
    expect(t.s().tabs).toHaveLength(2);
    expect(t.s().undo()).toBe(true);
    expect(t.panes()).toEqual([b]);
    t.s().undo();
    expect(t.panes()).toEqual([b, a]);
    t.s().undo();
    expect(t.panes()).toEqual([a, b]);
    t.s().undo();
    t.s().undo();
    expect(t.panes()).toEqual([]);
    expect(t.s().undo()).toBe(false);
    for (let i = 0; i < 5; i++) expect(t.s().redo()).toBe(true);
    expect(t.s().redo()).toBe(false);
    expect(t.s().tabs).toHaveLength(2);
  });

  it("counts a drag as one change, and focus, zoom and a pane's own page as none", () => {
    const t = setup();
    const a = t.open("axe.tasks");
    t.open("axe.pulse");
    const steps = () => t.s().history.undo.length;
    const before = steps();
    const root = t.s().root as { id: string; ratio: number };
    for (const ratios of [[0.4, 0.3, 0.6], [0.7, 0.2]]) {
      beginResizeDrag();
      for (const r of ratios) t.s().resizeSplit(root.id, r);
      endResizeDrag();
    }
    expect(steps()).toBe(before + 2);
    t.s().focusPane(a);
    t.s().setZoom(a);
    t.s().setZoom(null);
    t.s().setPaneUiState(a, { tab: "done" });
    t.s().configurePane(a, { mode: "patch", config: {} });
    expect(steps()).toBe(before + 2);
    t.s().undo();
    expect((t.s().root as unknown as { ratio: number }).ratio).toBe(0.6);
    // What the pane remembers since stays.
    expect(t.s().panes[a].uiState).toEqual({ tab: "done" });
  });

  it("starts again with a profile's saved canvas, and a new change ends what could be done again", () => {
    const t = setup();
    t.open("axe.tasks");
    const saved = t.s().serialize();
    t.s().undo();
    t.open("axe.pulse");
    expect(t.s().redo()).toBe(false);
    t.s().hydrate(saved);
    expect(t.s().undo()).toBe(false);
    t.open("axe.pulse");
    const was = t.s().revision;
    t.s().restore(saved);
    expect(t.s().revision).toBeGreaterThan(was);
    t.s().undo();
    expect(t.panes()).toHaveLength(2);
  });

  it("makes one step of several changes", () => {
    const t = setup();
    const depth = t.s().history.undo.length;
    t.open("axe.tasks");
    t.open("axe.pulse");
    t.s().asOneStep(depth);
    t.s().undo();
    expect(t.panes()).toEqual([]);
  });
});
