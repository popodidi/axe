// @vitest-environment jsdom
/**
 * The click rule (link-router.ts) at every place that opens an item from the
 * canvas, ⌘K or a notification: a click or Enter opens the Preview Modal and
 * leaves the layout alone, ⌘ opens a pane, ⌘⇧ a new tab. Chat's own surfaces
 * are in unified-routing.test.tsx, the overviews in their preset tests.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkModifiers, ResourceOpenRef } from "../shared/canvas/contract";
import { FakeMic, MockApi, botOf } from "../test/mock-api";
import { eventually, settle } from "../test/render";
import { App } from "./app";
import { useCanvasBoxHost } from "./canvas/box-host";
import { LinkDispatchProvider } from "./canvas/link-context";
import { AxeContext } from "./api";
import { HudContext, createHud } from "./hud-store";
import { resourceRefToLink, windowOpenOptions } from "./link-router";
import { WorkspaceContext, createWorkspaceStore } from "./workspace-store";
import { ToastProvider } from "@axe-os/ui";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const RUNS_VIEW = { config: { tab: "runs" }, uiState: { selectedRunId: 77, selectedRunTaskId: 412 } };

function seeded() {
  const api = new MockApi();
  api.messages.set(1, []);
  const doc = (path: string, content: string) => api.docs.set(path, { path, version: "1".repeat(40), kind: "file", updated_at: "2026-12-18T08:00:00Z", content });
  doc("guides/a.md", "# Guide A\n\nSee [the task](task:412), [notes](doc:guides/notes.md), [the site](https://example.com/x) and [ops](bot:ops).\n");
  doc("guides/notes.md", "# Notes\n");
  api.searchCatalog = [];
  for (const id of [412, 413]) {
    api.searchCatalog.push({ ref: `task:${id}`, kind: "task", id: `${id}`, title: `Task ${id}`, subtitle: `#${id}`, path_or_id: `${id}`, owner: "bot:cos", archived: false, updated_at: "2026-12-18T09:00:00Z" });
    api.tasks.set(id, {
      id,
      title: `Task ${id}`,
      detail: "Read [the guide](doc:guides/a.md).",
      state: "in_progress",
      agent: "claude-1",
      claimed_by: "node-1",
      runs: 1,
      created_at: "2026-12-18T08:00:00Z",
      updated_at: "2026-12-18T09:00:00Z",
      owner: "bot:cos",
      labels: [],
      repos: [],
      not_before: null,
      status: "in_progress",
      waiting_on: [],
      deps: { blocked_by: [], blocks: [] },
    });
  }
  return api;
}

async function mount(api = seeded(), form: "side" | "full" | "hidden" = "side") {
  const hud = createHud({ form });
  const workspace = createWorkspaceStore();
  render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
  await settle();
  const ws = () => workspace.getState();
  const widgets = () => Object.values(ws().panes).map((p) => p.widgetId);
  const open = (widgetId: string, bindings: Record<string, unknown>) => {
    let id = "";
    act(() => {
      const r = ws().openAutoSplitPane({ widgetId, bindings });
      if (!r.ok) throw new Error(r.error.message);
      id = r.value.pane.paneId;
    });
    return id;
  };
  const esc = async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await eventually(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
  };
  return { api, hud, workspace, ws, widgets, open, esc };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("links in canvas panes", () => {
  it.each([
    ["the task", { kind: "task", taskId: 412 }, "axe.task"],
    ["notes", { kind: "doc", path: "guides/notes.md" }, "axe.doc"],
    ["the site", { kind: "browser", url: "https://example.com/x" }, "axe.browser"],
  ])("doc pane link %s: modal, pane, tab", async (name, preview, widget) => {
    const t = await mount();
    t.open("axe.doc", { path: "guides/a.md" });
    const link = await screen.findByRole("link", { name });
    const before = JSON.stringify(t.ws().root);
    fireEvent.click(link);
    await eventually(() => expect(t.hud.getState().preview).toMatchObject(preview));
    expect(JSON.stringify(t.ws().root)).toBe(before);
    expect(t.hud.getState().form).toBe("side");
    await t.esc();

    fireEvent.click(link, { metaKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.doc", widget]));
    expect(t.hud.getState().preview).toBeNull();
    fireEvent.click(link, { metaKey: true, shiftKey: true });
    await eventually(() => expect(t.ws().tabs).toHaveLength(2));
    expect(t.widgets()).toEqual([widget]);
  });

  it("a bot link shows the main chat, even when hidden, and ⌘ opens it on the canvas", async () => {
    const t = await mount();
    act(() => t.hud.getState().setForm("hidden"));
    t.open("axe.doc", { path: "guides/a.md" });
    const link = await screen.findByRole("link", { name: "ops" });
    fireEvent.click(link);
    await eventually(() => expect(t.hud.getState()).toMatchObject({ form: "side", chatId: 2, preview: null }));
    expect(t.widgets()).toEqual(["axe.doc"]);
    fireEvent.click(link, { metaKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.doc", "axe.chat"]));
  });

  it("a task pane's spec link", async () => {
    const t = await mount();
    t.open("axe.task", { taskId: 412 });
    const link = await screen.findByRole("link", { name: "the guide" });
    fireEvent.click(link);
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "doc", path: "guides/a.md" }));
    expect(t.widgets()).toEqual(["axe.task"]);
    await t.esc();
    fireEvent.click(link, { ctrlKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.task", "axe.doc"]));
  });

  it("⌘↵ on a focused link asks for a pane, as ⌘-click does", async () => {
    const t = await mount();
    t.open("axe.doc", { path: "guides/a.md" });
    const link = await screen.findByRole("link", { name: "the task" });
    link.focus();
    fireEvent.keyDown(link, { key: "Enter", metaKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.doc", "axe.task"]));
    expect(t.hud.getState().preview).toBeNull();
    fireEvent.keyDown(link, { key: "Enter", metaKey: true, shiftKey: true });
    await eventually(() => expect(t.ws().tabs).toHaveLength(2));
  });
});

describe("links a web page sends to a new window", () => {
  it("maps Electron's disposition: only ⌘-click's background tab asks for a pane", () => {
    expect(windowOpenOptions("background-tab")).toEqual({ pane: true });
    for (const d of ["foreground-tab", "new-window", "default", "other", undefined]) expect(windowOpenOptions(d)).toEqual({});
  });

  it("previews, or opens a pane beside the page", async () => {
    const t = await mount();
    const paneId = t.open("axe.browser", { url: "https://example.com/" });
    act(() => t.api.emitBrowserEvent({ type: "new_window", paneId, url: "https://example.com/child", disposition: "foreground-tab" }));
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "browser", url: "https://example.com/child" }));
    expect(t.widgets()).toEqual(["axe.browser"]);
    await t.esc();
    act(() => t.api.emitBrowserEvent({ type: "new_window", paneId, url: "https://example.com/child", disposition: "background-tab" }));
    await eventually(() => expect(t.widgets()).toEqual(["axe.browser", "axe.browser"]));
    expect(t.hud.getState().preview).toBeNull();
  });

  it("stops showing a load that ended before the mount reply arrived", async () => {
    const api = seeded();
    const mounted = api.browserMount.bind(api);
    api.browserMount = async (id, opts) => {
      const res = await mounted(id, opts);
      return res.ok ? { ok: true, value: { ...res.value, loading: true } } : res;
    };
    const t = await mount(api);
    t.open("axe.browser", { url: "https://example.com/" });
    await settle();
    expect(screen.queryByRole("button", { name: "Stop loading" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });
});

describe("openResource from a widget", () => {
  function rig() {
    const api = seeded();
    const hud = createHud({ form: "side" });
    const workspace = createWorkspaceStore();
    const opened = workspace.getState().openAutoSplitPane({ widgetId: "axe.tasks", bindings: {} });
    if (!opened.ok) throw new Error(opened.error.message);
    const pane = opened.value.pane;
    let openResource!: (ref: ResourceOpenRef, m?: LinkModifiers) => void;
    function Widget() {
      const containerRef = useRef<HTMLDivElement>(null);
      const host = useCanvasBoxHost({ pane, theme: "dark", reducedMotion: true, focused: true, visible: true, containerRef });
      return <button onClick={() => (openResource = (ref, m) => host.openResource(ref, m))}>grab</button>;
    }
    render(
      <AxeContext.Provider value={api}>
        <HudContext.Provider value={hud}>
          <WorkspaceContext.Provider value={workspace}>
            <ToastProvider>
              <LinkDispatchProvider originPaneId={pane.paneId}>
                <Widget />
              </LinkDispatchProvider>
            </ToastProvider>
          </WorkspaceContext.Provider>
        </HudContext.Provider>
      </AxeContext.Provider>,
    );
    fireEvent.click(screen.getByText("grab"));
    return { hud, workspace, openResource };
  }
  const TASK: ResourceOpenRef = { kind: "task", resource: { taskId: 412 } };

  it("previews without modifiers, and follows them when given", async () => {
    expect(resourceRefToLink(TASK)).toBe("task:412");
    const t = rig();
    act(() => t.openResource(TASK));
    await waitFor(() => expect(t.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    expect(Object.keys(t.workspace.getState().panes)).toHaveLength(1);
    act(() => t.hud.getState().setPreview(null));
    act(() => t.openResource(TASK, { metaKey: true }));
    await waitFor(() => expect(Object.keys(t.workspace.getState().panes)).toHaveLength(2));
    act(() => t.openResource(TASK, { metaKey: true, shiftKey: true }));
    await waitFor(() => expect(t.workspace.getState().tabs).toHaveLength(2));
    expect(t.hud.getState().preview).toBeNull();
  });
});

describe("the Preview Modal over the canvas", () => {
  it("keeps the selected run through Open in pane and New tab", async () => {
    for (const [button, tabs] of [
      ["preview-open-pane", 1],
      ["preview-open-tab", 2],
    ] as const) {
      const t = await mount();
      t.open("axe.doc", { path: "guides/a.md" });
      act(() => t.hud.getState().setPreview({ kind: "task", taskId: 412, target: "task:412", view: RUNS_VIEW }));
      const modal = await screen.findByTestId("preview-modal");
      expect((await within(modal).findByRole("tab", { name: /^Runs/ })).getAttribute("aria-selected")).toBe("true");
      fireEvent.click(screen.getByTestId(button));
      await eventually(() => expect(t.widgets()).toContain("axe.task"));
      expect(t.ws().tabs).toHaveLength(tabs);
      const pane = Object.values(t.ws().panes).find((p) => p.widgetId === "axe.task")!;
      expect(pane.config).toMatchObject(RUNS_VIEW.config);
      expect(pane.uiState).toMatchObject(RUNS_VIEW.uiState);
      cleanup();
    }
  });

  it("carries the tab picked inside the modal", async () => {
    const t = await mount();
    act(() => t.hud.getState().setPreview({ kind: "task", taskId: 412, target: "task:412" }));
    const modal = await screen.findByTestId("preview-modal");
    fireEvent.click(await within(modal).findByRole("tab", { name: /^Artifacts/ }));
    fireEvent.click(screen.getByTestId("preview-open-pane"));
    await eventually(() => expect(t.widgets()).toEqual(["axe.task"]));
    expect(Object.values(t.ws().panes)[0].config).toMatchObject({ tab: "artifacts" });
  });

  it("a link inside it replaces it; ⌘ opens a pane and closes it", async () => {
    const t = await mount();
    act(() => t.hud.getState().setPreview({ kind: "doc", path: "guides/a.md", target: "doc:guides/a.md" }));
    const modal = await screen.findByTestId("preview-modal");
    fireEvent.click(await within(modal).findByRole("link", { name: "the task" }));
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    fireEvent.click(await within(screen.getByTestId("preview-modal")).findByRole("link", { name: "the guide" }), { metaKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.doc"]));
    expect(t.hud.getState().preview).toBeNull();
  });

  it("Esc closes only it: focus goes back to the link, the pane and chat stay as they were", async () => {
    const t = await mount();
    t.open("axe.task", { taskId: 413 });
    const origin = t.open("axe.doc", { path: "guides/a.md" });
    const link = await screen.findByRole("link", { name: "the task" });
    link.focus();
    fireEvent.click(link);
    await screen.findByTestId("preview-modal");
    const before = JSON.stringify([t.ws().root, t.ws().tabs.length]);
    await t.esc();
    expect(JSON.stringify([t.ws().root, t.ws().tabs.length])).toBe(before);
    expect(t.ws().focusedPaneId).toBe(origin);
    expect(t.hud.getState().form).toBe("side");
    await eventually(() => expect(document.activeElement).toBe(link));
  });
});

describe("⌘K", () => {
  async function pick(t: Awaited<ReturnType<typeof mount>>, query: string, option: RegExp, init: LinkModifiers = {}) {
    act(() => t.hud.getState().setCmdk(true));
    const box = within(await screen.findByTestId("cmdk")).getByRole("combobox");
    fireEvent.change(box, { target: { value: query } });
    await screen.findByRole("option", { name: option });
    const footer = screen.getByTestId("cmdk-footer").textContent;
    fireEvent.keyDown(box, { key: "Enter", ...init });
    await eventually(() => expect(t.hud.getState().cmdk).toBe(false));
    return footer;
  }

  it("Enter previews an item, ⌘↵ opens a pane, ⌘⇧↵ a new tab, and the footer says so", async () => {
    const t = await mount();
    const footer = await pick(t, "task:412", /Task 412/);
    expect(footer).toContain("Preview");
    expect(footer).toContain("⌘↵ Canvas pane");
    expect(footer).toContain("⌘⇧↵ New canvas tab");
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "task", taskId: 412 }));
    expect(t.widgets()).toEqual([]);
    await t.esc();
    await pick(t, "task:412", /Task 412/, { metaKey: true });
    await eventually(() => expect(t.widgets()).toEqual(["axe.task"]));
    await pick(t, "task:413", /Task 413/, { metaKey: true, shiftKey: true });
    await eventually(() => expect(t.ws().tabs).toHaveLength(2));
    expect(t.hud.getState().preview).toBeNull();
  });

  it("a view still opens on the canvas, and a split pick still fills the place asked for", async () => {
    const t = await mount();
    expect(await pick(t, "tasks", /^Tasks/)).toContain("Open in canvas");
    await eventually(() => expect(t.widgets()).toEqual(["axe.tasks"]));
    fireEvent.keyDown(window, { key: "d", metaKey: true });
    const box = within(await screen.findByTestId("cmdk")).getByRole("combobox");
    fireEvent.change(box, { target: { value: "task:412" } });
    await screen.findByRole("option", { name: /Task 412/ });
    fireEvent.keyDown(box, { key: "Enter" });
    await eventually(() => expect(t.widgets()).toEqual(["axe.tasks", "axe.task"]));
    expect(t.hud.getState().preview).toBeNull();
  });
});

describe("a notification click", () => {
  it.each([
    ["task:412", { kind: "task", taskId: 412 }],
    ["service:web", { kind: "browser", url: "http://127.0.0.1:8790/services/web" }],
    ["routine:9", { kind: "browser", url: "http://127.0.0.1:8790/routines/9" }],
  ])("%s opens the Preview Modal over any layout, never a browser", async (ref, preview) => {
    const t = await mount(seeded(), "full");
    act(() => t.api.clickNotification({ kind: "ref", ref }));
    await eventually(() => expect(t.hud.getState().preview).toMatchObject(preview));
    expect(await screen.findByTestId("preview-modal")).toBeTruthy();
    expect(t.hud.getState().form).toBe("full");
    expect(t.widgets()).toEqual([]);
    expect(t.api.calls.filter((c) => c.method === "openExternal" || c.method === "openPortal")).toEqual([]);
  });

  it("closes ⌘K and Settings, so the modal is on top", async () => {
    const t = await mount();
    act(() => t.hud.getState().setCmdk(true));
    await screen.findByTestId("cmdk");
    act(() => t.api.clickNotification({ kind: "ref", ref: "task:412" }));
    await screen.findByTestId("preview-modal");
    expect(screen.queryByTestId("cmdk")).toBeNull();
    await t.esc();
    act(() => t.api.emitOpenSettings("general"));
    await screen.findByRole("dialog", { name: "Settings" });
    act(() => t.api.clickNotification({ kind: "ref", ref: "task:413" }));
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ taskId: 413 }));
    await eventually(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    expect(screen.getByTestId("preview-modal")).toBeTruthy();
  });

  it("waits for the connection, then opens once; a chat opens at once and closes the preview", async () => {
    const t = await mount();
    act(() => t.api.setConn({ status: "reconnecting" }));
    act(() => t.api.clickNotification({ kind: "ref", ref: "task:412" }));
    await settle();
    expect(t.hud.getState().preview).toBeNull();
    act(() => t.api.setConn({ status: "connected" }));
    await screen.findByTestId("preview-modal");
    await t.esc();
    act(() => t.api.setConn({ status: "reconnecting" }));
    act(() => t.api.setConn({ status: "connected" }));
    await settle();
    expect(t.hud.getState().preview).toBeNull();

    act(() => t.hud.getState().setPreview({ kind: "task", taskId: 412, target: "task:412" }));
    act(() => t.api.setConn({ status: "reconnecting" }));
    act(() => t.api.clickNotification({ kind: "chat", chatId: 2, threadId: null }));
    await eventually(() => expect(t.hud.getState()).toMatchObject({ chatId: 2, preview: null }));
  });

  it("one clicked before the window was up opens when it mounts", async () => {
    const api = seeded();
    api.bots.push(botOf("nova"));
    api.openTarget = { kind: "ref", ref: "task:412" };
    await mount(api);
    expect(await screen.findByTestId("preview-modal")).toBeTruthy();
    expect(api.openTarget).toBeNull();
  });
});
