// @vitest-environment jsdom
/**
 * Reordering canvas workspace tabs: the `moveTab` reducer (one source of
 * order for every tab strip, persisted with the tabs), and the rail's drag
 * (pointer threshold, insertion line, click suppression, Escape cancel) and
 * Alt+Arrow keyboard moves.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceStore, moveTabInList, type WorkspaceTab } from "../workspace-store";
import { CanvasTabRail, TAB_DRAG_THRESHOLD_PX, dropIndexFor } from "./canvas-tab-rail";

function storeWithTabs(n: number) {
  const store = createWorkspaceStore();
  for (let i = 0; i < n; i++) {
    const r = store.getState().openPaneInNewTab({ widgetId: "axe.doc", bindings: { path: `notes/${i}.md` } });
    if (!r.ok) throw new Error("open failed");
  }
  return store;
}

const ids = (tabs: readonly WorkspaceTab[]) => tabs.map((t) => t.id);

describe("moveTabInList", () => {
  const list = ["a", "b", "c", "d"];

  it("moves up, down, to first and to last", () => {
    expect(moveTabInList(list, 2, 1)).toEqual(["a", "c", "b", "d"]);
    expect(moveTabInList(list, 1, 2)).toEqual(["a", "c", "b", "d"]);
    expect(moveTabInList(list, 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveTabInList(list, 0, 3)).toEqual(["b", "c", "d", "a"]);
  });

  it("clamps the target and returns the same list when nothing moves", () => {
    expect(moveTabInList(list, 0, -5)).toBe(list);
    expect(moveTabInList(list, 3, 99)).toBe(list);
    expect(moveTabInList(list, 1, 1)).toBe(list);
    expect(moveTabInList(list, 9, 0)).toBe(list);
    expect(moveTabInList(list, 1, Number.NaN)).toBe(list);
    expect(moveTabInList(list, 1, 99)).toEqual(["a", "c", "d", "b"]);
  });
});

describe("workspace moveTab", () => {
  it("reorders tabs without changing the active tab or its panes", () => {
    const store = storeWithTabs(3);
    const before = store.getState();
    const [t1, t2, t3] = ids(before.tabs);
    const activeRoot = before.root;
    expect(before.activeTabId).toBe(t3);

    expect(store.getState().moveTab(t3, 0)).toBe(true);
    expect(ids(store.getState().tabs)).toEqual([t3, t1, t2]);
    expect(store.getState().activeTabId).toBe(t3);
    expect(store.getState().root).toBe(activeRoot);

    // Down one, then past the end (stays last).
    store.getState().moveTab(t3, 1);
    expect(ids(store.getState().tabs)).toEqual([t1, t3, t2]);
    store.getState().moveTab(t3, 10);
    expect(ids(store.getState().tabs)).toEqual([t1, t2, t3]);
  });

  it("is a no-op for an unknown tab or the same slot (no state change)", () => {
    const store = storeWithTabs(2);
    const tabs = store.getState().tabs;
    expect(store.getState().moveTab("tab_missing", 0)).toBe(false);
    expect(store.getState().moveTab(tabs[0].id, 0)).toBe(true);
    expect(store.getState().tabs).toBe(tabs);
  });

  it("persists the order: serialize then hydrate keeps it (as after an app restart)", () => {
    const store = storeWithTabs(3);
    const [t1, t2, t3] = ids(store.getState().tabs);
    store.getState().moveTab(t1, 2);
    const saved = JSON.parse(JSON.stringify(store.getState().serialize()));
    expect(saved.tabs.map((t: { id: string }) => t.id)).toEqual([t2, t3, t1]);

    const restored = createWorkspaceStore();
    restored.getState().hydrate(saved);
    expect(ids(restored.getState().tabs)).toEqual([t2, t3, t1]);
    expect(restored.getState().activeTabId).toBe(t3);
  });
});

describe("dropIndexFor", () => {
  it("counts the other tabs whose centre is before the pointer", () => {
    expect(dropIndexFor([14, 42, 70], 0)).toBe(0);
    expect(dropIndexFor([14, 42, 70], 30)).toBe(1);
    expect(dropIndexFor([14, 42, 70], 69)).toBe(2);
    expect(dropIndexFor([14, 42, 70], 200)).toBe(3);
  });
});

// jsdom has no layout: tabs stack 28px apart (vertical rail) in DOM order.
const ROW = 28;
function mockLayout() {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const list = this.closest("[role='tablist']");
    if (this.getAttribute("role") === "tablist") return new DOMRect(0, 0, 180, ROW * 10);
    if (list && this.dataset.tabId) {
      const idx = [...list.querySelectorAll("[data-tab-id]")].indexOf(this);
      return new DOMRect(0, idx * ROW, 180, ROW);
    }
    return new DOMRect(0, 0, 0, 0);
  });
}

function renderRail(n = 4) {
  const store = storeWithTabs(n);
  const onSelectTab = vi.fn((id: string) => store.getState().selectTab(id));
  const onCloseTab = vi.fn((id: string) => store.getState().closeTab(id));
  const view = () => (
    <CanvasTabRail
      tabs={store.getState().tabs}
      activeTabId={store.getState().activeTabId}
      titles={{}}
      placement="left"
      collapsed={false}
      onSelectTab={onSelectTab}
      onCreateTab={() => {}}
      onCloseTab={onCloseTab}
      onRenameTab={() => {}}
      onMoveTab={(id, to) => store.getState().moveTab(id, to)}
      onSetPlacement={() => {}}
      onToggleCollapsed={() => {}}
      onLayouts={() => {}}
    />
  );
  const utils = render(view());
  store.subscribe(() => utils.rerender(view()));
  return { store, onSelectTab, onCloseTab };
}

const tabEl = (id: string) => screen.getByTestId(`canvas-tab-${id}`);
const pointer = (x: number, y: number) => ({ pointerId: 1, isPrimary: true, button: 0, buttons: 1, clientX: x, clientY: y });

describe("CanvasTabRail reorder", () => {
  let layout: ReturnType<typeof mockLayout>;
  beforeEach(() => {
    layout = mockLayout();
  });
  afterEach(() => {
    layout.mockRestore();
    cleanup();
  });

  it("a press without movement is a click, not a drag", () => {
    const { store, onSelectTab } = renderRail();
    const [t1] = ids(store.getState().tabs);
    const before = ids(store.getState().tabs);
    const el = tabEl(t1);
    fireEvent.pointerDown(el, pointer(20, 10));
    fireEvent.pointerMove(el, pointer(20 + TAB_DRAG_THRESHOLD_PX - 2, 11));
    fireEvent.pointerUp(el, pointer(20 + TAB_DRAG_THRESHOLD_PX - 2, 11));
    fireEvent.click(el);
    expect(onSelectTab).toHaveBeenCalledWith(t1);
    expect(ids(store.getState().tabs)).toEqual(before);
    expect(screen.queryByTestId("canvas-tab-drop-line")).toBeNull();
  });

  it("dragging a row shows the insertion line, lifts the row, and drops it in the new slot without selecting", () => {
    const { store, onSelectTab } = renderRail();
    const [t1, t2, t3, t4] = ids(store.getState().tabs);
    const el = tabEl(t1);
    fireEvent.pointerDown(el, pointer(20, 10));
    // Past the third row's centre (others: t2@14, t3@42, t4@70 once t1 is lifted out).
    fireEvent.pointerMove(el, pointer(20, 30));
    fireEvent.pointerMove(el, pointer(20, 80));
    expect(el.hasAttribute("data-dragging")).toBe(true);
    expect(screen.getByTestId("canvas-tab-rail").hasAttribute("data-dragging")).toBe(true);
    const line = screen.getByTestId("canvas-tab-drop-line");
    expect(line.style.top).toBe(`${3 * ROW}px`);

    fireEvent.pointerUp(el, pointer(20, 80));
    fireEvent.click(el);
    expect(ids(store.getState().tabs)).toEqual([t2, t3, t1, t4]);
    expect(onSelectTab).not.toHaveBeenCalled();
    expect(screen.queryByTestId("canvas-tab-drop-line")).toBeNull();
    expect(tabEl(t1).hasAttribute("data-dragging")).toBe(false);
  });

  it("a press released outside the rail never turns a later hover into a drag", () => {
    const { store } = renderRail();
    const before = ids(store.getState().tabs);
    fireEvent.pointerDown(tabEl(before[0]), pointer(20, 10));
    // The release happened elsewhere; the mouse comes back with no button held.
    fireEvent.pointerMove(tabEl(before[2]), { ...pointer(20, 80), buttons: 0 });
    fireEvent.pointerMove(tabEl(before[3]), { ...pointer(20, 100), buttons: 0 });
    expect(screen.getByTestId("canvas-tab-rail").hasAttribute("data-dragging")).toBe(false);
    expect(ids(store.getState().tabs)).toEqual(before);
  });

  it("dropping back in place or pressing Escape leaves the order unchanged", () => {
    const { store } = renderRail();
    const before = ids(store.getState().tabs);
    const el = tabEl(before[1]);
    fireEvent.pointerDown(el, pointer(20, ROW + 10));
    fireEvent.pointerMove(el, pointer(20, ROW + 18));
    expect(screen.queryByTestId("canvas-tab-drop-line")).toBeNull();
    fireEvent.pointerMove(el, pointer(20, 3 * ROW + 20));
    expect(screen.getByTestId("canvas-tab-drop-line")).toBeTruthy();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    fireEvent.pointerUp(el, pointer(20, 3 * ROW + 20));
    expect(ids(store.getState().tabs)).toEqual(before);
    expect(screen.queryByTestId("canvas-tab-drop-line")).toBeNull();
  });

  it("the close button and the count badge keep working; a press on close never starts a drag", () => {
    const { store, onCloseTab } = renderRail();
    const [t1] = ids(store.getState().tabs);
    const close = screen.getByTestId(`canvas-tab-close-${t1}`);
    fireEvent.pointerDown(close, pointer(170, 10));
    fireEvent.pointerMove(tabEl(t1), pointer(170, 80));
    expect(tabEl(t1).hasAttribute("data-dragging")).toBe(false);
    fireEvent.pointerUp(tabEl(t1), pointer(170, 80));
    fireEvent.click(close);
    expect(onCloseTab).toHaveBeenCalledWith(t1);
  });

  it("Alt+ArrowUp/Down moves the focused tab and keeps focus on it; ends stay put", () => {
    const { store } = renderRail(3);
    const [t1, t2, t3] = ids(store.getState().tabs);
    tabEl(t3).focus();
    fireEvent.keyDown(tabEl(t3), { key: "ArrowUp", altKey: true });
    expect(ids(store.getState().tabs)).toEqual([t1, t3, t2]);
    expect(document.activeElement).toBe(tabEl(t3));
    fireEvent.keyDown(tabEl(t3), { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(tabEl(t3), { key: "ArrowUp", altKey: true });
    expect(ids(store.getState().tabs)).toEqual([t3, t1, t2]);
    fireEvent.keyDown(tabEl(t3), { key: "ArrowDown", altKey: true });
    expect(ids(store.getState().tabs)).toEqual([t1, t3, t2]);
    // Plain arrows still only move the selection.
    fireEvent.keyDown(tabEl(t3), { key: "ArrowDown" });
    expect(ids(store.getState().tabs)).toEqual([t1, t3, t2]);
    expect(store.getState().activeTabId).toBe(t2);
  });
});
