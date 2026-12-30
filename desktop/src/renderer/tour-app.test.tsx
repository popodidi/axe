// @vitest-environment jsdom
/**
 * The tour in the real App on a mock server: from Show me around or
 * `/onboard` to the closing menu, with and without work to do, with every
 * step declined, stopped and continued, and with a bot that is slow, fails or
 * has no AI account. What it may do to the window is Main's (rc-tour.test.ts);
 * here: when the app asks Main for it and when it ends it.
 */
import { act, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FRESH_UI_STATE } from "../shared/fresh-ui-state";
import type { Chat } from "../shared/api-types";
import { botOf, chatOf, MockApi, runtimeOf } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { answerOf, docFor, QUIET_MS, SLOW_MS, workName } from "./tour";

const called = (api: MockApi, method: string) => api.calls.filter((c) => c.method === method).map((c) => c.args);
const card = () => screen.getByTestId("tour");
const text = () => card().textContent ?? "";
const button = (name: string | RegExp) => within(card()).getByRole<HTMLButtonElement>("button", { name });

async function app({ local = true, start = true, ui = FRESH_UI_STATE as unknown } = {}) {
  const api = new MockApi();
  api.bots = [botOf("scout")];
  api.runtimes = [runtimeOf("claude-code", "claude-1", true)];
  api.chats = [chatOf(1, ["owner", "bot:scout"])];
  api.messages.set(1, []);
  if (!local) api.setProfiles({ profiles: [{ ...api.profiles.profiles[0]!, server: { mode: "remote", url: "https://axe.example.com", hasKey: true } }] });
  api.uiStates.set(api.profiles.activation.activeId!, structuredClone(ui) as Record<string, unknown>);
  const shown = mountApp(api);
  await screen.findByTestId("hud-card");
  const press = async (name: string | RegExp) => {
    await shown.user.click(button(name));
    await settle();
  };
  if (start) {
    await shown.user.click(await screen.findByRole("button", { name: /^Show me around/ }));
    await screen.findByTestId("tour");
  }
  const thread = () => api.chats.find((c) => c.kind === "thread") as Chat;
  /** The bot's run in the tour's thread: working, then what it says. */
  const status = (s: string) =>
    act(async () => {
      thread().status = s;
      api.hubTouch("chats", { force: true });
    });
  const says = async (words: string) => {
    await act(async () => void api.say(thread().id, "bot:scout", words));
    await status("idle");
    await settle();
  };
  const sent = () => [...called(api, "startThread"), ...called(api, "sendMessage")].map((a) => (a[0] as { text: string }).text);
  /** Up to the first answer, about a research topic. */
  const ask = async () => {
    await press(/^Research/);
    await shown.user.type(within(card()).getByLabelText("What do you want to know?"), "Tide tables");
    await press("Start");
    await eventually(() => expect(card().dataset.step).toBe("result"));
  };
  return { api, ...shown, press, thread, status, says, sent, ask };
}
const controls = (api: MockApi) => called(api, "rcTour").map((a) => a[0]);
const permission = (api: MockApi) => controls(api).at(-1);

// jsdom has none; a task's pane has tabs that watch their size.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

