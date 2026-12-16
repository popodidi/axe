// @vitest-environment jsdom
/**
 * Task 3716 on the real App and MockApi: a thread's root Show in chat
 * (older history loads until the root is there, the main chat scrolls to it
 * and marks it), the thread composer is the main one (attach, voice; its
 * files go into the thread), back-to-back messages from one sender, single
 * newlines as line breaks.
 * Layout (bubble width, the action bar's hover, the pane's slide, ⌘K
 * heights, pill ellipsis) is checked in real Chromium: tests/lab-polish.spec.ts.
 */
import { act, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";
import { keys } from "./chat-data";
import type { Attachment, ChatMessage } from "../shared/api-types";

const articles = (name: string) => [...screen.getByRole("log", { name }).querySelectorAll("article")];

describe("thread root: Show in chat", () => {
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("loads older history for a root past the latest page, then scrolls the main chat to it and marks it", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const hello = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    const rootId = Number(hello.dataset.messageId);
    await app.user.click(within(hello).getByRole("button", { name: "Reply in thread" }));
    await eventually(() => expect(screen.getByRole("log", { name: "Thread messages" })).toBeTruthy());
    // 250 newer messages: the root is far past the latest page now.
    act(() => {
      for (let i = 0; i < 250; i++) api.say(1, i % 2 ? "bot:cos" : "owner", `later ${i}`);
    });
    // Drop what this session loaded, as a fresh start would: the latest page only.
    act(() => app.qc.setQueryData<ChatMessage[]>(keys.messages(1), (l) => l?.filter((m) => m.id > rootId + 150)));
    expect(app.qc.getQueryData<ChatMessage[]>(keys.messages(1))!.some((m) => m.id === rootId)).toBe(false);
    const before = api.calls.filter((c) => c.method === "listMessages").length;
    // The open thread asks for its root: older pages load until it is there.
    await eventually(() => expect(articles("Thread messages")[0]?.dataset.messageId).toBe(String(rootId)));
    const older = api.calls.filter((c) => c.method === "listMessages").slice(before);
    expect(older.length).toBeGreaterThan(0);
    expect(older.every((c) => typeof (c.args[1] as { before?: number }).before === "number")).toBe(true);

    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    const root = articles("Thread messages")[0];
    await app.user.click(within(root).getByRole("button", { name: "Show in chat" }));
    const target = () => articles("Messages").find((a) => a.dataset.messageId === String(rootId));
    await eventually(() => expect(target()?.dataset.flash).toBe("true"));
    expect(scrolled).toContain(target());
    // The wide layout keeps the thread open beside it.
    expect(screen.getByRole("region", { name: "Thread" })).toBeTruthy();
  });
});

describe("the thread composer is the main composer", () => {
  afterEach(() => localStorage.clear());

  it("has the same attach and voice buttons, and its files go into the thread", async () => {
    const api = new MockApi();
    const app = mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    const hello = [...document.querySelectorAll("article")].find((a) => a.textContent?.includes("Hello, I am"))!;
    await app.user.click(within(hello).getByRole("button", { name: "Reply in thread" }));
    const pane = await screen.findByRole("region", { name: "Thread" });
    const primary = document.querySelector<HTMLElement>('[data-pane="primary"]')!;
    const names = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLElement>("[data-variant] button")].map((b) => b.getAttribute("aria-label")).filter((n) => n && !n.startsWith("Remove"));
    expect(names(pane)).toEqual(names(primary));
    expect(names(pane)).toEqual(expect.arrayContaining(["Attach files", "Start voice input", "Voice input options"]));

    const input = pane.querySelector<HTMLInputElement>('input[type="file"]')!;
    await app.user.upload(input, new File(["x"], "notes.txt", { type: "text/plain" }));
    await eventually(() => expect(within(pane).getByRole("button", { name: "Remove notes.txt" })).toBeTruthy());
    await app.user.type(within(pane).getByRole("textbox", { name: "Reply in thread" }), "see file{Enter}");
    const thread = api.chats.find((c) => c.kind === "thread")!;
    await eventually(() => expect((api.messages.get(thread.id)!.at(-1)?.attachments as Attachment[] | undefined)?.map((a) => a.name)).toEqual(["notes.txt"]));
    expect(api.messages.get(1)!.some((m) => m.text === "see file")).toBe(false);
  });
});

describe("messages", () => {
  it("one sender's back-to-back messages follow each other; a sender change does not", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    act(() => {
      api.say(1, "bot:cos", "one");
      api.say(1, "bot:cos", "two");
      api.say(1, "owner", "three");
      api.say(1, "owner", "four");
    });
    await eventually(() => expect(articles("Messages").some((a) => a.textContent?.includes("four"))).toBe(true));
    const follows = (t: string) => articles("Messages").find((a) => a.textContent?.includes(t))!.dataset.follows;
    expect([follows("two"), follows("three"), follows("four")]).toEqual(["true", undefined, "true"]);
  });

  it("a single newline is a line break, in a paragraph and before bullets typed one per line", async () => {
    const api = new MockApi();
    mountApp(api);
    await eventually(() => expect(document.querySelector("article")).toBeTruthy());
    act(() => void api.say(1, "bot:cos", "two costs:\n• Aborted runs\n• 3 of the 6\n\n`a\nb` stays code"));
    const find = () => articles("Messages").find((a) => a.textContent?.includes("two costs"));
    await eventually(() => expect(find()).toBeTruthy());
    const msg = find()!;
    const p = msg.querySelector("p")!;
    expect(p.querySelectorAll("br")).toHaveLength(2);
    expect(p.textContent).toContain("• Aborted runs");
    expect(msg.querySelector("code")!.textContent).toBe("a b");
  });
});
