// @vitest-environment jsdom
/**
 * Option (Alt) held while opening a web URL opens it in the default browser
 * (`link-router.ts` `opensInDefaultBrowser`): the rule itself, and each
 * surface that passes the key on. Axe refs ignore it.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import { App } from "./app";
import { createHud } from "./hud-store";
import { chatClickModeFromModifiers, chatLinkOptions, dispatchAppLink, type AppLinkOptions } from "./link-router";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const SHA = "a".repeat(64);
const SERVER = "https://axe.example.com";

function setup() {
  const api = new MockApi();
  const hud = createHud({ form: "full", chatId: 1 });
  const workspace = createWorkspaceStore();
  const ctx = { api, hud, workspace, serverHost: "axe.example.com", serverUrl: SERVER };
  const calls = (method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args[0]);
  const untouched = () => {
    expect(Object.keys(workspace.getState().panes)).toHaveLength(0);
    expect(workspace.getState().tabs).toHaveLength(1);
    expect(hud.getState().preview).toBeNull();
    expect(hud.getState().form).toBe("full");
  };
  return { api, hud, workspace, ctx, calls, untouched };
}

describe("Option in the link router", () => {
  it("passes Option on beside the ⌘ / ⇧ mode", () => {
    expect(chatLinkOptions({})).toEqual({ preview: true });
    expect(chatLinkOptions({ altKey: true })).toEqual({ preview: true, altKey: true });
    expect(chatLinkOptions({ altKey: true, metaKey: true })).toEqual({ altKey: true });
    expect(chatLinkOptions({ altKey: true, ctrlKey: true, shiftKey: true })).toEqual({ newTab: true, altKey: true });
    expect(chatLinkOptions({ metaKey: true, shiftKey: true })).toEqual({ newTab: true });
    expect(chatClickModeFromModifiers({ altKey: true })).toBe("preview");
  });

  it.each<[string, AppLinkOptions]>([
    ["⌥", chatLinkOptions({ altKey: true })],
    ["⌥⌘", chatLinkOptions({ altKey: true, metaKey: true })],
    ["⌥⇧", chatLinkOptions({ altKey: true, shiftKey: true })],
    ["⌥⌘⇧", chatLinkOptions({ altKey: true, metaKey: true, shiftKey: true })],
  ])("%s on a web URL opens the browser once and leaves canvas, chat and preview alone", async (_keys, opts) => {
    const t = setup();
    expect(await dispatchAppLink("https://example.com/docs", t.ctx, opts)).toEqual({
      ok: true,
      action: "external",
      url: "https://example.com/docs",
    });
    expect(t.calls("openExternal")).toEqual(["https://example.com/docs"]);
    t.untouched();
  });

  it("opens portal URLs as pasted, tunnels at their Portal page and blobs through a signed link", async () => {
    const t = setup();
    const task = `${SERVER}/tasks/412?tab=runs`;
    const doc = `${SERVER}/d/guides/a.md?version=abc`;
    for (const url of [task, doc, `${SERVER}/b/${SHA}`, "tunnel:7a2"]) await dispatchAppLink(url, t.ctx, { preview: true, altKey: true });
    expect(t.calls("openExternal")).toEqual([task, doc]);
    expect(t.calls("openPortal")).toEqual([`blob:${SHA}`, "tunnel:7a2"]);
    t.untouched();
  });

  it("is ignored on axe refs", async () => {
    const t = setup();
    expect(await dispatchAppLink("doc:guides/a.md", t.ctx, chatLinkOptions({ altKey: true }))).toEqual({ ok: true, action: "preview", kind: "doc" });
    expect(await dispatchAppLink("task:412", t.ctx, chatLinkOptions({ altKey: true }))).toEqual({ ok: true, action: "preview", kind: "task" });
    expect(await dispatchAppLink(`blob:${SHA}`, t.ctx, chatLinkOptions({ altKey: true }))).toEqual({ ok: true, action: "preview", kind: "blob" });
    expect(await dispatchAppLink("task:412", t.ctx, chatLinkOptions({ altKey: true, metaKey: true }))).toMatchObject({ ok: true, action: "pane" });
    expect([...t.calls("openExternal"), ...t.calls("openPortal")]).toEqual([]);
  });

  it("keeps unsafe schemes denied and reports a URL Main refuses", async () => {
    const t = setup();
    expect(await dispatchAppLink("javascript:alert(1)", t.ctx, { altKey: true })).toEqual({ ok: false, reason: "unsafe_protocol" });
    expect(t.calls("openExternal")).toEqual([]);
    vi.spyOn(t.api, "openExternal").mockResolvedValue({ ok: false, status: 403, error: "not allowed" });
    expect(await dispatchAppLink("http://intranet.example/", t.ctx, { altKey: true })).toEqual({
      ok: false,
      reason: "external_refused",
      message: "not allowed",
    });
    t.untouched();
  });
});

describe("Option on each surface", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  async function mount(text: string, refs: string[] = []) {
    const api = new MockApi();
    api.messages.set(1, []);
    api.refs.set("tunnel:7a2", { ref: "tunnel:7a2", kind: "tunnel", id: "7a2", found: true, name: "Demo", state: "open" });
    api.docs.set("guides/a.md", {
      path: "guides/a.md",
      version: "1111222233334444555566667777888899990000",
      kind: "file",
      updated_at: "2026-12-18T08:00:00Z",
      content: "See [the site](https://example.com/from-doc).\n",
    });
    api.tasks.set(412, {
      id: 412,
      title: "A task",
      detail: "Read [spec link](https://example.com/from-spec).",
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
    api.taskEvents.set(412, [{ id: 1, task_id: 412, at: "2026-12-18T09:00:00Z", actor: "agent", kind: "artifact", session: null, from_value: null, to_value: null, body: "https://example.com/artifact" }]);
    api.say(1, "bot:cos", text, { refs });
    const external = vi.spyOn(api, "openExternal");
    const portal = vi.spyOn(api, "openPortal");
    const hud = createHud();
    const workspace = createWorkspaceStore();
    render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
    const panes = () => Object.values(workspace.getState().panes).map((p) => p.widgetId);
    return { api, external, portal, hud, workspace, panes };
  }

  it("chat link: the click's default (a download) is prevented and a refusal shows a toast", async () => {
    const t = await mount("Open [docs](https://example.com/guide).");
    const link = await screen.findByRole("link", { name: "docs" });
    // fireEvent returns false when the default was prevented.
    expect(fireEvent.click(link, { altKey: true })).toBe(false);
    await eventually(() => expect(t.external).toHaveBeenCalledWith("https://example.com/guide"));
    t.external.mockResolvedValue({ ok: false, status: 403, error: "that link may not open outside the app" });
    fireEvent.click(link, { altKey: true });
    await eventually(() => expect(screen.getAllByText("Could not open in your browser").length).toBeGreaterThan(0));
    expect(t.panes()).toEqual([]);
    expect(t.hud.getState().preview).toBeNull();
  });

  it("tunnel chip in a message", async () => {
    const t = await mount("Try tunnel:7a2 now", ["tunnel:7a2"]);
    fireEvent.click(await screen.findByRole("button", { name: /^tunnel:7a2 Demo/ }), { altKey: true });
    await eventually(() => expect(t.portal).toHaveBeenCalledWith("tunnel:7a2"));
    expect(t.hud.getState().preview).toBeNull();
  });

  it("links in a doc pane and in a doc preview", async () => {
    const t = await mount("Read [the guide](doc:guides/a.md).");
    const guide = await screen.findByRole("link", { name: "the guide" });
    fireEvent.click(guide, { altKey: true });
    fireEvent.click(await screen.findByRole("link", { name: "the site" }), { altKey: true });
    await eventually(() => expect(t.external).toHaveBeenCalledTimes(1));
    expect(t.hud.getState().preview).toMatchObject({ kind: "doc" });
    fireEvent.click(screen.getByTestId("preview-open-pane"));
    await eventually(() => expect(t.panes()).toEqual(["axe.doc"]));
    fireEvent.click(await screen.findByRole("link", { name: "the site" }), { altKey: true });
    await eventually(() => expect(t.external).toHaveBeenCalledTimes(2));
    expect(t.external).toHaveBeenLastCalledWith("https://example.com/from-doc");
    expect(t.panes()).toEqual(["axe.doc"]);
  });

  it("links and artifacts in a task pane", async () => {
    const t = await mount("See [the task](task:412).");
    fireEvent.click(await screen.findByRole("link", { name: "the task" }), { metaKey: true });
    fireEvent.click(await screen.findByRole("link", { name: "spec link" }), { altKey: true });
    await eventually(() => expect(t.external).toHaveBeenLastCalledWith("https://example.com/from-spec"));
    fireEvent.click(screen.getByRole("tab", { name: /^Artifacts/ }));
    fireEvent.click(await screen.findByRole("button", { name: "https://example.com/artifact" }), { altKey: true });
    await eventually(() => expect(t.external).toHaveBeenLastCalledWith("https://example.com/artifact"));
    expect(t.panes()).toEqual(["axe.task"]);
  });

  it("Preview Modal's Open in pane and New tab on a web page; the preview stays", async () => {
    const t = await mount("Open [docs](https://example.com/guide).");
    fireEvent.click(await screen.findByRole("link", { name: "docs" }));
    fireEvent.click(await screen.findByTestId("preview-open-pane"), { altKey: true });
    fireEvent.click(screen.getByTestId("preview-open-tab"), { altKey: true });
    await eventually(() => expect(t.external).toHaveBeenCalledTimes(2));
    expect(t.hud.getState().preview).toMatchObject({ kind: "browser" });
    expect(t.panes()).toEqual([]);
  });

  it("⌘K web result with ⌥↵", async () => {
    const t = await mount("hi");
    act(() => t.hud.getState().setCmdk(true));
    const box = await screen.findByRole("combobox");
    fireEvent.change(box, { target: { value: "https://example.com/typed" } });
    await screen.findByRole("option", { name: /example\.com\/typed/ });
    fireEvent.keyDown(box, { key: "Enter", altKey: true });
    await eventually(() => expect(t.external).toHaveBeenCalledWith("https://example.com/typed"));
    expect(t.panes()).toEqual([]);
  });
});
