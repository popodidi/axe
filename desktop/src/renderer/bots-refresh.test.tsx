// @vitest-environment jsdom
/**
 * A bot made elsewhere after Desktop loaded (task 3729): ⌘K shows the
 * cached bot list at once and rereads it in the background, so the new
 * bot is under "Start a chat" on the next open. Triggers (⌘K opening, the
 * window taking focus, a reconnect) share one debounce, and a list read
 * under `BOTS_FRESH_MS` ago is not read again: no polling loop.
 */
import { POLL_FLOOR_MS } from "@axe-os/ui";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAP } from "@axe-os/client-core";
import { botOf, MockApi } from "../test/mock-api";
import { eventually, mountApp, settle } from "../test/render";
import { BOTS_FRESH_MS, BOTS_REFRESH_DEBOUNCE_MS } from "./hub-client";

const composer = () => document.querySelector<HTMLElement>('[data-pane="primary"] [data-composer="primary"]');
const toggleCmdk = () => fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
const startable = () =>
  screen
    .queryAllByRole("option")
    .filter((o) => o.textContent?.includes("Start a chat"))
    .map((o) => o.querySelector("span")!.textContent);
const reads = (api: MockApi) => api.calls.filter((c) => c.method === "listBots").length;
/** Lets a debounced refresh fire and its read land. */
const debounce = () => act(() => new Promise((r) => setTimeout(r, BOTS_REFRESH_DEBOUNCE_MS + 50)));
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function loaded() {
  const api = new MockApi();
  mountApp(api);
  await eventually(() => expect(composer()).toBeTruthy());
  await debounce();
  return api;
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("bots made after load", () => {
  it("a bot added on the server after load shows in ⌘K on the next open", async () => {
    const api = await loaded();
    const before = reads(api);
    api.bots.push(botOf("late"));
    later(BOTS_FRESH_MS + 1);
    toggleCmdk();
    // The cached list shows at once; the reread lands in the background.
    await eventually(() => expect(screen.getByRole("combobox")).toBeTruthy());
    await debounce();
    expect(reads(api)).toBe(before + 1);
    await eventually(() => expect(startable()).toEqual(["late"]));
    toggleCmdk();
    await settle();
    toggleCmdk();
    await eventually(() => expect(startable()).toEqual(["late"]));
  });

  it("rereads at most once per freshness window, however often ⌘K opens or the window refocuses", async () => {
    const api = await loaded();
    const before = reads(api);
    api.bots.push(botOf("late"));
    for (let i = 0; i < 3; i++) {
      toggleCmdk();
      await settle();
      toggleCmdk();
      fireEvent.focus(window);
      await debounce();
    }
    expect(reads(api)).toBe(before);
    later(BOTS_FRESH_MS + 1);
    // ⌘K opening as the window takes focus: one read.
    fireEvent.focus(window);
    toggleCmdk();
    await debounce();
    expect(reads(api)).toBe(before + 1);
    await eventually(() => expect(startable()).toEqual(["late"]));
  });

  it("window focus alone picks up a new bot once the list is stale", async () => {
    const api = await loaded();
    api.bots.push(botOf("late"));
    later(BOTS_FRESH_MS + 1);
    fireEvent.focus(window);
    await debounce();
    toggleCmdk();
    await eventually(() => expect(startable()).toEqual(["late"]));
  });

  it("picks up externally renamed and archived bots on refresh", async () => {
    const api = await loaded();
    api.bots.push(botOf("alpha"), botOf("beta"));
    later(BOTS_FRESH_MS + 1);
    toggleCmdk();
    await debounce();
    await eventually(() => expect(startable()).toEqual(["alpha", "beta"]));
    toggleCmdk();
    await settle();

    // Externally rename alpha -> alpha-renamed and archive beta
    api.bots = [
      ...api.bots.filter((b) => b.name !== "alpha" && b.name !== "beta"),
      botOf("alpha-renamed"),
      botOf("beta", { archived: true }),
    ];
    later(BOTS_FRESH_MS + 1);
    toggleCmdk();
    await debounce();
    await eventually(() => expect(startable()).toEqual(["alpha-renamed"]));
  });

  it("picks up bots live via topics_changed without waiting for BOTS_FRESH_MS", async () => {
    const api = await loaded();
    api.setConn({ capabilities: ["chat_ws_user", "chat_ws_topics", "chat_threads"] });
    api.bots.push(botOf("live-bot"));
    // No time jump past BOTS_FRESH_MS: topic frame triggers immediate debounced refresh.
    api.emit({ type: "topics_changed", seq: 1, topics: ["bots"] });
    await debounce();
    toggleCmdk();
    await eventually(() => expect(startable()).toEqual(["live-bot"]));
  });
});

describe("a server whose change feed is down", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] }));

  it("is read again every 15 s, only what is stale, and not once the feed is up", async () => {
    const api = await loaded();
    const before = reads(api);
    api.bots.push(botOf("late"));
    await act(async () => void vi.advanceTimersByTime(BOTS_FRESH_MS + POLL_FLOOR_MS));
    await debounce();
    expect(reads(api)).toBe(before + 1);
    await act(async () => api.setConn({ capabilities: [...api.state.capabilities, CAP.topics] }));
    await act(async () => void vi.advanceTimersByTime(10 * BOTS_FRESH_MS));
    await debounce();
    expect(reads(api)).toBe(before + 1);
  });
});
