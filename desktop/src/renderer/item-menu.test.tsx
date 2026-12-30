// @vitest-environment jsdom
/**
 * Right-click on a message, a code block, and a chat or thread in the list:
 * the menu offers what the item's buttons do here, each item does what its
 * button does, and a more specific thing under the pointer keeps its own menu.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAP } from "@axe-os/client-core";
import type { ItemAction, MenuLink } from "../shared/ipc";
import { FakeMic, MockApi, chatOf } from "../test/mock-api";
import { eventually } from "../test/render";
import { App } from "./app";
import { createHud } from "./hud-store";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

beforeEach(() => Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true }));
afterEach(() => {
  cleanup();
  getSelection()?.removeAllRanges();
  localStorage.clear();
});

const SHA = "a".repeat(64);

function setup(init: Parameters<typeof createHud>[0] = { form: "full", chatId: 1 }) {
  const api = new MockApi();
  api.messages.set(1, []);
  const hud = createHud(init);
  const menus = () => api.calls.filter((c) => c.method === "linkMenu").map((c) => c.args[0] as MenuLink);
  const sent = (method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);
  return { api, hud, menus, sent, show: () => render(<App api={api} hud={hud} recorder={new FakeMic()} />) };
}
type Setup = ReturnType<typeof setup>;

/** Right-clicks `at`; the actions its menu offers, or null when Main is left to answer. */
function does(t: Setup, at: Element, pick: ItemAction | null = null): ItemAction[] | null {
  t.api.menuPick = pick && { act: pick };
  const before = t.menus().length;
  fireEvent.pointerDown(at, { button: 2 });
  const left = fireEvent.contextMenu(at, { button: 2 });
  const asked = t.menus().slice(before);
  expect(asked.length).toBe(left ? 0 : 1);
  return left ? null : (asked[0]!.does ?? null);
}

const messageOf = async (words: string | RegExp) => (await screen.findByText(words)).closest("article")!;

