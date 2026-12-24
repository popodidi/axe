// @vitest-environment jsdom
/**
 * Comprehensive tests for Canvas Workspace Tabs, Four-Edge Tab Rails,
 * Cmd-T (pick first in Cmd-K) / Cmd-W tab lifecycle, the empty-tab rule, v1 -> v2 persistence migration, native
 * child-view visibility across tab switches, and Owner Routing Amendment
 * (chat3 #1443: Cmd-K plain chat vs Cmd-Enter / Cmd-click new tab vs split picker).
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPaneIds } from "../../shared/canvas/split-tree";
import { FakeMic, MockApi, botOf, chatOf } from "../../test/mock-api";
import { composerValue, eventually } from "../../test/render";
import { App } from "../app";
import { createHud } from "../hud-store";
import { createWorkspaceStore, type PersistedWorkspaceV1 } from "../workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const BLOB_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0";

/** The saved workspace hydrates after the shell first renders (once the
 * active profile is known) and replaces the tabs; the HUD mounts only after
 * that (app.tsx), so a test changes tabs once it is there. */
const hydrated = () => screen.findByTestId("hud-card");

function seedApp(opts?: { form?: "side" | "full"; savedWorkspace?: unknown }) {
  cleanup();
  document.body.innerHTML = "";
  const api = new MockApi();
  api.chats = [
    chatOf(1, ["owner", "bot:cos"]),
    chatOf(2, ["owner", "bot:ops"]),
    chatOf(10, ["owner", "bot:cos"], {
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: 1,
      last_message: 1,
      title: "Release thread",
    }),
  ];
  api.messages.set(1, []);
  api.messages.set(2, []);
  api.messages.set(10, []);
  api.bots = [botOf("cos"), botOf("ops"), botOf("nova")];
  api.docs.set("notes/a.md", {
    path: "notes/a.md",
    kind: "file",
    content: "# Doc A\n\nFirst doc.",
    version: "v1",
    updated_at: "2026-12-19T00:00:00Z",
  });
  api.docs.set("notes/b.md", {
    path: "notes/b.md",
    kind: "file",
    content: "# Doc B\n\nSecond doc.",
    version: "v1",
    updated_at: "2026-12-19T00:00:00Z",
  });
  api.tasks.set(77, {
    id: 77,
    title: "Canvas tabs verification",
    detail: "Verify four-edge tab rails.",
    state: "in_progress",
    agent: "antigravity-1",
    claimed_by: "node-1",
    runs: 1,
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:00:00Z",
    owner: "bot:cos",
    labels: ["axe-desktop"],
    repos: ["axe"],
    not_before: null,
    status: "in_progress",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
  });
  api.blobMetas.set(BLOB_SHA, {
    sha256: BLOB_SHA,
    name: "report.txt",
    content_type: "text/plain",
    size: 128,
  });
  api.blobs.set(BLOB_SHA, new TextEncoder().encode("synthetic-blob-content\n"));
  api.searchCatalog = [
    {
      ref: "doc:notes/a.md",
      kind: "doc",
      id: "notes/a.md",
      title: "Doc A",
      subtitle: "notes/a.md",
      path_or_id: "notes/a.md",
      owner: "bot:cos",
      archived: false,
      updated_at: "2026-12-19T00:00:00Z",
    },
    {
      ref: "task:77",
      kind: "task",
      id: "77",
      title: "Canvas tabs verification",
      subtitle: "#77 · in_progress",
      path_or_id: "77",
      owner: "bot:cos",
      archived: false,
      updated_at: "2026-12-19T00:00:00Z",
    },
    {
      ref: `blob:${BLOB_SHA}`,
      kind: "blob",
      id: BLOB_SHA,
      title: "report.txt",
      subtitle: "text/plain · 128 B",
      path_or_id: BLOB_SHA,
      owner: "",
      archived: false,
      updated_at: "2026-12-19T00:00:00Z",
    },
  ];
  if (opts?.savedWorkspace !== undefined) {
    api.setWorkspace(opts.savedWorkspace);
  }
  const hud = createHud({ form: opts?.form ?? "side", chatId: 1 });
  const workspace = createWorkspaceStore();
  const profileId = api.profiles.activation.activeId!;
  const user = userEvent.setup({ delay: null });
  const view = render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  return { api, hud, workspace, profileId, user, ...view };
}

