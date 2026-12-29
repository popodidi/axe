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

const group = (text: string) => {
  const m = [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')].find((a) => a.textContent?.includes(text));
  return m && within(m).queryByRole("group", { name: "Bot actions" });
};
const article = (text: string) => [...document.querySelectorAll<HTMLElement>('[data-pane="primary"] article')].find((a) => a.textContent?.includes(text));

describe("bot buttons", () => {
  it("a press spins, then decides: a check on the chosen one, every button disabled", async () => {
    const api = new MockApi();
    api.holding.add("pressButton");
    const app = mountApp(api);
    await eventually(() => expect(group("Hello, I am")).toBeTruthy());
    const g = within(group("Hello, I am")!);
    const approve = g.getByRole("button", { name: "Approve" });
    const later = g.getByRole("button", { name: "Later" });
    expect(approve.dataset.primary).toBe("true");
    expect(later.dataset.primary).toBeUndefined();
    await app.user.click(approve);
    await eventually(() => expect(approve.getAttribute("aria-busy")).toBe("true"));
    expect(approve.getAttribute("aria-pressed")).toBe("true");
    expect(approve.dataset.primary).toBeUndefined();
    expect(later).toHaveProperty("disabled", true);
    expect(approve.querySelector("svg")).toBeNull();
    // A second click while in flight sends nothing.
    await app.user.click(later);
    expect(api.calls.filter((c) => c.method === "pressButton")).toHaveLength(1);
    api.release();
    await eventually(() => expect(approve.dataset.status).toBe("done"));
    expect(approve.getAttribute("aria-busy")).toBeNull();
    expect(approve.querySelector("svg")).toBeTruthy();
    expect(group("Hello, I am")!.dataset.decided).toBe("true");
    expect(approve).toHaveProperty("disabled", true);
    expect(later.getAttribute("aria-pressed")).toBe("false");
    await eventually(() => expect(article("Pressed")?.textContent).toContain("Pressed Approve"));
  });

  it("a press the server recorded shows decided on load", async () => {
    const api = new MockApi();
    const asked = api.messages.get(1)!.find((m) => m.text.startsWith("Hello"))!;
    api.say(1, "owner", "later:42", { kind: "button", flags: { press: { message: asked.id, data: "later:42", label: "Later" } } });
    mountApp(api);
    await eventually(() => expect(group("Hello, I am")?.dataset.decided).toBe("true"));
    const g = within(group("Hello, I am")!);
    expect(g.getByRole("button", { name: "Later" }).getAttribute("aria-pressed")).toBe("true");
    expect(g.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true);
    expect(g.getByRole("button", { name: "Approve" }).dataset.primary).toBeUndefined();
    expect(article("Pressed")?.textContent).toContain("Pressed Later");
  });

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

  it("a press whose answer was lost keeps its key, whichever button is tried next", async () => {
    const api = new MockApi();
    api.failing.set("pressButton", { status: 0, error: "the server is unreachable" });
    const app = mountApp(api);
    await eventually(() => expect(group("Hello, I am")).toBeTruthy());
    const g = within(group("Hello, I am")!);
    await app.user.click(g.getByRole("button", { name: "Approve" }));
    await eventually(() => expect(g.getByRole("alert")).toBeTruthy());
    await app.user.click(g.getByRole("button", { name: "Later" }));
    await eventually(() => expect(api.calls.filter((c) => c.method === "pressButton")).toHaveLength(2));
    const [first, second] = api.calls.filter((c) => c.method === "pressButton").map((c) => c.args[3]);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });

  it("a failed press unlocks the buttons and says why", async () => {
    const api = new MockApi();
    api.failing.set("pressButton", { status: 500, error: "server down" });
    const app = mountApp(api);
    await eventually(() => expect(group("Hello, I am")).toBeTruthy());
    const g = within(group("Hello, I am")!);
    await app.user.click(g.getByRole("button", { name: "Approve" }));
    await eventually(() => expect(g.getByRole("alert").textContent).toContain("server down"));
    expect(g.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
    expect(g.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("false");
    expect(group("Hello, I am")!.dataset.decided).toBeUndefined();
  });
});