describe("the tour", () => {
  it("runs from the first question to the menu around the owner's own work", async () => {
    const t = await app();
    expect(permission(t.api)).toBe("scout");
    expect(text()).toContain("Step 1 of 4");
    expect(text()).toContain("I can control this window until the tour ends. No screenshots.");
    expect(t.sent()).toEqual([]);

    // 1: a folder on this Mac, picked.
    t.api.folder = null;
    await t.press(/^A code project/);
    expect(t.sent()).toEqual([]);
    t.api.folder = "/Users/me/Projects/My Site";
    await t.press(/^A code project/);
    await eventually(() => expect(card().dataset.step).toBe("result"));
    expect(called(t.api, "startThread")[0]![0]).toMatchObject({ chatId: 1, title: "Getting started" });
    expect(t.sent()[0]).toContain("/Users/me/Projects/My Site");
    expect(t.sent()[0]).toContain("without changing anything");
    expect(t.sent()[0]).toContain("getting-started/my-site.md");
    expect(t.hud.getState().threadId).toBe(t.thread().id);

    // 2: the page, beside the chat, on the owner's press.
    await t.status("working");
    await eventually(() => expect(text()).toContain("Reading My Site"));
    await act(async () => {
      t.api.docs.set("getting-started/my-site.md", { path: "getting-started/my-site.md", content: "# My Site", version: "v1", updated_at: "2026-12-26T00:00:00Z" } as never);
      t.api.hubTouch("docs", { force: true });
    });
    await eventually(() => expect(text()).toContain("Your page is ready"));
    await t.press("Show it");
    await eventually(() => expect(text()).toContain("This space is the canvas"));
    expect(t.hud.getState()).toMatchObject({ form: "side", threadId: t.thread().id, pointer: { caption: null, own: true } });
    await t.says("Here is what I found.");
    await t.press("Next");

    // 3: a task, shown by its number.
    await t.press("Start it");
    expect(t.sent()[1]).toContain("start a task");
    expect(t.sent()[1]).toContain("must not change my files");
    await act(async () => {
      t.api.tasks.set(12, { id: 12, title: "Check the links", state: "running", owner: "bot:scout", labels: [], repos: [], created_at: "2099-01-01T00:00:00Z", updated_at: "2099-01-01T00:00:00Z" } as never);
      t.api.hubTouch("tasks", { force: true });
    });
    await eventually(() => expect(text()).toContain("I started task #12"));
    expect(t.hud.getState().pointer).toBeNull();
    await t.press("Show it");
    // On the canvas now: nothing left to show.
    await eventually(() => expect(within(card()).queryByRole("button", { name: "Show it" })).toBeNull());
    await t.press("Next");

    // 4: a routine, only on a yes.
    expect(text()).toContain("This Mac must be awake then.");
    expect(t.sent()).toHaveLength(2);
    await t.press("Every morning");
    expect(t.sent()[2]).toContain("every morning at 9:00");
    await act(async () => {
      t.api.routines = [{ id: 3, name: "daily", cron: "0 9 * * *", timezone: "UTC", title: "Daily look", owner: "bot:scout", labels: [], enabled: true, archived: false, next_at: 1_798_000_000, latest_task: null, created_at: "2099-01-01T00:00:00Z", updated_at: "2099-01-01T00:00:00Z" }];
      t.api.hubTouch("routines", { force: true });
    });
    await eventually(() => expect(text()).toContain("Your routine is on"));
    expect(permission(t.api)).toBe("scout");
    await t.press("Next");

    // The four steps are over, and so is the permission.
    expect(permission(t.api)).toBeNull();
    const name = within(card()).getByLabelText("Name");
    await t.user.clear(name);
    await t.user.type(name, "ada");
    await t.press("Rename");
    await eventually(() => expect(card().dataset.step).toBe("menu"));
    expect(t.api.bots[0]!.name).toBe("ada");
    for (const b of ["Add another bot", "Telegram", "Axe Cloud", "Settings"]) expect(button(b)).toBeTruthy();
    await t.press(/shortcuts$/);
    expect(text()).toContain("Show / hide chat");
    await t.press("Done");
    expect(screen.queryByTestId("tour")).toBeNull();
    expect(t.hud.getState()).toMatchObject({ tour: null, threadId: t.thread().id });
  });

  it("says that a task started only when it did", async () => {
    const t = await app();
    await t.ask();
    await t.says("Short answer.");
    await t.press("Not now");
    await t.press("Start it");
    const task = (state: string, runs: number) =>
      act(async () => {
        t.api.tasks.set(12, { id: 12, title: "Check the links", state, runs, owner: "bot:scout", labels: [], repos: [], created_at: "2099-01-01T00:00:00Z", updated_at: "2099-01-01T00:00:00Z" } as never);
        t.api.hubTouch("tasks", { force: true });
      });
    await task("pending", 0);
    await eventually(() => expect(text()).toContain("Task #12 is waiting to start"));
    // No runtime could take it.
    await task("escalated", 1);
    await eventually(() => expect(text()).toContain("Task #12 needs you"));
    expect(text()).toContain("It is not running.");
    expect(text()).not.toContain("I started");
    expect(button("Show it")).toBeTruthy();
    await task("in_progress", 1);
    await eventually(() => expect(text()).toContain("I started task #12"));
    // Between two runs it has still started.
    await task("pending", 1);
    await settle();
    expect(text()).toContain("I started task #12");
  });

  it("moves on through every decline without a word to the bot", async () => {
    const t = await app({ local: false });
    await t.press("Skip");
    expect(text()).toContain("Results open beside our chat");
    await t.press("Not now");
    expect(text()).toContain("Bigger work runs as a task");
    await t.press("Next");
    expect(text()).toContain("Repeated work is a routine");
    await t.press("Next");
    await t.press("Keep scout");
    expect(text()).toContain("That is the tour");
    expect(within(card()).queryByRole("button", { name: "Axe Cloud" })).toBeNull();
    await t.press("Done");
    expect(t.sent()).toEqual([]);
    expect(t.hud.getState()).toMatchObject({ tour: null, threadDraft: null, threadId: null });
    expect(await screen.findByTestId("first-chat")).toBeTruthy();
  });

  it("shows the canvas without any work too", async () => {
    const t = await app();
    await t.press("Skip");
    await t.press("Show me");
    await eventually(() => expect(text()).toContain("This space is the canvas"));
    expect(t.hud.getState().form).toBe("side");
  });

  it("goes on after a no in the middle, with the work kept", async () => {
    const t = await app();
    await t.ask();
    await t.says("Done, in short: tides follow the moon.");
    await eventually(() => expect(text()).toContain("I answered without a page"));
    await t.press("Not now");
    expect(text()).toContain("Shall I go further in the background?");
    await t.press("Not now");
    expect(text()).toContain("Should I look at this every morning?");
    await t.press("No, thanks");
    expect(card().dataset.step).toBe("name");
    expect(t.sent()).toHaveLength(1);
  });

  it("says plainly when no task and no routine came of it", async () => {
    const t = await app();
    await t.ask();
    await t.says("Short answer.");
    await t.press("Not now");
    await t.press("Start it");
    await t.says("I could not start one.");
    await eventually(() => expect(text()).toContain("No task was started"));
    await t.press("Next");
    await t.press("Every morning");
    await t.says("I could not set one up.");
    await eventually(() => expect(text()).toContain("No routine is on"));
  });
});

