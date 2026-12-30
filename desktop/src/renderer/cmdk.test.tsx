// @vitest-environment jsdom
/**
 * ⌘K with many chats (task 3677): one line per row (the layout: tests/lab-cmdk.spec.ts), the server's
 * last-activity order across bots, threads and bot-to-bot chats with bots
 * that have no chat last, pages loaded as the list nears its end, and a
 * search sent once per typing burst (~200 ms) with stale replies dropped.
 */
import { CMDK_DEBOUNCE_MS, CMDK_PAGE, cleanDisplayTitle, parseCmdkQuery } from "@axe-os/client-core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Chat, ChatPage, ChatQuery } from "../shared/api-types";
import type { AxeApi, Result } from "../shared/ipc";
import { botOf, chatOf, MockApi, withMockHub } from "../test/mock-api";
import { eventually } from "../test/render";
import { AxeContext } from "./api";
import { Cmdk, type CmdkItem } from "./components/cmdk";

const at = (min: number) => new Date(Date.parse("2026-12-15T00:00:00Z") + min * 60_000).toISOString().replace(".000Z", "Z");

function mount(api: Pick<AxeApi, "pageChats"> & Partial<AxeApi>, fresh = [botOf("newbie")], onPick: (i: CmdkItem) => void = () => {}, onClose: () => void = () => {}) {
  return render(
    <AxeContext.Provider value={withMockHub(api)}>
      <Cmdk me="owner" fresh={fresh} onPick={onPick} onClose={onClose} />
    </AxeContext.Provider>,
  );
}

const labels = () => screen.queryAllByRole("option").map((o) => o.querySelector("[data-label]")!.textContent);
const flush = () => act(async () => {});

/** Makes the list a 300 px window over 30 px rows, scrolled to `top`. */
function layout(top = 0) {
  const ul = screen.getByRole("listbox");
  const rows = () => ul.querySelectorAll("li").length;
  Object.defineProperty(ul, "clientHeight", { configurable: true, get: () => 300 });
  Object.defineProperty(ul, "scrollHeight", { configurable: true, get: () => rows() * 30 });
  Object.defineProperty(ul, "scrollTop", { configurable: true, writable: true, value: top });
  return ul;
}

afterEach(cleanup);

describe("⌘K rows", () => {
  it("show a long title whole only in the row's tooltip", async () => {
    const api = new MockApi(new Map(), false);
    const long = "A very long thread title ".repeat(12).trim();
    api.chats = [chatOf(1, ["owner", "bot:cos"]), chatOf(2, ["owner", "bot:cos"], { kind: "thread", title: long, parent_chat_id: 1, root_message_id: 9, last_message: 10 })];
    mount(api, []);
    await flush();
    const row = screen.getByRole("option", { name: new RegExp(`^${long}`) });
    expect(row.getAttribute("title")).toBe(`${long} · Thread · cos`);
    expect(row.children).toHaveLength(2);
  });
});

