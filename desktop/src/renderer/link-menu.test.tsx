// @vitest-environment jsdom
/**
 * Right-click on a link asks Main for its menu with the address as written,
 * and Open follows the click rule. A link Axe refuses says so in plain words
 * with Copy link, in the preview or in a toast.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINK_HAS_LOGIN, LINK_TOO_LONG } from "../shared/browser";
import { FakeMic, MockApi } from "../test/mock-api";
import { eventually } from "../test/render";
import { App } from "./app";
import { createHud } from "./hud-store";
import { menuLink } from "./link-router";
import { createWorkspaceStore } from "./workspace-store";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const LONG = "https://github.com/compare?q=".padEnd(4800, "x");
const OVER = "https://github.com/compare?q=".padEnd(9000, "x");

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function mount(text: string, refs: string[] = []) {
  const api = new MockApi();
  api.messages.set(1, []);
  api.refs.set("task:412", { ref: "task:412", kind: "task", id: "412", found: true, title: "A task", state: "pending" });
  api.say(1, "bot:cos", text, { refs });
  const hud = createHud();
  const workspace = createWorkspaceStore();
  render(<App api={api} hud={hud} workspace={workspace} recorder={new FakeMic()} />);
  const menus = () => api.calls.filter((c) => c.method === "linkMenu").map((c) => c.args[0]);
  const panes = () => Object.values(workspace.getState().panes);
  return { api, hud, menus, panes };
}

describe("what a link's menu is about", () => {
  it("is an address as written, or the ref of an axe item", () => {
    const server = "https://axe.example.com/";
    expect(menuLink("https://x.example/\u6587?a=%26", server)).toEqual({ url: "https://x.example/\u6587?a=%26" });
    expect(menuLink("/d/a.md?version=1", server)).toEqual({ url: "https://axe.example.com/d/a.md?version=1" });
    expect(menuLink("doc:guides/a.md#top", server)).toEqual({ ref: "doc:guides/a.md" });
    expect(menuLink("task:#42", server)).toEqual({ ref: "task:42" });
    for (const none of ["#heading", "blob:https://app/1", "axe-blob://blob/x", "data:image/png;base64,x", " "]) expect(menuLink(none, server), none).toBeNull();
  });
});

describe("right-click in a chat", () => {
  it("asks for the menu with the exact address, and Open previews it", async () => {
    const link = "https://example.com/\u6587\u4ef6?a=1%26b";
    const t = await mount(`See [the page](${link}).`);
    t.api.menuPick = { act: "open" };
    // fireEvent returns false when the default was prevented: Main shows no second menu.
    expect(fireEvent.contextMenu(await screen.findByRole("link", { name: "the page" }))).toBe(false);
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "browser", url: new URL(link).href }));
    expect(t.menus()).toEqual([{ url: link }]);
  });

  it("names the item of a ref chip, and leaves other places alone", async () => {
    const t = await mount("Look at task:412 now", ["task:412"]);
    fireEvent.contextMenu(await screen.findByRole("button", { name: /^task:412 A task/ }));
    expect(t.menus()).toEqual([{ ref: "task:412" }]);
    expect(fireEvent.contextMenu(screen.getByText(/Look at/))).toBe(true);
    expect(t.menus()).toHaveLength(1);
    expect(t.hud.getState().preview).toBeNull();
  });

  it("says why the browser did not open it, with Copy link", async () => {
    const t = await mount("Open [docs](http://intranet.example/guide).");
    t.api.menuPick = { act: "browser", error: "Only https." };
    fireEvent.contextMenu(await screen.findByRole("link", { name: "docs" }));
    const copy = (await screen.findAllByRole("button", { name: "Copy link" }))[0]!;
    expect(screen.getAllByText(/Only https\./).length).toBeGreaterThan(0);
    await act(async () => void fireEvent.click(copy));
    expect(t.api.clipboard).toEqual(["http://intranet.example/guide"]);
  });
});

describe("long and refused links", () => {
  it("one the browser cannot take either says so in the preview", async () => {
    const t = await mount(`Open [compare](${OVER}).`);
    t.api.menuPick = { act: "browser", error: LINK_TOO_LONG };
    fireEvent.contextMenu(await screen.findByRole("link", { name: "compare" }));
    expect((await screen.findByTestId(/^browser-refused-/)).textContent).toContain(LINK_TOO_LONG);
  });

  it("opens 4,800 characters in the preview and in a pane", async () => {
    const t = await mount(`Open [compare](${LONG}).`);
    const link = await screen.findByRole("link", { name: "compare" });
    fireEvent.click(link);
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "browser", url: LONG }));
    expect(screen.queryByTestId(/^browser-refused-/)).toBeNull();
    await act(async () => t.hud.getState().setPreview(null));
    fireEvent.click(link, { ctrlKey: true });
    await eventually(() => expect(t.panes().map((p) => p.bindings.url)).toEqual([LONG]));
  });

  it.each([
    ["too long", OVER, LINK_TOO_LONG, {}],
    ["too long, for a pane", OVER, LINK_TOO_LONG, { ctrlKey: true }],
    ["too long, for the browser", OVER, LINK_TOO_LONG, { altKey: true }],
    ["with a password", "https://user:pw@example.com/a", LINK_HAS_LOGIN, {}],
  ])("a link %s says so in the preview and can be copied", async (_name, url, words, keys) => {
    const t = await mount(`Open [compare](${url}).`);
    fireEvent.click(await screen.findByRole("link", { name: "compare" }), keys);
    const card = within(await screen.findByTestId(/^browser-refused-/));
    expect(card.getByText(words)).toBeTruthy();
    expect(document.body.textContent).not.toContain("a string of at most");
    expect(t.panes()).toEqual([]);
    await act(async () => void fireEvent.click(card.getByRole("button", { name: "Copy link" })));
    expect(t.api.clipboard).toEqual([url]);
    expect(card.getByRole("button", { name: "Copied" })).toBeTruthy();
  });
});