describe("Canvas Workspace Tabs and Four-Edge Rails", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("migrates legacy v1 persisted single-canvas layout into tab_1 without data loss", async () => {
    const legacyV1: PersistedWorkspaceV1 = {
      version: 1,
      root: {
        type: "split",
        id: "split_1",
        direction: "horizontal",
        ratio: 0.42,
        first: { type: "leaf", paneId: "pane_1" },
        second: { type: "leaf", paneId: "pane_2" },
      },
      panes: {
        pane_1: {
          paneId: "pane_1",
          widgetId: "axe.doc",
          version: "1.0.0",
          configRev: 3,
          bindings: { path: "notes/a.md" },
          config: { railTab: "info", tocOpen: true },
          uiState: { scrollTop: 120 },
        },
        pane_2: {
          paneId: "pane_2",
          widgetId: "axe.task",
          version: "1.0.0",
          configRev: 1,
          bindings: { taskId: 77 },
          config: {},
        },
      },
      focusedPaneId: "pane_2",
      lastActivePaneId: "pane_2",
      zoomedPaneId: "pane_2",
      autoSplitCount: 1,
    };

    const { workspace } = seedApp({ savedWorkspace: legacyV1 });
    await eventually(() => expect(collectPaneIds(workspace.getState().root)).toEqual(["pane_1", "pane_2"]));

    const s = workspace.getState();
    expect(s.tabs).toHaveLength(1);
    expect(s.activeTabId).toBe("tab_1");
    expect(s.tabRail).toEqual({ placement: "top", collapsed: false });
    expect(s.focusedPaneId).toBe("pane_2");
    expect(s.zoomedPaneId).toBe("pane_2");
    expect(s.root).toEqual(legacyV1.root);
    expect(s.panes.pane_1.configRev).toBe(3);
    expect(s.panes.pane_1.uiState).toEqual({ scrollTop: 120 });

    // Serializes as v2 for future restarts without legacy alternation state.
    const serialized = s.serialize();
    expect(serialized.version).toBe(2);
    expect(serialized.tabs).toHaveLength(1);
    expect("autoSplitCount" in serialized.tabs[0]).toBe(false);
    expect(serialized.tabRail).toEqual({ placement: "top", collapsed: false });
  });

  it("Cmd-T opens the Cmd-K picker in new-tab mode: Esc / click-out creates nothing, a pick creates the tab with that item", async () => {
    const { api, hud, workspace, profileId, user } = seedApp({ form: "full" });
    await screen.findByTestId("chrome-search");
    await hydrated();

    // Open a doc in tab 1 while in full chat, then return to full chat.
    act(() => {
      workspace.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "notes/a.md" } });
      hud.getState().setForm("full");
    });
    const tab1Id = workspace.getState().activeTabId;

    // Single tab: tab rail is hidden to reclaim space for the canvas.
    expect(screen.queryByTestId("canvas-tab-rail")).toBeNull();

    // Native Cmd-T opens Cmd-K in new-tab mode and creates no tab.
    act(() => {
      api.emitNewTab({ source: "shortcut", profileId });
    });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    expect(screen.getByTestId("cmdk-panel").getAttribute("aria-label")).toBe("New tab: global search");
    expect(screen.getByTestId("cmdk-panel").hasAttribute("data-new-tab-intent")).toBe(true);
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(hud.getState().form).toBe("full");

    // Esc dismisses: still one tab, nothing created.
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("cmdk")).toBeNull());
    expect(hud.getState().cmdkNewTab).toBe(false);
    expect(workspace.getState().tabs).toHaveLength(1);

    // Click-out (scrim) dismisses the same way.
    act(() => {
      api.emitNewTab({ source: "menu", profileId });
    });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    fireEvent.mouseDown(screen.getByTestId("cmdk"));
    await eventually(() => expect(screen.queryByTestId("cmdk")).toBeNull());
    expect(workspace.getState().tabs).toHaveLength(1);

    // A plain Cmd-K afterwards is not in new-tab mode.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    expect(screen.getByTestId("cmdk-panel").getAttribute("aria-label")).toBe("Global search");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("cmdk")).toBeNull());

    // Cmd-T, then a plain Enter pick: a new tab holding that item, revealing the canvas (full -> side).
    act(() => {
      api.emitNewTab({ source: "shortcut", profileId });
    });
    const combobox = await screen.findByRole("combobox");
    await user.type(combobox, "task:77");
    await screen.findByRole("option", { name: /Canvas tabs verification/ });
    expect(screen.getByTestId("cmdk-footer").textContent).toContain("Open in new tab");
    fireEvent.keyDown(combobox, { key: "Enter" });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(2));
    expect(workspace.getState().activeTabId).not.toBe(tab1Id);
    expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.task"]);
    expect(screen.getByTestId("canvas-tab-rail")).toBeTruthy();
    expect(hud.getState().form).toBe("side");

    // Picking a chat in new-tab mode opens it as a canvas tab, keeping the main chat selection.
    await user.click(screen.getByTestId("canvas-tab-new"));
    await eventually(() => expect(screen.getByTestId("cmdk-panel").hasAttribute("data-new-tab-intent")).toBe(true));
    expect(workspace.getState().tabs).toHaveLength(2);
    const opsOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    await user.click(opsOpt);
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(3));
    expect(Object.values(workspace.getState().panes)[0]).toMatchObject({ widgetId: "axe.chat", bindings: { chatId: 2 } });
    expect(hud.getState().chatId).toBe(1);
  });

  it("closing a tab's last pane closes the tab beside others (neighbour selected) and keeps an empty canvas when it is the only tab", async () => {
    const { api, workspace, profileId } = seedApp({ form: "side" });
    await hydrated();

    act(() => {
      workspace.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "notes/a.md" } });
      workspace.getState().openPaneInNewTab({ widgetId: "axe.doc", bindings: { path: "notes/b.md" } });
      workspace.getState().openPaneInNewTab({ widgetId: "axe.task", bindings: { taskId: 77 } });
    });
    const [tab1, tab2, tab3] = workspace.getState().tabs.map((t) => t.id);
    act(() => workspace.getState().selectTab(tab2));

    // Cmd-W on the middle tab's only pane closes the tab; focus moves to the tab now at its index.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().tabs.map((t) => t.id)).toEqual([tab1, tab3]);
    expect(workspace.getState().activeTabId).toBe(tab3);

    // Closing the last tab's only pane selects the previous tab; the tab rail hides at one tab.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().tabs.map((t) => t.id)).toEqual([tab1]);
    expect(workspace.getState().activeTabId).toBe(tab1);
    expect(screen.queryByTestId("canvas-tab-rail")).toBeNull();

    // With one tab, closing its last pane leaves an empty canvas with its hints.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(workspace.getState().root).toBeNull();
    expect(screen.getByTestId("canvas-empty")).toBeTruthy();

    // Another Cmd-W on the only, empty tab keeps the blank canvas and never closes the app.
    act(() => {
      api.emitCloseActivePane({ source: "shortcut", profileId });
    });
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(screen.getByTestId("canvas-empty")).toBeTruthy();
    expect(api.docs.has("notes/a.md")).toBe(true);
  });

  it("drops empty tabs beside others on load, handing the active tab to its neighbour", async () => {
    const leaf = (paneId: string) => ({ type: "leaf", paneId });
    const doc = (paneId: string, path: string) => ({
      paneId,
      widgetId: "axe.doc",
      version: "1.0.0",
      configRev: 1,
      bindings: { path },
      config: {},
    });
    const empty = (id: string) => ({ id, title: "Empty", root: null, panes: {}, focusedPaneId: null, lastActivePaneId: null, zoomedPaneId: null });
    const full = (id: string, paneId: string, path: string) => ({
      id,
      title: null,
      root: leaf(paneId),
      panes: { [paneId]: doc(paneId, path) },
      focusedPaneId: paneId,
      lastActivePaneId: paneId,
      zoomedPaneId: null,
    });
    const { workspace } = seedApp({
      savedWorkspace: {
        version: 2,
        tabs: [empty("tab_1"), full("tab_2", "pane_a", "notes/a.md"), empty("tab_3"), full("tab_4", "pane_b", "notes/b.md")],
        activeTabId: "tab_3",
        tabRail: { placement: "top", collapsed: false },
      },
    });
    await eventually(() => expect(workspace.getState().tabs.map((t) => t.id)).toEqual(["tab_2", "tab_4"]));
    expect(workspace.getState().activeTabId).toBe("tab_4");

    // Only empty tabs saved: one empty tab stays (the saved active one).
    const store = createWorkspaceStore();
    store.getState().hydrate({
      version: 2,
      tabs: [empty("tab_1"), empty("tab_2")],
      activeTabId: "tab_2",
      tabRail: { placement: "top", collapsed: false },
    });
    expect(store.getState().tabs.map((t) => t.id)).toEqual(["tab_2"]);
    expect(store.getState().activeTabId).toBe("tab_2");
  });

  it("supports all four rail placements, left/right collapse/expand, keyboard nav, inline rename, many/long tabs, and unsaved-work guard", async () => {
    const { workspace, user } = seedApp({ form: "side" });
    await screen.findByTestId("canvas-workspace-shell");
    await hydrated();
    // Single tab hides the rail until 2+ tabs exist.
    expect(screen.queryByTestId("canvas-tab-rail")).toBeNull();

    // Create 6 tabs including a very long title.
    act(() => {
      workspace.getState().renameTab(workspace.getState().activeTabId, "Architecture and Quarterly Migration Plan Overview");
      for (let i = 2; i <= 6; i++) {
        workspace.getState().createTab({ title: `Workspace Tab ${i}`, activate: i === 2 });
      }
    });
    expect(workspace.getState().tabs).toHaveLength(6);
    await screen.findByTestId("canvas-tab-rail");

    // Default placement is top; collapse button is NOT shown on horizontal rails.
    const rail = screen.getByTestId("canvas-tab-rail");
    expect(rail.dataset.placement).toBe("top");
    expect(screen.queryByTestId("canvas-tab-rail-collapse")).toBeNull();

    // Switch through all 4 edges via the rail position menu.
    for (const edge of ["left", "right", "bottom", "top"] as const) {
      await user.click(screen.getByTestId("canvas-tab-rail-position"));
      await user.click(screen.getByTestId(`canvas-rail-pos-${edge}`));
      expect(screen.getByTestId("canvas-tab-rail").dataset.placement).toBe(edge);
      expect(screen.getByTestId("canvas-workspace-shell").dataset.railPlacement).toBe(edge);
      if (edge === "left" || edge === "right") {
        expect(screen.getByTestId("canvas-tab-rail-collapse")).toBeTruthy();
      } else {
        expect(screen.queryByTestId("canvas-tab-rail-collapse")).toBeNull();
      }
    }

    // Left rail collapse & expand.
    await user.click(screen.getByTestId("canvas-tab-rail-position"));
    await user.click(screen.getByTestId("canvas-rail-pos-left"));
    const collapseBtn = screen.getByTestId("canvas-tab-rail-collapse");
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    await user.click(collapseBtn);
    expect(screen.getByTestId("canvas-tab-rail").hasAttribute("data-collapsed")).toBe(true);
    expect(screen.getByTestId("canvas-tab-rail-collapse").getAttribute("aria-expanded")).toBe("false");
    // Tooltips stay present on collapsed icon tabs.
    const firstTabId = workspace.getState().tabs[0].id;
    expect(screen.getByTestId(`canvas-tab-${firstTabId}`).getAttribute("title")).toContain("Architecture and Quarterly");

    // Expand again.
    await user.click(screen.getByTestId("canvas-tab-rail-collapse"));
    expect(screen.getByTestId("canvas-tab-rail").hasAttribute("data-collapsed")).toBe(false);

    // Inline rename via double-click + Enter.
    const tab2Id = workspace.getState().tabs[1].id;
    await user.dblClick(screen.getByTestId(`canvas-tab-${tab2Id}`));
    const renameInput = screen.getByTestId(`canvas-tab-rename-${tab2Id}`) as HTMLInputElement;
    await user.clear(renameInput);
    await user.type(renameInput, "Renamed Sprint{Enter}");
    expect(workspace.getState().tabs.find((t) => t.id === tab2Id)?.title).toBe("Renamed Sprint");

    // Keyboard navigation on vertical rail (ArrowDown moves selection to next tab).
    const tab2El = screen.getByTestId(`canvas-tab-${tab2Id}`);
    tab2El.focus();
    fireEvent.keyDown(tab2El, { key: "ArrowDown" });
    expect(workspace.getState().activeTabId).toBe(workspace.getState().tabs[2].id);

    // Explicit tab close respects unsaved-work guard when a child marks data-unsaved-work="true".
    const tab3Id = workspace.getState().tabs[2].id;
    const panel3 = screen.getByTestId(`canvas-tab-panel-${tab3Id}`);
    const dirtyMarker = document.createElement("div");
    dirtyMarker.setAttribute("data-unsaved-work", "true");
    panel3.appendChild(dirtyMarker);

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await user.click(screen.getByTestId(`canvas-tab-close-${tab3Id}`));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(workspace.getState().tabs.some((t) => t.id === tab3Id)).toBe(true);

    await user.click(screen.getByTestId(`canvas-tab-close-${tab3Id}`));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(workspace.getState().tabs.some((t) => t.id === tab3Id)).toBe(false);
  });

  it("hides inactive native browser WebContentsViews when switching tabs without destroying/reloading them", async () => {
    const { api, workspace } = seedApp({ form: "side" });
    await screen.findByTestId("canvas-workspace-shell");
    await hydrated();

    const setBoundsSpy = vi.spyOn(api, "browserSetBounds");
    const destroySpy = vi.spyOn(api, "browserDestroy");

    // Open a browser pane in tab 1.
    let browserPaneId = "";
    act(() => {
      const res = workspace.getState().openAutoSplitPane({
        widgetId: "axe.browser",
        bindings: { url: "https://example.com" },
      });
      if (!res.ok) throw new Error(res.error.message);
      browserPaneId = res.value.pane.paneId;
    });

    await eventually(() =>
      expect(setBoundsSpy).toHaveBeenCalledWith(browserPaneId, expect.any(Object), true),
    );
    const tab1Id = workspace.getState().activeTabId;

    // Create & switch to tab 2 -> browser pane in tab 1 must hide (visible=false) without being destroyed!
    act(() => {
      workspace.getState().createTab({ title: "Second Tab", activate: true });
    });
    await eventually(() =>
      expect(setBoundsSpy).toHaveBeenCalledWith(browserPaneId, expect.any(Object), false),
    );
    expect(destroySpy).not.toHaveBeenCalledWith(browserPaneId);

    // Switch back to tab 1 -> browser pane re-shows (visible=true) with zero destroy/remount!
    setBoundsSpy.mockClear();
    act(() => {
      workspace.getState().selectTab(tab1Id);
    });
    await eventually(() =>
      expect(setBoundsSpy).toHaveBeenCalledWith(browserPaneId, expect.any(Object), true),
    );
    expect(destroySpy).not.toHaveBeenCalledWith(browserPaneId);
  });

  it("enforces Owner Routing Amendment: plain Cmd-K chat stays in main chat across all forms, Cmd-Shift-Enter/Cmd-Shift-click opens new canvas tab, and split-picker creates chat split", async () => {
    const { hud, workspace, user } = seedApp({ form: "side" });
    await eventually(() => expect(document.querySelector('[data-pane="primary"] [data-composer="primary"]')).toBeTruthy());

    // Keep a draft in chat 1.
    const comp = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!;
    await user.click(comp);
    await user.type(comp, "Side chat draft");

    // Put a doc in tab 1 so canvas is populated.
    act(() => {
      workspace.getState().openAutoSplitPane({ widgetId: "axe.doc", bindings: { path: "notes/a.md" } });
    });
    const tab1Id = workspace.getState().activeTabId;
    const pane1Id = collectPaneIds(workspace.getState().root)[0];

    // 1. Plain Enter on chat in side mode -> navigates main chat to ops (chat 2), preserves side form, no new tab or pane.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    expect(screen.getByTestId("cmdk-footer").textContent).toContain("Open in chat");
    expect(screen.getByTestId("cmdk-footer").textContent).toContain("New canvas tab");
    const opsOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    await user.click(opsOpt);
    await eventually(() => expect(hud.getState().chatId).toBe(2));
    expect(hud.getState().form).toBe("side");
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(collectPaneIds(workspace.getState().root)).toEqual([pane1Id]);

    // 2. Plain chat pick when hidden -> reveals visible side chat (never stays hidden), no canvas tab/pane created.
    act(() => hud.getState().setForm("hidden"));
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const cosOpt = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "cos")!;
    await user.click(cosOpt);
    await eventually(() => expect(hud.getState().chatId).toBe(1));
    expect(hud.getState().form).toBe("side");
    expect(workspace.getState().tabs).toHaveLength(1);

    // Verify chat 1 draft is intact after revealing from hidden.
    await eventually(() => expect(composerValue(document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]')!)).toBe("Side chat draft"));

    // 3. Cmd-Shift-Enter on a doc resource -> creates and activates a NEW canvas workspace tab with that doc, preserving tab 1.
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    const combobox = await screen.findByRole("combobox");
    await user.type(combobox, "task:77");
    await screen.findByRole("option", { name: /Canvas tabs verification/ });
    fireEvent.keyDown(combobox, { key: "Enter", metaKey: true, shiftKey: true });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(2));
    expect(workspace.getState().activeTabId).not.toBe(tab1Id);
    expect(Object.values(workspace.getState().panes)[0].widgetId).toBe("axe.task");
    expect(workspace.getState().tabs.find((t) => t.id === tab1Id)?.panes[pane1Id]).toBeDefined();

    // 4. Cmd-Shift-click on a chat result -> creates & activates a NEW canvas tab with axe.chat, preserving main-chat selection (chat 1)!
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    const opsOpt2 = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    fireEvent.click(opsOpt2, { metaKey: true, shiftKey: true });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(3));
    expect(Object.values(workspace.getState().panes)[0]).toMatchObject({
      widgetId: "axe.chat",
      bindings: { chatId: 2 },
    });
    expect(hud.getState().chatId).toBe(1);

    // 5. Explicit split-picker (⌘D) retains target pane/direction and CAN select chat to create a split!
    act(() => workspace.getState().selectTab(tab1Id));
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    await eventually(() => expect(hud.getState().cmdkIntent).toMatchObject({ anchorPaneId: pane1Id, position: "right" }));
    expect(screen.getByTestId("cmdk-footer").textContent).toContain("Split right");
    const opsOpt3 = screen.getAllByRole("option").find((o) => o.querySelector("span")?.textContent === "ops")!;
    await user.click(opsOpt3);
    await eventually(() => expect(collectPaneIds(workspace.getState().root)).toHaveLength(2));
    expect(Object.values(workspace.getState().panes).some((p) => p.widgetId === "axe.chat" && p.bindings.chatId === 2)).toBe(true);
    // Still 3 tabs (did not create a 4th tab).
    expect(workspace.getState().tabs).toHaveLength(3);
  });
});