describe("⌘K close", () => {
  it("closes on a press outside the panel, not on one inside it", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = [chatOf(1, ["owner", "bot:cos"])];
    const onClose = vi.fn();
    mount(api, [], () => {}, onClose);
    await flush();
    fireEvent.mouseDown(screen.getByRole("combobox"));
    fireEvent.mouseDown(screen.getByRole("option"));
    fireEvent.mouseDown(screen.getByTestId("cmdk-panel"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByTestId("cmdk"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("⌘K order", () => {
  it("ranks writable items (bots, threads, bots with no chat) above read-only bot-to-bot chats, each by last activity", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = [
      chatOf(1, ["owner", "bot:cos"], { updated_at: at(10) }),
      chatOf(2, ["owner", "bot:ops"], { updated_at: at(50) }),
      chatOf(3, ["bot:cos", "bot:ops"], { updated_at: at(40) }),
      chatOf(4, ["owner", "bot:cos"], { kind: "thread", title: "Deploy plan", parent_chat_id: 1, root_message_id: 7, last_message: 8, updated_at: at(30) }),
      // Opened and never written in (before task 3826): not listed.
      chatOf(6, ["owner", "bot:cos"], { kind: "thread", title: "Empty", parent_chat_id: 1, root_message_id: 9, updated_at: at(60) }),
      chatOf(5, ["owner", "bot:tn"], { updated_at: at(20), archived_at: at(25) }),
    ];
    const picked: CmdkItem[] = [];
    mount(api, [botOf("newbie")], (i) => picked.push(i));
    await flush();
    // cos ↔ ops is the second most recent, but read-only: last.
    expect(labels()).toEqual(["ops", "Deploy plan", "cos", "newbie", "cos ↔ ops"]);
    expect(api.calls.filter((c) => c.method === "pageChats").map((c) => c.args[0])).toEqual([{ limit: CMDK_PAGE }]);
    // ↑/↓/Enter still move and pick.
    const box = screen.getByRole("combobox");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picked.map((i) => [i.chat, i.thread])).toEqual([[1, 4]]);
    // A post moves its chat to the top on the next open.
    api.messages.set(1, []);
    api.say(1, "bot:cos", "news");
    cleanup();
    mount(api, []);
    await flush();
    expect(labels()[0]).toBe("cos");
  });
});

describe("⌘K pages", () => {
  it("loads the first page, then the next as the list nears its end, bots with no chat after the last", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = Array.from({ length: 2 * CMDK_PAGE + 20 }, (_, i) => chatOf(i + 1, ["owner", `bot:b${i + 1}`], { updated_at: at(i) }));
    mount(api);
    const ul = layout();
    await flush();
    const pages = () => api.calls.filter((c) => c.method === "pageChats").map((c) => (c.args[0] as ChatQuery).cursor ?? null);
    expect(labels()).toHaveLength(CMDK_PAGE);
    expect(labels()[0]).toBe(`b${2 * CMDK_PAGE + 20}`);
    expect(pages()).toEqual([null]);
    // Scrolling in the middle loads nothing; near the end loads one page.
    ul.scrollTop = 600;
    fireEvent.scroll(ul);
    await flush();
    expect(pages()).toHaveLength(1);
    ul.scrollTop = CMDK_PAGE * 30 - 300 - 60;
    fireEvent.scroll(ul);
    fireEvent.scroll(ul);
    await flush();
    expect(pages()).toHaveLength(2);
    expect(pages()[1]).toMatch(/^71@/);
    expect(labels()).toHaveLength(2 * CMDK_PAGE);
    expect(labels()).not.toContain("newbie");
    // ↓ near the end loads the last page too; then the fresh bot follows.
    const box = screen.getByRole("combobox");
    for (let i = 0; i < 2 * CMDK_PAGE - 3; i++) fireEvent.keyDown(box, { key: "ArrowDown" });
    await flush();
    expect(pages()).toHaveLength(3);
    expect(labels()).toHaveLength(2 * CMDK_PAGE + 21);
    expect(labels().at(-2)).toBe("b1");
    expect(labels().at(-1)).toBe("newbie");
    expect(new Set(labels()).size).toBe(labels().length);
  });

  it("stops at a page that fails, with its error, and asks no more", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = Array.from({ length: 2 * CMDK_PAGE }, (_, i) => chatOf(i + 1, ["owner", `bot:b${i + 1}`], { updated_at: at(i) }));
    mount(api);
    const ul = layout();
    await flush();
    api.failing.set("pageChats", { status: 400, error: "invalid cursor" });
    // Then the end stays in view, so every render would ask again.
    Object.defineProperty(ul, "scrollHeight", { configurable: true, get: () => 300 });
    fireEvent.scroll(ul);
    await flush();
    await flush();
    expect(api.calls.filter((c) => c.method === "pageChats")).toHaveLength(2);
    expect(labels()).toHaveLength(CMDK_PAGE);
    expect(screen.getByRole("listbox").lastElementChild!.textContent).toBe("Could not load chats: invalid cursor");
    expect(labels()).not.toContain("newbie");
  });

  it("fills a list the first page does not fill", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = Array.from({ length: 60 }, (_, i) => chatOf(i + 1, ["owner", `bot:b${i + 1}`], { updated_at: at(i) }));
    // Rows without layout: the end is always in view.
    mount(api);
    await eventually(() => expect(labels()).toHaveLength(61));
  });
});

/** A pageChats whose replies the test sends, in any order. */
function manual() {
  const asked: { q: ChatQuery; reply: (p: ChatPage) => void }[] = [];
  const api = {
    pageChats: vi.fn(
      (q: ChatQuery) =>
        new Promise<Result<ChatPage>>((resolve) => asked.push({ q, reply: (p) => resolve({ ok: true, value: p }) })),
    ),
  };
  return { api, asked };
}
const page = (...names: string[]): ChatPage => ({ chats: names.map((n, i) => chatOf(i + 1, ["owner", `bot:${n}`]) as Chat), next: null });

describe("⌘K search", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("asks the server once per typing burst, ~200 ms after the last key", async () => {
    const { api, asked } = manual();
    mount(api, [botOf("opsbot"), botOf("cos")]);
    await act(async () => asked[0].reply(page("cos", "ops")));
    const box = screen.getByRole("combobox");
    for (const v of ["o", "op", "ops"]) {
      fireEvent.change(box, { target: { value: v } });
      await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS - 50));
    }
    expect(asked).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(49));
    expect(asked).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(1));
    expect(asked.map((a) => a.q)).toEqual([{ limit: CMDK_PAGE }, { q: "ops", limit: CMDK_PAGE }]);
    // The old list stays until the reply; then the matches, then the
    // matching bots without a chat.
    expect(labels()).toEqual(["cos", "ops", "opsbot", "cos"]);
    await act(async () => asked[1].reply(page("ops")));
    expect(labels()).toEqual(["ops", "opsbot"]);
    // Spaces alone change nothing; clearing the box asks at once.
    fireEvent.change(box, { target: { value: " ops " } });
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(asked).toHaveLength(2);
    fireEvent.change(box, { target: { value: "" } });
    await flush();
    expect(asked.map((a) => a.q.q ?? "")).toEqual(["", "ops", ""]);
  });

  it("drops a reply to an older query, whenever it lands", async () => {
    const { api, asked } = manual();
    mount(api, []);
    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "co" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    fireEvent.change(box, { target: { value: "cos" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    expect(asked.map((a) => a.q.q ?? "")).toEqual(["", "co", "cos"]);
    await act(async () => asked[2].reply(page("cos")));
    expect(labels()).toEqual(["cos"]);
    // The first page and "co" land late: neither replaces "cos".
    await act(async () => asked[1].reply(page("cos", "cosmo", "co-op")));
    await act(async () => asked[0].reply(page("everyone")));
    expect(labels()).toEqual(["cos"]);
    // Enter picks what is shown.
    const picked: CmdkItem[] = [];
    cleanup();
    mount({ pageChats: async () => ({ ok: true, value: page("cos") }) }, [], (i) => picked.push(i));
    await act(async () => {});
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(picked.map((i) => i.label)).toEqual(["cos"]);
  });

  it("loads no more of the old list while a new search waits", async () => {
    const { api, asked } = manual();
    mount(api, []);
    const ul = layout();
    const names = Array.from({ length: CMDK_PAGE }, (_, i) => `b${i}`);
    await act(async () => asked[0].reply({ ...page(...names), next: "2@2026-12-15T00:00:00Z" }));
    expect(asked).toHaveLength(1);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "x" } });
    // Scrolling and ↓ near the end during the debounce ask nothing.
    ul.scrollTop = CMDK_PAGE * 30 - 300;
    fireEvent.scroll(ul);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    expect(asked).toHaveLength(1);
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    expect(asked.map((a) => a.q)).toEqual([{ limit: CMDK_PAGE }, { q: "x", limit: CMDK_PAGE }]);
  });

  it("reads a call that throws as a failed page", async () => {
    mount({ pageChats: () => Promise.reject(new Error("ipc gone")) }, []);
    await flush();
    expect(screen.getByRole("listbox").textContent).toBe("Could not load chats: ipc gone");
  });

  it("says so when the server refuses, and when nothing matches", async () => {
    const api = new MockApi(new Map(), false);
    api.failing.set("pageChats", { status: 503, error: "the server is restarting" });
    mount(api, []);
    await flush();
    expect(screen.getByRole("listbox").textContent).toBe("Could not load chats: the server is restarting");
    api.failing.clear();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "zzz" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByRole("listbox").textContent).toBe("No matches");
  });
});

