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
import { linkAt } from "./link-menu";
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

const SHA = "a".repeat(64);
const attachment = (name: string, mime: string, sha256 = SHA) => ({ sha256, name, mime, size: 2048 });

async function mount(text: string, refs: string[] = [], attachments: ReturnType<typeof attachment>[] = []) {
  const api = new MockApi();
  api.messages.set(1, []);
  api.refs.set("task:412", { ref: "task:412", kind: "task", id: "412", found: true, title: "A task", state: "pending" });
  api.say(1, "bot:cos", text, { refs, attachments });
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

describe("Open in canvas", () => {
  it("does what Cmd+click does, for a link and for a chip", async () => {
    const t = await mount("See [the page](https://example.com/a) and task:412", ["task:412"]);
    t.api.menuPick = { act: "pane" };
    fireEvent.contextMenu(await screen.findByRole("link", { name: "the page" }));
    await eventually(() => expect(t.panes().map((p) => p.bindings)).toEqual([{ url: "https://example.com/a" }]));
    fireEvent.contextMenu(await screen.findByRole("button", { name: /^task:412 A task/ }));
    await eventually(() => expect(t.panes().map((p) => p.widgetId).sort()).toEqual(["axe.browser", "axe.task"]));
    expect(t.hud.getState().preview).toBeNull();
  });
});

describe("pictures and files", () => {
  it("a chat's picture and file name their bytes; Open is their click", async () => {
    const other = "b".repeat(64);
    const t = await mount("Here", [], [attachment("Holiday photo.png", "image/png"), attachment("report.zip", "application/zip", other)]);
    fireEvent.contextMenu((await screen.findByRole("button", { name: "Open image Holiday photo.png" })).querySelector("img")!);
    const file = screen.getByRole("button", { name: "Open file report.zip" });
    fireEvent.contextMenu(file);
    fireEvent.contextMenu(screen.getByRole("link", { name: "Download" }));
    const zip = { ref: `blob:${other}`, item: { kind: "file", source: `blob:${other}`, name: "report.zip" } };
    expect(t.menus()).toEqual([{ ref: `blob:${SHA}`, item: { kind: "image", source: `blob:${SHA}`, name: "Holiday photo.png" } }, zip, zip]);
    t.api.menuPick = { act: "pane" };
    fireEvent.contextMenu(file);
    await eventually(() => expect(t.panes().map((p) => p.bindings)).toEqual([{ sha256: other, name: "report.zip" }]));
    t.api.menuPick = { act: "open" };
    fireEvent.contextMenu(file);
    await eventually(() => expect(t.hud.getState().preview).toMatchObject({ kind: "blob", sha256: other, name: "report.zip" }));
  });

  it("a video and a voice note are files too, and Open in canvas keeps the name", async () => {
    const t = await mount("Here", [], [attachment("clip.mp4", "video/mp4")]);
    await eventually(() => expect(document.querySelector("video")).toBeTruthy());
    t.api.menuPick = { act: "pane" };
    fireEvent.contextMenu(document.querySelector("video")!);
    expect(t.menus()).toEqual([{ ref: `blob:${SHA}`, item: { kind: "file", source: `blob:${SHA}`, name: "clip.mp4" } }]);
    await eventually(() => expect(t.panes().map((p) => p.bindings)).toEqual([{ sha256: SHA, name: "clip.mp4" }]));
  });

  it.each([
    ["image", "photo.png", "image/png", "Could not copy the image"],
    ["save", "photo.png", "image/png", "Could not save the image"],
    ["save", "report.zip", "application/zip", "Could not save the file"],
  ] as const)("a failed %s of %s says so in plain words", async (act, name, mime, title) => {
    const t = await mount("Here", [], [attachment(name, mime)]);
    t.api.menuPick = { act, error: "It is no longer on the server." };
    fireEvent.contextMenu(await screen.findByRole("button", { name: new RegExp(name) }));
    expect((await screen.findAllByText(title)).length).toBeGreaterThan(0);
    expect(screen.getAllByText("It is no longer on the server.").length).toBeGreaterThan(0);
  });

  it("knows a picture in a link, and the item a pane or the preview shows", () => {
    document.body.innerHTML = `
      <a href="https://example.com/story"><img id="linked" data-item="image" data-link="blob:${SHA}"></a>
      <div data-item="file" data-link="blob:${SHA}" data-name="a.txt" data-shown><p id="pane">text</p></div>
      <div data-preview-modal><img id="preview" data-item="image" data-link="/d/art/a.png" data-shown></div>
      <img id="plain">`;
    const at = (id: string) => {
      const link = linkAt(document.getElementById(id));
      return link && { target: link.target, ...link.more };
    };
    const item = { kind: "image", source: `blob:${SHA}` };
    expect(at("linked")).toEqual({ target: "https://example.com/story", item });
    expect(at("pane")).toEqual({ target: `blob:${SHA}`, item: { ...item, kind: "file", name: "a.txt" }, shown: "pane" });
    expect(at("preview")).toEqual({ target: "/d/art/a.png", item: { kind: "image", source: "/d/art/a.png" }, shown: "preview" });
    expect(at("plain")).toBeNull();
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