describe("a message", () => {
  const say = (t: Setup, sender: string, text: string, more = {}) => t.api.say(1, sender, text, more);

  it("offers Reply, Reply in thread and Copy text; Edit and Delete only on one's own", async () => {
    const t = setup();
    say(t, "bot:cos", "from the bot");
    say(t, "owner", "from me");
    t.show();
    expect(does(t, await messageOf("from the bot"))).toEqual(["reply", "thread", "text"]);
    expect(does(t, await messageOf("from me"))).toEqual(["reply", "thread", "text", "edit", "delete"]);
  });

  it("offers nothing on a deleted one, and only Copy text in a read-only chat", async () => {
    const t = setup({ form: "full", chatId: 9 });
    t.api.chats.push(chatOf(9, ["bot:cos", "bot:ops"], { last_message: 1 }));
    t.api.messages.set(9, []);
    t.api.say(9, "bot:cos", "between bots");
    t.api.say(9, "bot:ops", "", { flags: { deleted: true } });
    t.show();
    expect(does(t, await messageOf("between bots"))).toEqual(["text"]);
    expect(does(t, await messageOf("Message deleted"))).toBeNull();
  });

  it("leaves out Reply in thread where the server has no threads", async () => {
    const t = setup();
    t.api.setConn({ capabilities: [CAP.chatWs] });
    say(t, "bot:cos", "from the bot");
    t.show();
    const message = await messageOf("from the bot");
    expect(within(message).getByRole<HTMLButtonElement>("button", { name: "Reply in thread" }).disabled).toBe(true);
    expect(does(t, message)).toEqual(["reply", "text"]);
  });

  it.each(["menu", "button"] as const)("Reply, Copy text and Reply in thread do the same from the %s", async (how) => {
    const t = setup();
    const m = say(t, "bot:cos", "from the bot");
    t.show();
    const message = await messageOf("from the bot");
    const press = (act: ItemAction, name: string) =>
      how === "menu" ? void does(t, message, act) : void fireEvent.click(within(message).getByRole("button", { name }));
    press("text", "Copy");
    await eventually(() => expect(t.api.clipboard).toEqual(["from the bot"]));
    press("reply", "Reply");
    await eventually(() => expect(t.hud.getState().reply).toMatchObject({ chat: 1, message: { id: m.id } }));
    press("thread", "Reply in thread");
    await eventually(() => expect(t.hud.getState().threadDraft).toBe(m.id));
  });

  it("Edit opens the editor, which has the text field's own menu; Delete asks first", async () => {
    const t = setup();
    const m = say(t, "owner", "from me");
    t.show();
    const message = await messageOf("from me");
    does(t, message, "delete");
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("Delete this message?");
    expect(t.sent("editMessage")).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Delete" }));
    await eventually(() => expect(t.sent("editMessage")).toMatchObject([[1, m.id, { delete: true }]]));
    cleanup();

    const u = setup();
    say(u, "owner", "from me");
    u.show();
    const mine = await messageOf("from me");
    does(u, mine, "edit");
    const field = await within(mine).findByRole("textbox", { name: "Edit message" });
    expect(does(u, field)).toBeNull();
    expect(does(u, mine)).toBeNull();
  });

  it("does nothing when the message was deleted under the open menu", async () => {
    const t = setup();
    const m = say(t, "owner", "from me");
    t.show();
    const message = await messageOf("from me");
    let pick: (r: Awaited<ReturnType<MockApi["linkMenu"]>>) => void = () => {};
    t.api.linkMenu = () => new Promise((done) => (pick = done));
    fireEvent.contextMenu(message);
    t.api.emit({ type: "message_updated", chat_id: 1, message: { ...m, text: "", flags: { deleted: true } } });
    await screen.findByText("Message deleted");
    await act(async () => pick({ ok: true, value: { act: "delete" } }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("what is under the pointer wins", () => {
  const TEXT = "See [the page](https://example.com/a) and some words\n\n```sh\necho hi\n```";
  const attachments = [{ sha256: SHA, name: "photo.png", mime: "image/png", size: 9 }];
  async function mounted() {
    const t = setup();
    t.api.say(1, "bot:cos", TEXT, { attachments });
    t.show();
    const message = (await screen.findByRole("link", { name: "the page" })).closest("article")!;
    return { ...t, message, words: within(message).getByText(/some words/) };
  }

  it("a link and a picture keep their own menu", async () => {
    const t = await mounted();
    does(t, within(t.message).getByRole("link", { name: "the page" }));
    does(t, within(t.message).getByRole("button", { name: "Open image photo.png" }));
    expect(t.menus()).toEqual([{ url: "https://example.com/a" }, { ref: `blob:${SHA}`, item: { kind: "image", source: `blob:${SHA}`, name: "photo.png" } }]);
  });

  it("a code block adds Copy code to the message's menu, and copies the block", async () => {
    const t = await mounted();
    const code = t.message.querySelector("pre")!;
    expect(does(t, code, "code")).toEqual(["code", "reply", "thread", "text"]);
    await eventually(() => expect(t.api.clipboard).toEqual(["echo hi"]));
    does(t, code, "text");
    await eventually(() => expect(t.api.clipboard[0]).toBe(TEXT));
  });

  /** Selects `node`'s text, drawn as a box from 100 to 200. */
  function select(node: Node) {
    getSelection()!.selectAllChildren(node);
    Range.prototype.getClientRects = () => [{ left: 100, right: 200, top: 100, bottom: 120 }] as unknown as DOMRectList;
  }
  const at = (clientX: number) => ({ button: 2, clientX, clientY: 110 });

  it("selected text keeps Copy; beside it the message answers, and the selection stays", async () => {
    const t = await mounted();
    select(t.words);
    fireEvent.pointerDown(t.words, at(150));
    expect(fireEvent.contextMenu(t.words, at(150))).toBe(true);
    fireEvent.pointerDown(t.words, at(300));
    expect(fireEvent.contextMenu(t.words, at(300))).toBe(false);
    expect(t.menus()).toEqual([{ does: ["reply", "thread", "text"] }]);
    expect(String(getSelection())).toContain("some words");
  });

  it("the word macOS selects under the press is not the person's selection", async () => {
    const t = await mounted();
    fireEvent.pointerDown(t.words, at(150));
    select(t.words);
    expect(fireEvent.contextMenu(t.words, at(150))).toBe(false);
    expect(String(getSelection())).toBe("");
    const link = within(t.message).getByRole("link", { name: "the page" });
    fireEvent.pointerDown(link, { button: 0, ctrlKey: true });
    select(link);
    fireEvent.contextMenu(link, { button: 0, ctrlKey: true });
    expect(t.menus()).toEqual([{ does: ["reply", "thread", "text"] }, { url: "https://example.com/a" }]);
  });
});

describe("a chat or thread in the list", () => {
  const thread = (id: number, members: string[], title: string) =>
    chatOf(id, members, { kind: "thread", parent_chat_id: 1, root_message_id: 1, title, last_message: 500, updated_at: "2026-12-18T12:00:00Z" });

  async function list(threads = [thread(50, ["owner", "bot:cos"], "Rollout"), thread(51, ["bot:ops", "bot:cos"], "Not mine")]) {
    const t = setup();
    t.api.chats.push(...threads);
    for (const c of threads) t.api.messages.set(c.id, []);
    t.api.chats.find((c) => c.id === 1)!.thread_summary = { total: threads.length, unread: 0, working: 0 };
    t.show();
    const rail = within(await screen.findByTestId("chat-rail"));
    const row = async (title: string) => (await rail.findByTitle(title)) as HTMLElement;
    return { ...t, rail, row };
  }

  it("a thread offers Open, Rename and Archive only where its row does", async () => {
    const t = await list();
    expect(does(t, await t.row("Rollout"))).toEqual(["open", "rename", "archive"]);
    expect(does(t, await t.row("Not mine"))).toEqual(["open"]);
    expect(t.rail.queryByTestId("thread-rename-51")).toBeNull();
  });

  it("Rename starts the edit in place, Archive archives, Open opens", async () => {
    const t = await list();
    does(t, await t.row("Rollout"), "rename");
    const field = await t.rail.findByTestId("thread-rename-input-50");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(does(t, field)).toBeNull();
    expect(t.hud.getState().threadId).toBeNull();
    fireEvent.keyDown(field, { key: "Escape" });
    does(t, await t.row("Rollout"), "open");
    await eventually(() => expect(t.hud.getState().threadId).toBe(50));
    does(t, await t.row("Rollout"), "archive");
    await eventually(() => expect(t.sent("updateChat")).toEqual([[50, { archived: true }]]));
  });

  it("a chat with one bot offers what can be done to it, a read-only one only Open", async () => {
    const t = await list();
    expect(does(t, await t.row("cos"), "renameBot")).toEqual(["botSettings", "pauseBot", "renameBot", "archiveBot", "open"]);
    expect((await screen.findByTestId("rename-bot")).querySelector("input")!.value).toBe("cos");
    const other = t.rail.getAllByTitle(/Read-only/)[0]!;
    expect(does(t, other, "open")).toEqual(["open"]);
    await eventually(() => expect(t.hud.getState().chatId).toBe(3));
  });

  it("the page of all threads and the chat switcher have the menus of their rows", async () => {
    const t = await list();
    fireEvent.click(await t.rail.findByTestId("all-threads-1"));
    const page = within(await t.rail.findByTestId("sidebar-threads-page"));
    expect(does(t, await page.findByTitle("Rollout"), "open")).toEqual(["open"]);
    await eventually(() => expect(t.hud.getState().threadId).toBe(50));
    cleanup();

    const u = setup({ form: "side", chatId: 1 });
    u.show();
    fireEvent.click(await screen.findByRole("button", { name: /Switch chat/ }));
    const switcher = within(await screen.findByTestId("local-chat-switcher"));
    expect(does(u, switcher.getByTitle("cos"), "renameBot")).toEqual(["botSettings", "pauseBot", "renameBot", "archiveBot", "open"]);
    await screen.findByTestId("rename-bot");
  });

  it("the open chat's title renames its bot, and an open thread's header has its buttons' actions", async () => {
    const t = await list();
    does(t, await t.row("Rollout"), "open");
    const pane = await waitFor(() => document.querySelector<HTMLElement>('[data-pane="thread"]')!.querySelector("header")!);
    await waitFor(() => expect(does(t, pane, "rename")).toEqual(["rename", "archive"]));
    expect(await within(pane).findByTestId("thread-title-input")).toBeTruthy();
    does(t, pane, "archive");
    await eventually(() => expect(t.sent("updateChat")).toEqual([[50, { archived: true }]]));
    expect(does(t, screen.getByTestId("chat-title-trigger"), "renameBot")).toEqual(["botSettings", "pauseBot", "renameBot", "archiveBot"]);
    await screen.findByTestId("rename-bot");
  });

  it("the keyboard opens it at the focused row", async () => {
    const t = await list();
    fireEvent.contextMenu(await t.row("Rollout"), { button: -1, clientX: 90, clientY: 200 });
    expect(t.menus()).toEqual([{ does: ["open", "rename", "archive"], at: [90, 200] }]);
  });
});

describe("a row of the search", () => {
  const rows = async (t: Setup, q: string) => {
    fireEvent.change(within(await screen.findByTestId("cmdk")).getByRole("combobox"), { target: { value: q } });
  };
  async function search(show: (t: Setup) => void) {
    const t = setup({ form: "side", chatId: 1 });
    t.api.searchCatalog = [
      { ref: "doc:notes/a.md", kind: "doc", id: "notes/a.md", title: "Doc A", subtitle: "notes/a.md", path_or_id: "notes/a.md", owner: "bot:cos", archived: false, updated_at: "2026-12-19T00:00:00Z" },
    ];
    t.show();
    act(() => show(t));
    await rows(t, "Doc A");
    return { ...t, row: await screen.findByRole("option", { name: /Doc A/ }) };
  }

  it("has the menu of what it opens, and Open is the click", async () => {
    const t = await search((t) => t.hud.getState().setCmdk(true));
    does(t, t.row, "open");
    expect(t.menus()).toEqual([{ ref: "doc:notes/a.md" }]);
    await screen.findByTestId("preview-modal");
    expect(screen.queryByTestId("cmdk")).toBeNull();
  });

  it("only opens a chat, and has no menu on a command", async () => {
    const t = await search((t) => t.hud.getState().setCmdk(true));
    await rows(t, "cos");
    const chat = await waitFor(() => screen.getAllByRole("option").find((o) => o.dataset.kind === "bot") ?? Promise.reject(new Error("no bot yet")));
    expect(does(t, chat)).toEqual(["open"]);
    await rows(t, "settings");
    expect(does(t, (await screen.findAllByRole("option", { name: /settings/i }))[0]!)).toBeNull();
  });

  it("has none while it picks what goes into a new tab", async () => {
    const t = await search((t) => t.hud.getState().openCmdkForNewTab());
    expect(does(t, t.row)).toBeNull();
  });
});