describe("the tour's permission", () => {
  it("ends on Stop, comes back on Continue, at the same step", async () => {
    const t = await app();
    await t.ask();
    await t.press("Stop tour");
    expect(permission(t.api)).toBeNull();
    expect(text()).toContain("The tour is paused");
    expect(text()).toContain("You are at step 2 of 4. Continue lets scout control this window until it ends.");
    await t.press("Continue");
    expect(permission(t.api)).toBe("scout");
    expect(card().dataset.step).toBe("result");
  });

  it("ends when the tour is out of sight, and /onboard goes on with it", async () => {
    const t = await app();
    await t.ask();
    await act(async () => t.hud.getState().closeThread());
    await settle();
    expect(permission(t.api)).toBeNull();
    const main = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer]')!;
    await t.user.click(main);
    await t.user.type(main, "/onboard ");
    await t.user.keyboard("{Enter}");
    await eventually(() => expect(card().dataset.step).toBe("result"));
    expect(permission(t.api)).toBe("scout");
    expect(called(t.api, "sendMessage")).toEqual([]);
  });

  it("is not there after a restart until the owner continues", async () => {
    const t = await app({
      start: false,
      ui: { ...FRESH_UI_STATE, companion: { ...FRESH_UI_STATE.companion, chatId: 1 }, tour: { chat: 1, thread: null, step: "task", on: true, work: null, asked: null, pane: null } },
    });
    await settle();
    expect(controls(t.api)).not.toContain("scout");
    await t.user.click(await screen.findByRole("button", { name: /^Show me around/ }));
    expect((await screen.findByTestId("tour")).dataset.step).toBe("task");
    expect(permission(t.api)).toBe("scout");
  });

  it("is not promised while Remote control is off", async () => {
    const t = await app({ start: false });
    t.api.setProfiles({ app: { ...t.api.profiles.app, rc: { ...t.api.profiles.app.rc, enabled: false } } });
    await settle();
    const starter = await screen.findByRole("button", { name: /^Show me around/ });
    expect(starter.textContent).not.toContain("control");
  });

  it("starts anew after End tour, in a thread of its own", async () => {
    const t = await app();
    await t.ask();
    const first = t.thread().id;
    await t.press("Stop tour");
    await t.press("End tour");
    expect(t.hud.getState()).toMatchObject({ tour: null, threadId: first });
    await act(async () => t.hud.getState().closeThread());
    const main = document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer]')!;
    await t.user.click(main);
    await t.user.type(main, "/onboard ");
    await t.user.keyboard("{Enter}");
    await eventually(() => expect(card().dataset.step).toBe("work"));
    expect(t.hud.getState().tour!.thread).toBeNull();
  });
});

