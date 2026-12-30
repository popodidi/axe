// @vitest-environment jsdom
/**
 * Find (⌘F) in a chat on the real App and MockApi: the whole history counts,
 * a match far back is loaded and shown, a thread and its main chat are apart,
 * an older server, and a list that changes under it.
 * Scrolling and the marks as painted: tests/lab-findchat.spec.ts.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAP } from "@axe-os/client-core";
import { FALLBACK_COLLAPSE_CAP } from "../components/message-view";
import { MockApi } from "../../test/mock-api";
import { mountApp } from "../../test/render";

// A long chat takes a busy machine a while.
vi.setConfig({ testTimeout: 30_000 });
const eventually = (check: () => void) => waitFor(check, { timeout: 10_000, interval: 5 });

const pane = (name: "primary" | "thread") => document.querySelector<HTMLElement>(`[data-pane="${name}"]`)!;
const main = () => pane("primary");
const count = (at = main()) => at.querySelector("[data-find-count]")?.textContent;
const article = (id: number, at = main()) => at.querySelector<HTMLElement>(`article[data-message-id="${id}"]`);
const field = (at = main()) => within(within(at).getByRole("search")).getByRole<HTMLInputElement>("textbox");
/** The message with the current match, and the words of it before the mark. */
const current = () => {
  const [r] = [...(CSS.highlights.get("find-current") ?? [])];
  if (!r) return null;
  expect(r.startContainer.isConnected).toBe(true);
  return { id: Number(r.startContainer.parentElement!.closest<HTMLElement>("article")!.dataset.messageId), at: r.startOffset };
};
const asked = (api: MockApi) => api.calls.filter((c) => c.method === "findMessages");
const key = (k: string, extra: object = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key: k, ...extra });
const ctrlF = () => key("f", { ctrlKey: true });
const type = (words: string, at = main()) => fireEvent.change(field(at), { target: { value: words } });
const enter = (at = main(), shiftKey = false) => fireEvent.keyDown(field(at), { key: "Enter", shiftKey });

/** A chat with `n` messages; `at` gives some of them their text. The app has loaded the newest 100. */
async function open(n: number, at: Record<number, string>, setup: (api: MockApi) => void = () => {}) {
  const api = new MockApi();
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(api.say(1, i % 2 ? "bot:cos" : "owner", at[i] ?? `plain ${i}`).id);
  setup(api);
  const app = mountApp(api);
  await eventually(() => expect(article(ids[n - 1])).toBeTruthy());
  await eventually(() => expect(main().querySelectorAll("article").length).toBeGreaterThanOrEqual(Math.min(n, 100)));
  return { api, ids, ...app };
}

