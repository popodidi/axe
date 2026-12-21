// @vitest-environment jsdom
/**
 * Cmd/Ctrl+1..9 canvas tab switching (`selectCanvasTabCommand` + `CanvasWorkspace`
 * + `App`): Main dispatch (host window and focused browser / component child
 * views), the renderer keydown fallback, Cmd+9 = last tab, out-of-range and
 * single-tab no-ops, composer focus, Full-area chat reveal, profile and modal
 * guards, and the tab tooltip hint.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TabNumber } from "../../shared/shortcuts";
import { FakeMic, MockApi, chatOf } from "../../test/mock-api";
import "../../test/render";
import { App } from "../app";
import { createHud } from "../hud-store";
import { createWorkspaceStore } from "../workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

async function seed(tabCount: number, opts?: { form?: "side" | "full" }) {
  const api = new MockApi();
  api.chats = [chatOf(1, ["owner", "bot:cos"])];
  const hud = createHud({ form: opts?.form ?? "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const profileId = api.profiles.activation.activeId!;
  render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  await screen.findByTestId("chrome-search");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  act(() => {
    for (let i = 1; i < tabCount; i++) workspace.getState().createTab({ title: `T${i + 1}`, activate: false });
    workspace.getState().renameTab(workspace.getState().tabs[0].id, "T1");
  });
  const ids = workspace.getState().tabs.map((t) => t.id);
  expect(ids).toHaveLength(tabCount);
  expect(workspace.getState().activeTabId).toBe(ids[0]);
  const press = (tab: TabNumber, source: "shortcut" | "child-view" = "shortcut", pid: string | null = profileId) =>
    act(() => api.emitSelectTab({ tab, source, profileId: pid }));
  return { api, hud, workspace, profileId, ids, press };
}

describe("Cmd/Ctrl+1..9 switch canvas tabs", () => {
  it("Cmd+1..8 select that tab and Cmd+9 selects the last tab", async () => {
    const { workspace, ids, press } = await seed(10);
    for (let n = 1; n <= 8; n++) {
      press(n as TabNumber);
      expect(workspace.getState().activeTabId).toBe(ids[n - 1]);
    }
    press(9);
    expect(workspace.getState().activeTabId).toBe(ids[9]);
    // With fewer tabs Cmd+9 is still the last one.
    act(() => workspace.getState().closeTab(ids[9]));
    act(() => workspace.getState().closeTab(ids[8]));
    press(1);
    press(9);
    expect(workspace.getState().activeTabId).toBe(ids[7]);
  });

  it("a number beyond the open tab count does nothing", async () => {
    const { workspace, ids, press } = await seed(3);
    press(2);
    expect(workspace.getState().activeTabId).toBe(ids[1]);
    for (const n of [4, 5, 8] as TabNumber[]) {
      press(n);
      expect(workspace.getState().activeTabId).toBe(ids[1]);
    }
    expect(workspace.getState().tabs).toHaveLength(3);
  });

  it("is a harmless no-op with a single tab (tab bar hidden)", async () => {
    const { workspace, ids, press } = await seed(1);
    expect(screen.queryByRole("tablist", { name: "Canvas tabs" })).toBeNull();
    for (const n of [1, 2, 9] as TabNumber[]) press(n);
    expect(workspace.getState().tabs.map((t) => t.id)).toEqual(ids);
    expect(workspace.getState().activeTabId).toBe(ids[0]);
  });

  it("works while the composer has focus (Main dispatch and renderer fallback)", async () => {
    const { workspace, ids, press } = await seed(3);
    const composer = await screen.findByRole("textbox", { name: "Message" });
    composer.focus();
    expect(document.activeElement).toBe(composer);
    press(3);
    expect(workspace.getState().activeTabId).toBe(ids[2]);
    fireEvent.keyDown(composer, { key: "1", code: "Digit1", metaKey: true });
    expect(workspace.getState().activeTabId).toBe(ids[0]);
    fireEvent.keyDown(composer, { key: "2", code: "Digit2", ctrlKey: true });
    expect(workspace.getState().activeTabId).toBe(ids[1]);
    // Shift/Alt chords and plain digits are left to the composer.
    fireEvent.keyDown(composer, { key: "!", code: "Digit1", metaKey: true, shiftKey: true });
    fireEvent.keyDown(composer, { key: "1", code: "Digit1" });
    expect(workspace.getState().activeTabId).toBe(ids[1]);
  });

  it("works when focus is inside a browser or component pane (child-view dispatch)", async () => {
    const { workspace, ids, press } = await seed(4);
    press(4, "child-view");
    expect(workspace.getState().activeTabId).toBe(ids[3]);
    press(1, "child-view");
    expect(workspace.getState().activeTabId).toBe(ids[0]);
    press(7, "child-view");
    expect(workspace.getState().activeTabId).toBe(ids[0]);
  });

  it("reveals the canvas from Full-area chat when it switches, but not on an out-of-range number", async () => {
    const { hud, workspace, ids, press } = await seed(2, { form: "full" });
    press(5);
    expect(hud.getState().form).toBe("full");
    press(2);
    expect(workspace.getState().activeTabId).toBe(ids[1]);
    expect(hud.getState().form).toBe("side");
  });

  it("ignores a stale profile and a blocking modal", async () => {
    const { workspace, ids, press } = await seed(3);
    press(2, "shortcut", "prof_other");
    expect(workspace.getState().activeTabId).toBe(ids[0]);
    const modal = document.createElement("div");
    modal.setAttribute("data-axe-layer", "");
    modal.setAttribute("role", "dialog");
    document.body.appendChild(modal);
    press(2);
    expect(workspace.getState().activeTabId).toBe(ids[0]);
    modal.remove();
    press(2);
    expect(workspace.getState().activeTabId).toBe(ids[1]);
  });

  it("shows the shortcut in the tab tooltip (⌘1-⌘8, ⌘9 on the last)", async () => {
    const { ids } = await seed(10);
    const title = (i: number) => screen.getByTestId(`canvas-tab-${ids[i]}`).getAttribute("title");
    expect(title(0)).toMatch(/\((⌘|Ctrl\+)1\)$/);
    expect(title(7)).toMatch(/\((⌘|Ctrl\+)8\)$/);
    expect(title(8)).toBe("T9");
    expect(title(9)).toMatch(/\((⌘|Ctrl\+)9\)$/);
    expect(screen.getByTestId(`canvas-tab-${ids[0]}`).getAttribute("aria-keyshortcuts")).toMatch(/^(Meta|Control)\+1$/);
  });
});