describe("⌘K query grammar and title cleanup", () => {
  it("parses bare, attached, spaced, plural, and case-insensitive prefixes without misparsing colons", () => {
    expect(parseCmdkQuery("")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "" });
    expect(parseCmdkQuery("ops")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "ops" });
    expect(parseCmdkQuery("bot:")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "" });
    expect(parseCmdkQuery("bots:")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "" });
    expect(parseCmdkQuery("BOT:   ")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "" });
    expect(parseCmdkQuery("bot:alex")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "alex" });
    expect(parseCmdkQuery("bot: alex")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "alex" });
    expect(parseCmdkQuery("Bot:  Alex  ")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "Alex" });
    expect(parseCmdkQuery("thread:")).toEqual({ filter: "thread", chatKind: "thread", resourceKind: undefined, term: "" });
    expect(parseCmdkQuery("threads:canvas")).toEqual({ filter: "thread", chatKind: "thread", resourceKind: undefined, term: "canvas" });
    expect(parseCmdkQuery("THREAD:canvas")).toEqual({ filter: "thread", chatKind: "thread", resourceKind: undefined, term: "canvas" });
    expect(parseCmdkQuery("thread: canvas plan")).toEqual({ filter: "thread", chatKind: "thread", resourceKind: undefined, term: "canvas plan" });
    expect(parseCmdkQuery("task:3927")).toEqual({ filter: "task", chatKind: undefined, resourceKind: "task", term: "3927" });
    expect(parseCmdkQuery("tasks: rollout")).toEqual({ filter: "task", chatKind: undefined, resourceKind: "task", term: "rollout" });
    expect(parseCmdkQuery("docs: guide")).toEqual({ filter: "doc", chatKind: undefined, resourceKind: "doc", term: "guide" });
    expect(parseCmdkQuery("blobs: trace")).toEqual({ filter: "blob", chatKind: undefined, resourceKind: "blob", term: "trace" });
    // Ordinary colons, URLs, and unknown prefixes remain literal unprefixed search.
    expect(parseCmdkQuery("https://axe.example.com/d/spec")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "https://axe.example.com/d/spec" });
    expect(parseCmdkQuery("error: timeout")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "error: timeout" });
    expect(parseCmdkQuery("unknown:3927")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "unknown:3927" });
    expect(parseCmdkQuery("foo bot:alex")).toEqual({ filter: null, chatKind: undefined, resourceKind: undefined, term: "foo bot:alex" });
    // Repeated and combined prefixes apply only the leading scope and preserve the remainder literally.
    expect(parseCmdkQuery("bot: bot:alex")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "bot:alex" });
    expect(parseCmdkQuery("bot: thread:canvas")).toEqual({ filter: "bot", chatKind: "direct", resourceKind: undefined, term: "thread:canvas" });
    expect(parseCmdkQuery("thread: bot:alex")).toEqual({ filter: "thread", chatKind: "thread", resourceKind: undefined, term: "bot:alex" });
  });

  it("cleans markdown syntax from auto-derived display titles while preserving explicit titles", () => {
    expect(cleanDisplayTitle("**Confirmed: these reads bypass DataHub's dedup.** They are...")).toBe(
      "Confirmed: these reads bypass DataHub's dedup. They are...",
    );
    expect(cleanDisplayTitle("The checked production DNS and certificate are valid. **Alex's ...")).toBe(
      "The checked production DNS and certificate are valid. Alex's ...",
    );
    expect(cleanDisplayTitle("## Rollout checklist with `useHubChatSearch` and [PR #602](https://example.com)")).toBe(
      "Rollout checklist with useHubChatSearch and PR #602",
    );
    expect(cleanDisplayTitle("> *Urgent* ~~old~~ update")).toBe("Urgent old update");
    // Explicit plain titles and identifiers stay intact.
    expect(cleanDisplayTitle("Deploy plan")).toBe("Deploy plan");
    expect(cleanDisplayTitle("fix: auth_token_v2")).toBe("fix: auth_token_v2");
    expect(cleanDisplayTitle("2 * 3 = 6")).toBe("2 * 3 = 6");
    expect(cleanDisplayTitle("***")).toBe("***");
  });
});