beforeEach(() => {
  vi.stubGlobal("Highlight", class extends Set<StaticRange> { priority = 0; });
  vi.stubGlobal("CSS", { ...globalThis.CSS, highlights: new Map(), escape: (s: string) => s });
});
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("find in a chat", () => {
  it("starts at the newest match, goes to older ones and round again, and counts from the newest", async () => {
    const { ids } = await open(6, { 0: "a heron", 2: "Heron and heron", 4: "the HERON" });
    ctrlF();
    expect(document.activeElement).toBe(field());
    expect(field().placeholder).toBe("Find in cos");
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 4"));
    expect(current()).toEqual({ id: ids[4], at: 4 });
    const seen = [];
    for (let i = 0; i < 4; i++) {
      enter();
      seen.push([count(), current()]);
    }
    expect(seen).toEqual([
      ["2 of 4", { id: ids[2], at: 10 }],
      ["3 of 4", { id: ids[2], at: 0 }],
      ["4 of 4", { id: ids[0], at: 2 }],
      ["1 of 4", { id: ids[4], at: 4 }],
    ]);
    enter(main(), true);
    expect(count()).toBe("4 of 4");
    // The arrows point where they go: up is older.
    fireEvent.click(within(main()).getByRole("button", { name: "Newer match" }));
    expect(count()).toBe("3 of 4");
    fireEvent.click(within(main()).getByRole("button", { name: "Older match" }));
    expect(count()).toBe("4 of 4");
    type("herons");
    await eventually(() => expect(count()).toBe("No matches"));
    key("Escape");
    expect(within(main()).queryByRole("search")).toBeNull();
    expect(CSS.highlights.get("find-match")!.size).toBe(0);
    ctrlF();
    expect(field().value).toBe("herons");
  });

  it("counts the whole history and loads the messages up to a match far outside the page", async () => {
    const { api, ids } = await open(500, { 450: "new heron", 220: "old heron, heron", 3: "first heron" }, (api) => void (api.findScan = 130));
    expect(article(ids[220])).toBeNull();
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 4"));
    // Page by page, and only what is not loaded.
    expect(asked(api).length).toBeGreaterThan(2);
    expect((asked(api)[0].args[1] as { before: number }).before).toBe(ids[400]);
    expect(current()!.id).toBe(ids[450]);
    enter();
    expect(count()).toBe("2 of 4");
    await eventually(() => expect(current()).toEqual({ id: ids[220], at: 11 }));
    expect(count()).toBe("2 of 4");
    enter();
    expect([count(), current()]).toEqual(["3 of 4", { id: ids[220], at: 4 }]);
    // Back at the newest, one more does not load the whole history for the oldest.
    enter(main(), true);
    enter(main(), true);
    enter(main(), true);
    expect([count(), current()!.id, article(ids[3])]).toEqual(["1 of 4", ids[450], null]);
    enter();
    enter();
    enter();
    await eventually(() => expect(current()?.id).toBe(ids[3]));
    expect(count()).toBe("4 of 4");
  }, 20_000);

  it("goes back for the newest match when none is loaded", async () => {
    const { ids } = await open(400, { 90: "a heron" });
    ctrlF();
    type("heron");
    await eventually(() => expect(current()?.id).toBe(ids[90]));
    expect(count()).toBe("1 of 1");
  });

  it("keeps the presses made inside a message while it loads", async () => {
    let go = () => {};
    const { api, ids } = await open(400, { 390: "a heron", 90: "heron heron heron heron" });
    const real = api.listMessages.bind(api);
    const gate = new Promise<void>((r) => (go = r));
    api.listMessages = async (...args) => (await gate, real(...args));
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 5"));
    enter();
    enter();
    enter();
    expect([count(), article(ids[90])]).toEqual(["4 of 5", null]);
    go();
    await eventually(() => expect(current()).toEqual({ id: ids[90], at: 6 }));
    expect(count()).toBe("4 of 5");
  });

  it("forgets an Enter that waits for the server once you go the other way", async () => {
    const pages: (() => void)[] = [];
    const { api, ids } = await open(400, { 390: "new heron", 380: "heron", 90: "old heron" }, (api) => void (api.findScan = 250));
    const real = api.findMessages.bind(api);
    api.findMessages = async (...args) => {
      await new Promise<void>((r) => pages.push(r));
      return real(...args);
    };
    ctrlF();
    type("heron");
    await eventually(() => expect(pages).toHaveLength(1));
    enter();
    expect(current()!.id).toBe(ids[380]);
    enter();
    enter(main(), true);
    expect(current()!.id).toBe(ids[390]);
    pages[0]();
    await eventually(() => expect(pages).toHaveLength(2));
    pages[1]();
    await eventually(() => expect(count()).toBe("1 of 3"));
    expect(current()!.id).toBe(ids[390]);
  });

  it("believes the page where the server saw something else", async () => {
    const { api, ids } = await open(400, { 200: "a **her**on", 50: "a heron" });
    // The mock's server reads Markdown as it is typed, so it misses the first; this one claims another.
    const real = api.findMessages.bind(api);
    api.findMessages = async (chat, q) => {
      const r = await real(chat, q);
      if (r.ok) r.value.matches.unshift({ id: ids[250], count: 3 });
      return r;
    };
    ctrlF();
    type("heron");
    await eventually(() => expect(current()?.id).toBe(ids[50]));
    expect(count()).toBe("2 of 2");
  });

  it("opens a collapsed message at its match", async () => {
    const { ids } = await open(3, { 1: `${"long text\n\n".repeat(30)}the heron` });
    const content = within(article(ids[1])!).getByTestId("message-text-content");
    Object.defineProperty(content, "scrollHeight", { configurable: true, value: FALLBACK_COLLAPSE_CAP * 2 });
    act(() => void window.dispatchEvent(new Event("resize")));
    const clip = () => within(article(ids[1])!).getByTestId("message-text-clip");
    expect(clip().dataset.collapsed).toBe("true");
    ctrlF();
    type("heron");
    await eventually(() => expect(clip().dataset.collapsed).toBeUndefined());
    expect(current()!.id).toBe(ids[1]);
  });

  it("says that only recent messages are searched when the server cannot find or does not answer", async () => {
    const { api, ids } = await open(300, { 250: "new heron", 20: "old heron" }, (api) => void (api.state = { ...api.state, capabilities: [CAP.chatWs, CAP.threads] } as never));
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 1 · recent only"));
    expect(current()!.id).toBe(ids[250]);
    expect(asked(api)).toEqual([]);
    type("crane");
    await eventually(() => expect(count()).toBe("No matches · recent only"));
  });

  it("says so too when the search fails, and never of a chat that is all there", async () => {
    const { api } = await open(300, { 250: "new heron" }, (api) => void api.failing.set("findMessages", { status: 500, error: "no" }));
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 1 · recent only"));
    expect(asked(api)).toHaveLength(1);
    const small = await open(5, { 2: "a heron" }, (api) => void (api.state = { ...api.state, capabilities: [CAP.chatWs, CAP.threads] } as never));
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 1"));
    expect(asked(small.api)).toEqual([]);
  });

  it("stays at its match while messages arrive, change and go", async () => {
    const { api, ids } = await open(8, { 0: "one heron", 3: "two heron", 6: "three heron" });
    const edit = (id: number, body: object) => act(async () => void (await api.editMessage(1, id, body as never)));
    ctrlF();
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 3"));
    enter();
    expect(current()!.id).toBe(ids[3]);
    act(() => void api.say(1, "bot:cos", "four heron, heron"));
    await eventually(() => expect(count()).toBe("4 of 5"));
    expect(current()!.id).toBe(ids[3]);
    await edit(ids[0], { text: "one crane" });
    await eventually(() => expect(count()).toBe("4 of 4"));
    await edit(ids[6], { delete: true });
    await eventually(() => expect(count()).toBe("3 of 3"));
    expect(current()!.id).toBe(ids[3]);
    // Its own message goes: the nearest one, and the count still adds up.
    await edit(ids[3], { delete: true });
    await eventually(() => expect(count()).toBe("2 of 2"));
    enter();
    expect(count()).toBe("1 of 2");
  });
});

