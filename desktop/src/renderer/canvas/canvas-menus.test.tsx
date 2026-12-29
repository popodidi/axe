// @vitest-environment jsdom
/**
 * Right-click on a canvas tab and on a pane's header: the menu offers what the
 * tab's and the header's buttons do now, and each item does the same.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemAction, MenuLink } from "../../shared/ipc";
import { FakeMic, MockApi } from "../../test/mock-api";
import { eventually } from "../../test/render";
import { App } from "../app";
import { createHud } from "../hud-store";
import { createWorkspaceStore } from "../workspace-store";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function setup() {
  const api = new MockApi();
  const syncWidgetWindow = vi.fn();
  Object.assign(api, { syncWidgetWindow });
  const hud = createHud({ form: "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const restored = vi.spyOn(workspace.getState(), "hydrate");
  render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  // The saved workspace replaces what is open.
  await eventually(() => expect(restored).toHaveBeenCalled());
  /** Right-clicks `at`: the actions its menu offers, or null when Main is left to answer. */
  const does = (at: Element, pick: ItemAction | null = null): ItemAction[] | null => {
    api.menuPick = pick && { act: pick };
    const menus = () => api.calls.filter((c) => c.method === "linkMenu").map((c) => c.args[0] as MenuLink);
    const before = menus().length;
    fireEvent.pointerDown(at, { button: 2 });
    fireEvent.contextMenu(at, { button: 2 });
    return menus()[before]?.does ?? null;
  };
  const open = async (widgetId: string, bindings: Record<string, unknown>) => {
    const opened = workspace.getState().openPaneInNewTab({ widgetId, bindings });
    if (!opened.ok) throw new Error(JSON.stringify(opened));
    const { tab, pane } = opened.value;
    return { tab: tab.id, pane: pane.paneId, header: await screen.findByTestId(`pane-header-${pane.paneId}`) };
  };
  const doc = () => open("axe.doc", { path: "notes/a.md" });
  const tasks = () => open("axe.tasks", {});
  return { api, hud, workspace, syncWidgetWindow, does, doc, tasks };
}

const PANE = ["splitRight", "splitDown", "zoom", "close"];

describe("a pane's header", () => {
  it("offers what its buttons do; a pane that cannot open in a window has no such item", async () => {
    const t = await setup();
    const doc = await t.doc();
    expect(t.does(doc.header)).toEqual(PANE);
    expect(within(doc.header).queryByRole("button", { name: "Open in new window" })).toBeNull();
    const tasks = await t.tasks();
    expect(t.does(tasks.header)!.toSorted()).toEqual([...PANE, "window"].toSorted());
    t.does(tasks.header, "window");
    await eventually(() => expect(t.syncWidgetWindow).toHaveBeenLastCalledWith(expect.anything(), tasks.pane, expect.objectContaining({ pane: expect.objectContaining({ widgetId: "axe.tasks" }) }), true));
  });

  it("zooms, and restores the layout once zoomed", async () => {
    const t = await setup();
    const { header, pane } = await t.doc();
    t.does(header, "zoom");
    await eventually(() => expect(t.workspace.getState().zoomedPaneId).toBe(pane));
    await waitFor(() => expect(t.does(header)).toEqual(["splitRight", "splitDown", "restore", "close"]));
    t.does(header, "restore");
    await eventually(() => expect(t.workspace.getState().zoomedPaneId).toBeNull());
  });

  it.each(["menu", "button"] as const)("splits and closes from the %s", async (how) => {
    const t = await setup();
    const { header, pane } = await t.doc();
    const split = vi.spyOn(t.hud.getState(), "openCmdkForSplit");
    const press = (act: ItemAction, control: string) =>
      how === "menu" ? void t.does(header, act) : void fireEvent.click(header.querySelector(`[data-control="${control}"]`)!);
    press("splitRight", "pane-split-right");
    await eventually(() => expect(split).toHaveBeenLastCalledWith(pane, "right"));
    press("splitDown", "pane-split-down");
    await eventually(() => expect(split).toHaveBeenLastCalledWith(pane, "bottom"));
    press("close", "pane-close");
    await eventually(() => expect(t.workspace.getState().panes[pane]).toBeUndefined());
  });

  it("leaves the pane's own content alone", async () => {
    const t = await setup();
    const { pane } = await t.doc();
    expect(t.does(screen.getByTestId(`canvas-pane-${pane}`).querySelector("[data-pane-body]")!)).toBeNull();
  });
});

describe("a canvas tab", () => {
  it("offers Rename and Close, which do what a double-click and its button do", async () => {
    const t = await setup();
    const [a, b] = [await t.doc(), await t.tasks()];
    const row = () => screen.getByTestId(`canvas-tab-${a.tab}`);
    expect(t.does(row(), "rename")).toEqual(["rename", "close"]);
    const field = await screen.findByTestId(`canvas-tab-rename-${a.tab}`);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(t.workspace.getState().activeTabId).toBe(b.tab);
    expect(t.does(field)).toBeNull();
    fireEvent.change(field, { target: { value: "Plans" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(t.workspace.getState().tabs.find((x) => x.id === a.tab)!.title).toBe("Plans");
    t.does(row(), "close");
    await eventually(() => expect(t.workspace.getState().tabs.map((x) => x.id)).not.toContain(a.tab));
  });

  it("the last one closes too; a tab alone shows no tab bar, so no menu", async () => {
    const t = await setup();
    const [a, b] = [await t.doc(), await t.tasks()];
    while (t.workspace.getState().tabs.length > 2) t.workspace.getState().closeTab(t.workspace.getState().tabs[0]!.id);
    t.does(await screen.findByTestId(`canvas-tab-${b.tab}`), "close");
    await eventually(() => expect(t.workspace.getState().tabs.map((x) => x.id)).toEqual([a.tab]));
    expect(screen.queryByTestId("canvas-tab-rail")).toBeNull();
  });

  it("in a collapsed rail has no room for a new name, so only Close", async () => {
    const t = await setup();
    const { tab } = await t.doc();
    await t.tasks();
    t.workspace.getState().setTabRailPlacement("left");
    t.workspace.getState().setTabRailCollapsed(true);
    await waitFor(() => expect(t.does(screen.getByTestId(`canvas-tab-${tab}`))).toEqual(["close"]));
  });
});
