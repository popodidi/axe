// @vitest-environment jsdom
/**
 * Bot buttons of task 3755 on the real App and MockApi: the first one is the
 * solid action; a press spins (busy) and disables the rest, then decides (a
 * check, the chosen one pressed, every button disabled); a press the server
 * already recorded (a `button` message naming it) shows decided on load; a
 * failed press unlocks the buttons again; the press shows its label.
 */
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const article = (text: string) => [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')].find((a) => a.textContent?.includes(text));

describe("bot buttons", () => {
  it("a press in the chat shows on the message at the top of its thread", async () => {
    const api = new MockApi();
    const asked = api.messages.get(1)!.find((m) => m.text.startsWith("Hello"))!;
    api.say(1, "owner", "later:42", { kind: "button", flags: { press: { message: asked.id, data: "later:42", label: "Later" } } });
    const app = mountApp(api);
    await eventually(() => expect(article("Hello, I am")).toBeTruthy());
    await app.user.click(within(article("Hello, I am")!).getByRole("button", { name: "Reply in thread" }));
    const thread = within(await screen.findByRole("log", { name: "Thread messages" }));
    await eventually(() => expect(thread.getByRole("button", { name: "Later" }).getAttribute("aria-pressed")).toBe("true"));
    expect(thread.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true);
  });
});