describe("a thread and its main chat", () => {
  it("are searched apart, the thread with the message it is about", async () => {
    let thread = 0;
    const { api, ids, user, hud } = await open(300, { 280: "root heron", 290: "main heron", 10: "old heron" }, () => {});
    act(() => hud.getState().setForm("full"));
    const t = await api.openThread(1, ids[280]);
    if (t.ok) thread = t.value.id;
    act(() => {
      api.say(thread, "owner", "reply heron");
      api.say(thread, "bot:cos", "no bird");
    });
    await eventually(() => expect(within(article(ids[280])!).getByRole("button", { name: /2 replies/ })).toBeTruthy());
    await user.click(within(article(ids[280])!).getByRole("button", { name: /2 replies/ }));
    await eventually(() => expect(pane("thread").querySelectorAll("article")).toHaveLength(3));
    await user.click(within(pane("thread")).getByRole("textbox", { name: "Reply in thread" }));
    ctrlF();
    expect(within(main()).queryByRole("search")).toBeNull();
    type("heron", pane("thread"));
    await eventually(() => expect(count(pane("thread"))).toBe("1 of 2"));
    enter(pane("thread"));
    expect(current()!.id).toBe(ids[280]);
    // Both are open at once, each with its own words.
    await user.click(within(main()).getByRole("textbox", { name: "Message" }));
    ctrlF();
    expect(field().value).not.toBe("reply");
    type("heron");
    await eventually(() => expect(count()).toBe("1 of 3"));
    expect(count(pane("thread"))).toBe("2 of 2");
    key("Escape");
    expect(within(main()).queryByRole("search")).toBeNull();
    expect(count(pane("thread"))).toBe("2 of 2");
    expect(screen.getByRole("region", { name: "Thread" })).toBeTruthy();
  });
});