describe("⌘K bot: and thread: filters", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("filters bots (including unchatted) and threads via server kind, with active badge, clear button, and RC isolation", async () => {
    const api = new MockApi(new Map(), false);
    api.chats = [
      chatOf(1, ["owner", "bot:alex"], { updated_at: at(50), unread: 2 }),
      chatOf(2, ["owner", "bot:ops"], { updated_at: at(40) }),
      chatOf(3, ["bot:alex", "bot:ops"], { updated_at: at(45) }),
      chatOf(4, ["owner", "bot:alex"], {
        kind: "thread",
        title: "**Canvas** rollout checklist",
        parent_chat_id: 1,
        root_message_id: 9,
        last_message: 10,
        updated_at: at(60),
      }),
      // Empty and archived threads stay excluded.
      chatOf(5, ["owner", "bot:alex"], { kind: "thread", title: "Empty thread", parent_chat_id: 1, root_message_id: 11, updated_at: at(70) }),
      chatOf(6, ["owner", "bot:alex"], {
        kind: "thread",
        title: "Archived canvas",
        parent_chat_id: 1,
        root_message_id: 12,
        last_message: 13,
        updated_at: at(65),
        archived_at: at(66),
      }),
    ];
    const picked: CmdkItem[] = [];
    const onTakeOver = vi.fn();
    render(
      <AxeContext.Provider value={withMockHub(api)}>
        <Cmdk me="owner" fresh={[botOf("alex-fresh")]} activeDriver={{ bot: "alex" }} onTakeOver={onTakeOver} onPick={(i) => picked.push(i)} onClose={() => {}} />
      </AxeContext.Provider>,
    );
    await flush();
    // Unfiltered: RC takeover action first, then writable items (cleaned thread title), then fresh bot, then read-only.
    expect(labels()).toEqual(["Take over from alex", "Canvas rollout checklist", "alex", "ops", "alex-fresh", "alex ↔ ops"]);
    expect(document.getElementById("cmdk-rc-take-over")?.getAttribute("data-kind")).toBe("action");
    expect(document.getElementById("cmdk-t4")?.getAttribute("data-kind")).toBe("thread");
    expect(document.getElementById("cmdk-c1")?.getAttribute("data-kind")).toBe("bot");
    expect(document.getElementById("cmdk-c1")?.hasAttribute("data-unread")).toBe(true);
    expect(document.getElementById("cmdk-c3")?.getAttribute("data-kind")).toBe("readonly");

    // Clicking the discoverability chip `Bots` activates the bot filter immediately without debounce.
    fireEvent.click(screen.getByRole("button", { name: "Bots" }));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").textContent).toContain("Bots");
    expect(labels()).toEqual(["alex", "ops", "alex-fresh", "alex ↔ ops"]);
    // RC takeover is never misclassified as a bot result.
    expect(labels()).not.toContain("Take over from alex");
    expect(api.calls.filter((c) => c.method === "pageChats").at(-1)?.args[0]).toEqual({ kind: "direct", limit: CMDK_PAGE });

    // `bot: alex` narrows bots (including unchatted fresh bots) after debounce.
    const box = screen.getByRole("combobox");
    fireEvent.change(box, { target: { value: "bot: alex" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(labels()).toEqual(["alex", "alex-fresh", "alex ↔ ops"]);

    // `thread:canvas` restricts to threads only (excludes direct chats and fresh bots).
    fireEvent.change(box, { target: { value: "THREAD:canvas" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-active-filter").textContent).toContain("Threads");
    expect(labels()).toEqual(["Canvas rollout checklist"]);
    expect(api.calls.filter((c) => c.method === "pageChats").at(-1)?.args[0]).toEqual({ q: "canvas", kind: "thread", limit: CMDK_PAGE });

    // Enter picks the filtered thread and routes to its parent chat + thread id.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picked.map((i) => [i.chat, i.thread])).toEqual([[1, 4]]);

    // Empty state for a filter with no matches offers Clear filter.
    fireEvent.change(box, { target: { value: "thread: nonexistent" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect(screen.getByTestId("cmdk-empty").textContent).toContain("No threads matching");
    fireEvent.click(screen.getByTestId("cmdk-empty").querySelector("button")!);
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    await flush();
    expect((box as HTMLInputElement).value).toBe("nonexistent");
  });

  it("remains complete across multi-page older servers that ignore ?kind=", async () => {
    // Simulate an older server that ignores `kind` and returns 50 threads on page 1, then 2 bots on page 2.
    const page1 = Array.from({ length: CMDK_PAGE }, (_, i) =>
      chatOf(i + 1, ["owner", "bot:cos"], {
        kind: "thread",
        title: `Thread ${i + 1}`,
        parent_chat_id: 999,
        root_message_id: i + 1,
        last_message: i + 100,
        updated_at: at(200 - i),
      }),
    );
    const page2 = [chatOf(1001, ["owner", "bot:alex"], { updated_at: at(10) }), chatOf(1002, ["owner", "bot:ops"], { updated_at: at(5) })];
    const pageChats = vi.fn(async (q: ChatQuery): Promise<Result<ChatPage>> => {
      if (!q.cursor) return { ok: true, value: { chats: page1, next: "50@2026-12-15T00:00:00Z" } };
      return { ok: true, value: { chats: page2, next: null } };
    });
    mount({ pageChats }, [botOf("fresh-bot")]);
    await flush();
    // Switch to `bot:`: page 1 has 0 bots after client-side guard, so nearEnd automatically fetches page 2!
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "bot:" } });
    await flush();
    await flush();
    expect(labels()).toEqual(["alex", "ops", "fresh-bot"]);
    expect(pageChats).toHaveBeenCalledWith({ kind: "direct", limit: CMDK_PAGE });
    expect(pageChats).toHaveBeenCalledWith({ kind: "direct", cursor: "50@2026-12-15T00:00:00Z", limit: CMDK_PAGE });
  });

  it("drops stale replies across rapid filter switches and clamps keyboard selection when results shrink", async () => {
    const { api, asked } = manual();
    const picked: CmdkItem[] = [];
    mount(api, [], (i) => picked.push(i));
    await act(async () => asked[0].reply(page("alpha", "beta", "gamma")));
    const box = screen.getByRole("combobox");
    // Move selection to index 2 ("gamma").
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    // Rapidly switch from `bot:al` to `thread:deploy`.
    fireEvent.change(box, { target: { value: "bot:al" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    fireEvent.change(box, { target: { value: "thread:deploy" } });
    await act(async () => void vi.advanceTimersByTime(CMDK_DEBOUNCE_MS));
    const th = chatOf(9, ["owner", "bot:cos"], { kind: "thread", title: "Deploy plan", parent_chat_id: 1, root_message_id: 2, last_message: 3 });
    await act(async () => asked[2].reply({ chats: [th], next: null }));
    expect(labels()).toEqual(["Deploy plan"]);
    // Late reply for `bot:al` must not replace `thread:deploy`.
    await act(async () => asked[1].reply(page("alpha")));
    expect(labels()).toEqual(["Deploy plan"]);
    // Selection was at index 2, result set shrank to 1 -> Enter still picks the clamped item!
    fireEvent.keyDown(box, { key: "Enter" });
    expect(picked.map((i) => i.label)).toEqual(["Deploy plan"]);
  });
});