describe("a bot that does not answer", () => {
  it("has no AI account: says so, offers to connect one, and goes on without", async () => {
    const t = await app();
    t.api.runtimes = [runtimeOf("claude-code", "claude-1", false)];
    await t.ask();
    await t.status("queued");
    await act(async () => void t.api.hubTouch("runtimes", { force: true }));
    await eventually(() => expect(text()).toContain("No AI account is connected"));
    await t.press("Connect an account");
    expect(screen.getByTestId("runtimes")).toBeTruthy();
    await t.user.click(within(screen.getByTestId("runtimes")).getByRole("button", { name: "Close" }));
    await t.press("Go on without it");
    // The next step does not build on work the bot never saw.
    expect(text()).toContain("Bigger work runs as a task");
  });

  it("fails: offers another try", async () => {
    const t = await app();
    await t.ask();
    await act(async () => {
      t.api.bots[0]!.state = "paused";
      t.api.hubTouch("bots", { force: true });
    });
    await eventually(() => expect(text()).toContain("I stopped without an answer"));
    expect(button("Check the account")).toBeTruthy();
    t.api.bots[0]!.state = "active";
    await t.press("Try again");
    expect(t.sent()).toEqual([expect.stringContaining("Tide tables"), "Please try that again."]);
  });

  it("is offline: says so and goes on when it is back", async () => {
    const t = await app();
    await t.ask();
    await t.status("working");
    await act(async () => t.api.setConn({ status: "reconnecting" }));
    await eventually(() => expect(text()).toContain("The connection is gone"));
    await act(async () => t.api.setConn({ status: "connected" }));
    await eventually(() => expect(text()).toContain("Working on your page"));
  });

  it("does not get the message: the words stay to send again, once", async () => {
    const t = await app();
    await t.press(/^Research/);
    await t.user.type(within(card()).getByLabelText("What do you want to know?"), "Tide tables");
    t.api.failing.set("startThread", { status: 503, error: "Not connected" });
    await t.press("Start");
    expect((await within(card()).findByRole("alert")).textContent).toBe("Not connected");
    t.api.failing.clear();
    await t.press("Start");
    await eventually(() => expect(card().dataset.step).toBe("result"));
    const keys = called(t.api, "startThread").map((a) => (a[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });
});

describe("tour.ts", () => {
  it("tells how an asked step stands", () => {
    const s = { connected: true, status: "working", replied: false, paused: false, signedIn: true, slow: false, quiet: false };
    expect(answerOf(s)).toBe("waiting");
    expect(answerOf({ ...s, slow: true })).toBe("slow");
    // A first word while it still works is not the answer.
    expect(answerOf({ ...s, replied: true })).toBe("waiting");
    expect(answerOf({ ...s, replied: true, status: "idle", connected: false })).toBe("done");
    expect(answerOf({ ...s, connected: false })).toBe("offline");
    expect(answerOf({ ...s, status: "queued", signedIn: false })).toBe("signed_out");
    expect(answerOf({ ...s, status: "queued", signedIn: null, slow: true })).toBe("slow");
    expect(answerOf({ ...s, status: "idle" })).toBe("waiting");
    expect(answerOf({ ...s, status: "idle", quiet: true })).toBe("stopped");
    expect(answerOf({ ...s, status: "queued", paused: true })).toBe("stopped");
    expect(SLOW_MS).toBeGreaterThan(QUIET_MS);
  });

  it("names a doc that is not taken", () => {
    expect(docFor("/Users/me/My App/", [])).toBe("getting-started/my-app.md");
    expect(docFor("/Users/me/My App/", ["getting-started/my-app.md", "getting-started/my-app-2.md"])).toBe("getting-started/my-app-3.md");
    expect(docFor("潮汐", [])).toBe("getting-started/overview.md");
    expect(workName({ kind: "code", about: "/a/b/site", doc: "" })).toBe("site");
    expect(workName({ kind: "other", about: "x".repeat(80), doc: "" })).toHaveLength(48);
  });
});
