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
import { MockApi } from "../test/mock-api";
import { composerValue, eventually, mountApp } from "../test/render";
import { createHud } from "./hud-store";

const messages = () => [...screen.getByRole("log", { name: "Messages" }).querySelectorAll<HTMLElement>("article")];
const hello = () => messages().find((a) => a.textContent?.includes("Hello, I am"));
const pane = () => screen.queryByRole("region", { name: "Thread" });
const threadBox = () => document.querySelector<HTMLElement>('[data-composer="thread"]');
const pill = (a: HTMLElement) => [...a.querySelectorAll("button")].find((b) => b.textContent?.startsWith("↳"));

async function ready(api = new MockApi()) {
  const app = mountApp(api);
  await eventually(() => expect(hello()).toBeTruthy());
  return { api, app };
}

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
