// @vitest-environment jsdom
/**
 * Task 3826 on the real App and MockApi: Reply in thread opens a draft
 * (the root and an empty composer) and stores nothing; closing it leaves
 * no thread and no thread marker; the first send creates the thread and
 * posts the message to it. A thread opened and never written in (made by
 * the old behaviour) shows as none, and the first send there reuses it.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { chatOf, MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp, settle } from "../test/render";
import { createHud } from "./hud-store";

const messages = () => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll<HTMLElement>("article")];
const hello = () => messages().find((a) => a.textContent?.includes("Hello, I am"));
const pane = () => screen.queryByRole("region", { name: "Thread" });
const threadBox = () => document.querySelector<HTMLElement>('[data-composer="thread"]');
const pill = (a: HTMLElement) => [...a.querySelectorAll("button")].find((b) => b.textContent?.startsWith("↳"));
const methods = (api: MockApi) => api.calls.map((c) => c.method).filter((m) => m === "openThread" || m === "sendMessage");

async function ready(api = new MockApi()) {
  const app = mountApp(api);
  await eventually(() => expect(hello()).toBeTruthy());
  return { api, app };
}

describe("draft thread", () => {
  afterEach(() => localStorage.clear());

  it("open and close without a send creates nothing", async () => {
    const { api, app } = await ready();
    const chats = api.chats.length;
    const root = Number(hello()!.dataset.messageId);
    await app.user.click(within(hello()!).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(pane()).toBeTruthy());
    // The root, the empty note, an empty composer: a draft on the root.
    const log = within(pane()!).getByRole("log", { name: "Thread messages" });
    await eventually(() => expect(log.querySelector("article")?.dataset.messageId).toBe(String(root)));
    expect(log.textContent).toContain("No replies yet");
    expect(composerValue(threadBox())).toBe("");
    expect(app.hud.getState()).toMatchObject({ threadId: null, threadDraft: root });
    // Typed and left unsent, then closed.
    await app.user.type(threadBox()!, "never mind");
    await app.user.click(screen.getByRole("button", { name: "Close thread" }));
    await eventually(() => expect(pane()).toBeNull());
    expect(app.hud.getState()).toMatchObject({ threadId: null, threadDraft: null });
    // Nothing stored: no thread call, no thread chat, no marker on the message.
    expect(methods(api)).toEqual([]);
    expect(api.chats).toHaveLength(chats);
    expect(api.chats.some((c) => c.kind === "thread")).toBe(false);
    expect(api.messages.get(1)!.find((m) => m.id === root)!.thread ?? null).toBeNull();
    expect(pill(hello()!)).toBeUndefined();
    // Nor is the unsent text kept as a saved draft anywhere.
    expect(api.calls.filter((c) => c.method === "setDraft").some((c) => c.args[1] === "never mind")).toBe(false);

    // Esc closes a draft the same way.
    const replyBtn = within(hello()!).getByRole("button", { name: "Reply in thread" });
    await app.user.click(replyBtn);
    await eventually(() => expect(pane()).toBeTruthy());
    await app.user.unhover(replyBtn);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await eventually(() => expect(pane()).toBeNull());
    expect(methods(api)).toEqual([]);
  });

  it("the first send creates the thread with the message", async () => {
    const { api, app } = await ready();
    const root = Number(hello()!.dataset.messageId);
    await app.user.click(within(hello()!).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(threadBox()).toBeTruthy());
    await app.user.type(threadBox()!, "first words{Enter}");
    // Created, then posted to: in that order, once each.
    await eventually(() => expect(methods(api)).toEqual(["openThread", "sendMessage"]));
    const thread = api.chats.find((c) => c.kind === "thread")!;
    expect(thread).toMatchObject({ parent_chat_id: 1, root_message_id: root });
    expect(api.calls.find((c) => c.method === "openThread")!.args).toEqual([1, root]);
    expect(api.calls.find((c) => c.method === "sendMessage")!.args[0]).toMatchObject({ chatId: thread.id, text: "first words" });
    expect(api.messages.get(thread.id)!.map((m) => m.text)).toEqual(["first words"]);
    // The pane is that thread now, its message under the root; the composer is empty.
    await eventually(() => expect(app.hud.getState()).toMatchObject({ threadId: thread.id, threadDraft: null }));
    const log = within(pane()!).getByRole("log", { name: "Thread messages" });
    await eventually(() => expect(log.textContent).toContain("first words"));
    expect(screen.getByRole("separator", { name: "1 reply" })).toBeTruthy();
    expect(composerValue(threadBox())).toBe("");
    // The root shows its thread in the chat.
    await eventually(() => expect(pill(hello()!)?.textContent).toContain("1 reply"));
    // A second send goes straight to the thread.
    await app.user.type(threadBox()!, "more{Enter}");
    await eventually(() => expect(methods(api)).toEqual(["openThread", "sendMessage", "sendMessage"]));
    expect(api.chats.filter((c) => c.kind === "thread")).toHaveLength(1);
  });

  it("a failed first send keeps the text and the draft; the retry posts once to the same thread", async () => {
    const { api, app } = await ready();
    await app.user.click(within(hello()!).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(threadBox()).toBeTruthy());
    api.failing.set("sendMessage", { status: 503, error: "server busy" });
    await app.user.type(threadBox()!, "hello thread{Enter}");
    await eventually(() => expect(within(pane()!).getByText(/server busy/)).toBeTruthy());
    expect(composerValue(threadBox())).toBe("hello thread");
    expect(app.hud.getState().threadId).toBeNull();
    // The thread exists but is empty: it shows as none.
    expect(pill(hello()!)).toBeUndefined();
    api.failing.delete("sendMessage");
    fireEvent.keyDown(threadBox()!, { key: "Enter" });
    await eventually(() => expect(app.hud.getState().threadId).not.toBeNull());
    const threads = api.chats.filter((c) => c.kind === "thread");
    expect(threads).toHaveLength(1);
    expect(api.messages.get(threads[0].id)!.map((m) => m.text)).toEqual(["hello thread"]);
  });

  it("an empty thread from before shows as none, and its first send reuses it", async () => {
    const api = new MockApi();
    const root = api.messages.get(1)!.find((m) => m.text.includes("Hello, I am"))!;
    const old = chatOf(90, ["owner", "bot:cos"], { kind: "thread", parent_chat_id: 1, root_message_id: root.id, title: "old" });
    api.chats.push(old);
    api.messages.set(old.id, []);
    root.thread = { chat_id: old.id, reply_count: 0, last_at: null, unread: 0 };
    const { app } = await ready(api);
    await settle();
    expect(pill(hello()!)).toBeUndefined();
    await app.user.click(within(hello()!).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(threadBox()).toBeTruthy());
    expect(app.hud.getState()).toMatchObject({ threadId: null, threadDraft: root.id });
    await app.user.type(threadBox()!, "at last{Enter}");
    await eventually(() => expect(app.hud.getState().threadId).toBe(old.id));
    expect(api.chats.filter((c) => c.kind === "thread")).toHaveLength(1);
    expect(api.messages.get(old.id)!.map((m) => m.text)).toEqual(["at last"]);
  });
});

describe("thread composer focus (owner msg #487)", () => {
  afterEach(() => localStorage.clear());

  it("Reply in thread puts the cursor in the thread's input, for a draft and for an open thread; Esc then returns to the chat's input", async () => {
    const { app } = await ready();
    await app.user.click(within(hello()!).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(document.activeElement).toBe(threadBox()));
    // Typing goes straight in; the first send keeps the focus there.
    await app.user.keyboard("first{Enter}");
    await eventually(() => expect(app.hud.getState().threadId).not.toBeNull());
    await eventually(() => expect(composerValue(threadBox())).toBe(""));
    expect(document.activeElement).toBe(threadBox());
    // Esc while writing in the thread: back to the chat's own input.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await eventually(() => expect(pane()).toBeNull());
    const main = document.querySelector<HTMLElement>('[data-composer="primary"]');
    await eventually(() => expect(document.activeElement).toBe(main));
    // The thread exists now: its pill opens it, input focused.
    await app.user.click(pill(hello()!)!);
    await eventually(() => expect(pane()).toBeTruthy());
    await eventually(() => expect(document.activeElement).toBe(threadBox()));
  });
});

describe("hud store: threadDraft", () => {
  it("is one pane with the thread: opening either replaces the other; close, Esc and another chat drop it", () => {
    const s = createHud({ chatId: 1 });
    s.getState().draftThread(5);
    expect(s.getState()).toMatchObject({ threadId: null, threadDraft: 5 });
    s.getState().openThread(9);
    expect(s.getState()).toMatchObject({ threadId: 9, threadDraft: null });
    s.getState().draftThread(6);
    expect(s.getState()).toMatchObject({ threadId: null, threadDraft: 6 });
    expect(s.getState().escape()).toBe("thread");
    expect(s.getState().threadDraft).toBeNull();
    s.getState().draftThread(7);
    s.getState().setChat(2);
    expect(s.getState().threadDraft).toBeNull();
    s.getState().draftThread(8);
    s.getState().closeThread();
    expect(s.getState().threadDraft).toBeNull();
  });
});
