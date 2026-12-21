// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chat } from "../shared/api-types";
import { RAIL_WIDTH } from "../shared/profiles";
import { MockApi } from "../test/mock-api";
import { App } from "./app";
import { botInitials } from "./components/bot-monogram";
import {
  chatRailItems,
  chatSubtitle,
  compareThreadsByActivity,
  INLINE_THREAD_LIMIT,
  nextRetainedUnreadThread,
  rankInlineThreads,
  rankSidebarThreads,
} from "./components/chat-rail";
import { createHud, executeChatCommand } from "./hud-store";

function makeChat(id: number, overrides: Partial<Chat> = {}): Chat {
  return {
    id,
    title: "",
    kind: "direct",
    created_by: "owner",
    policy: { bot_wake: "always" },
    archived_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-18T09:00:00Z",
    members: [
      { principal: "owner", role: "owner", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
      { principal: `bot:bot-${id}`, role: "member", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
    ],
    last_message: id * 10,
    unread: 0,
    status: "idle",
    parent_chat_id: null,
    root_message_id: null,
    thread_summary: { total: 0, unread: 0, working: 0 },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("botInitials (Option I1 typographic monogram)", () => {
  it("derives deterministic initials across hyphenated, short, camelCase, collision, and non-Latin names", () => {
    expect(botInitials("ops-bot")).toBe("OB");
    expect(botInitials("eng-lead")).toBe("EL");
    expect(botInitials("infra_ops")).toBe("IO");
    expect(botInitials("bot:axe-os")).toBe("AO");
    expect(botInitials("cos")).toBe("CO");
    expect(botInitials("a")).toBe("A");
    expect(botInitials("axeOs")).toBe("AO");
    expect(botInitials("設計助手")).toBe("設計");
    expect(botInitials("小幫手-測試")).toBe("小測");
    expect(botInitials("   ")).toBe("?");
  });
});

describe("rankInlineThreads & chatRailItems (unread-first, last-active DESC, stable ID tiebreak, no selected promotion)", () => {
  it("orders unread first then last-active DESC with ID tiebreak, without injecting or promoting an old selected thread", () => {
    const oldSelected = makeChat(99, {
      kind: "thread",
      parent_chat_id: 1,
      title: "Cloud billing Polar webhook retry",
      updated_at: "2026-11-20T00:00:00Z",
      last_message: 990,
      unread: 0,
      thread_summary: null,
    });
    const threads: Chat[] = [
      oldSelected,
      makeChat(10, { kind: "thread", parent_chat_id: 1, title: "Read newest", updated_at: "2026-12-18T09:05:00Z", thread_summary: null }),
      makeChat(11, { kind: "thread", parent_chat_id: 1, title: "Read tie A", updated_at: "2026-12-18T09:01:00Z", thread_summary: null }),
      makeChat(17, { kind: "thread", parent_chat_id: 1, title: "Read tie B", updated_at: "2026-12-18T09:01:00Z", thread_summary: null }),
      makeChat(12, { kind: "thread", parent_chat_id: 1, title: "Unread older", unread: 2, updated_at: "2026-12-18T08:30:00Z", thread_summary: null }),
      makeChat(13, { kind: "thread", parent_chat_id: 1, title: "Unread newest", unread: 1, updated_at: "2026-12-18T08:45:00Z", thread_summary: null }),
      makeChat(14, { kind: "thread", parent_chat_id: 1, title: "Empty draft", last_message: null, updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
      makeChat(15, { kind: "thread", parent_chat_id: 1, title: "Archived thread", archived_at: "2026-12-18T09:10:00Z", updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
      makeChat(16, { kind: "thread", parent_chat_id: 2, title: "Other parent thread", updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
    ];

    const ranked = rankInlineThreads(threads, 1, oldSelected, INLINE_THREAD_LIMIT);
    // Unread first (13 then 12), then read by updated_at DESC + ID tiebreak (10 then 17); oldSelected (99) is NOT promoted!
    expect(ranked.map((t) => t.id)).toEqual([13, 12, 10, 17]);
    expect(compareThreadsByActivity(threads[2], threads[3])).toBeGreaterThan(0); // id 17 before id 11 on equal timestamp
  });

  it("orders primary chats unread-first then last-active DESC with stable ID tiebreak", () => {
    const c1 = makeChat(1, { updated_at: "2026-12-18T10:00:00Z", unread: 0, thread_summary: { total: 1, unread: 0, working: 0 } });
    const c2 = makeChat(2, { updated_at: "2026-12-18T08:00:00Z", unread: 0, thread_summary: { total: 1, unread: 1, working: 0 } });
    const c3 = makeChat(3, { updated_at: "2026-12-18T09:00:00Z", unread: 2, thread_summary: { total: 0, unread: 0, working: 0 } });
    const c4 = makeChat(4, { updated_at: "2026-12-18T10:00:00Z", unread: 0, thread_summary: { total: 0, unread: 0, working: 0 } });
    const items = chatRailItems([c1, c2, c3, c4], "owner");
    expect(items.map((i) => i.chatId)).toEqual([3, 2, 4, 1]);
  });

  it("defers read-induced reorder only for retainedUnreadThreadId without pinning to top or leaving ghost rows", () => {
    const tUnreadNewer = makeChat(20, { kind: "thread", parent_chat_id: 1, title: "Unread newer", unread: 1, updated_at: "2026-12-18T08:50:00Z", thread_summary: null });
    const tActiveNowRead = makeChat(21, { kind: "thread", parent_chat_id: 1, title: "Active now read", unread: 0, updated_at: "2026-12-18T08:10:00Z", thread_summary: null });
    const tRead1 = makeChat(22, { kind: "thread", parent_chat_id: 1, title: "Read 1", unread: 0, updated_at: "2026-12-18T09:30:00Z", thread_summary: null });
    const tRead2 = makeChat(23, { kind: "thread", parent_chat_id: 1, title: "Read 2", unread: 0, updated_at: "2026-12-18T09:20:00Z", thread_summary: null });
    const tRead3 = makeChat(24, { kind: "thread", parent_chat_id: 1, title: "Read 3", unread: 0, updated_at: "2026-12-18T09:10:00Z", thread_summary: null });
    const tRead4 = makeChat(25, { kind: "thread", parent_chat_id: 1, title: "Read 4", unread: 0, updated_at: "2026-12-18T09:00:00Z", thread_summary: null });
    const all = [tUnreadNewer, tActiveNowRead, tRead1, tRead2, tRead3, tRead4];

    // While retained: stays at index 1 (below newer unread thread 20, NOT pinned to top) and stays inside K=4 limit.
    expect(rankInlineThreads(all, 1, tActiveNowRead, INLINE_THREAD_LIMIT, 21).map((t) => t.id)).toEqual([20, 21, 22, 23]);
    // On release: drops below newer read threads and out of K=4 limit.
    expect(rankInlineThreads(all, 1, tRead1, INLINE_THREAD_LIMIT, null).map((t) => t.id)).toEqual([20, 22, 23, 24]);

    // Filter exclusion & archive exclusion win over retention (no ghost rows).
    expect(rankSidebarThreads(all, 1, { query: "Active", retainedUnreadThreadId: 21 }).map((t) => t.id)).toEqual([21]);
    expect(rankSidebarThreads(all, 1, { query: "Read 2", retainedUnreadThreadId: 21 }).map((t) => t.id)).toEqual([23]);
    const archivedActive = { ...tActiveNowRead, archived_at: "2026-12-18T10:00:00Z" };
    expect(rankSidebarThreads([tUnreadNewer, archivedActive, tRead1], 1, { retainedUnreadThreadId: 21 }).map((t) => t.id)).toEqual([20, 22]);

    // Retained parent keeps parent chat stable until release while keeping true unread count unchanged.
    const cOlder = makeChat(1, { updated_at: "2026-12-18T08:00:00Z", unread: 0, thread_summary: { total: 2, unread: 0, working: 0 } });
    const cNewer = makeChat(2, { updated_at: "2026-12-18T10:00:00Z", unread: 0, thread_summary: { total: 1, unread: 0, working: 0 } });
    const retainedRail = chatRailItems([cOlder, cNewer], "owner", [], 1);
    expect(retainedRail.map((i) => i.chatId)).toEqual([1, 2]);
    expect(retainedRail[0].threadUnread).toBe(0);
    expect(chatRailItems([cOlder, cNewer], "owner", [], null).map((i) => i.chatId)).toEqual([2, 1]);

    // nextRetainedUnreadThread transitions: capture unread, hold after markRead, release on leave/archive/profile change.
    const unreadT = { ...tActiveNowRead, unread: 2 };
    const s1 = nextRetainedUnreadThread(null, { profileId: "p1", activeThread: unreadT, chats: [unreadT, tRead1] });
    expect(s1).toEqual({ profileId: "p1", threadId: 21, parentChatId: 1 });
    const s2 = nextRetainedUnreadThread(s1, { profileId: "p1", activeThread: tActiveNowRead, chats: [tActiveNowRead, tRead1] });
    expect(s2).toEqual(s1);
    // Profile change clears retention even if the same numeric thread ID is active in the new profile.
    expect(nextRetainedUnreadThread(s2, { profileId: "p2", activeThread: tActiveNowRead, chats: [tActiveNowRead] })).toBeNull();
    // Archiving clears retention immediately.
    expect(nextRetainedUnreadThread(s2, { profileId: "p1", activeThread: archivedActive, chats: [archivedActive] })).toBeNull();
    // Navigating to a read thread clears retention immediately.
    expect(nextRetainedUnreadThread(s2, { profileId: "p1", activeThread: tRead1, chats: [tActiveNowRead, tRead1] })).toBeNull();
    // Navigating to another unread thread releases old and retains new.
    expect(nextRetainedUnreadThread(s2, { profileId: "p1", activeThread: tUnreadNewer, chats: [tActiveNowRead, tUnreadNewer] })).toEqual({
      profileId: "p1",
      threadId: 20,
      parentChatId: 1,
    });
  });
});

describe("chatSubtitle", () => {
  it("builds honest context subtitles strictly from real metadata", () => {
    expect(
      chatSubtitle({
        id: "c1",
        label: "ops-bot",
        chatId: 1,
        bot: null,
        readOnly: false,
        state: "working",
        unread: 0,
        threadTotal: 18,
        threadUnread: 0,
        threadWorking: 0,
        at: null,
      }),
    ).toBe("Working… · 18 threads");
    expect(
      chatSubtitle({
        id: "c2",
        label: "eng-lead",
        chatId: 2,
        bot: null,
        readOnly: false,
        state: "idle",
        unread: 0,
        threadTotal: 12,
        threadUnread: 1,
        threadWorking: 0,
        at: null,
      }),
    ).toBe("12 threads · 1 unread");
    expect(
      chatSubtitle({
        id: "b1",
        label: "new-bot",
        chatId: null,
        bot: "new-bot",
        readOnly: false,
        state: "idle",
        unread: 0,
        threadTotal: 0,
        threadUnread: 0,
        threadWorking: 0,
        at: null,
      }),
    ).toBe("Start a chat");
  });
});

describe("Desktop chat navigation, sidebar page, ordering, resize, and animations", () => {
  function setupMockWithThreads() {
    const mock = new MockApi();
    const ops = makeChat(1, {
      title: "",
      members: [
        { principal: "owner", role: "owner", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
        { principal: "bot:ops-bot", role: "member", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
      ],
      thread_summary: { total: 6, unread: 2, working: 1 },
      updated_at: "2026-12-18T09:00:00Z",
    });
    const eng = makeChat(2, {
      title: "",
      members: [
        { principal: "owner", role: "owner", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
        { principal: "bot:eng-lead", role: "member", joined_at: "2026-12-01T00:00:00Z", left_at: null, read_seq: 0 },
      ],
      thread_summary: { total: 2, unread: 0, working: 0 },
      updated_at: "2026-12-18T08:00:00Z",
    });
    const threads: Chat[] = Array.from({ length: 6 }, (_, i) =>
      makeChat(100 + i, {
        kind: "thread",
        parent_chat_id: 1,
        root_message_id: 500 + i,
        title: i === 5 ? "Cloud billing Polar webhook retry" : `Staging topic ${i + 1}`,
        members: ops.members,
        last_message: 600 + i,
        unread: i === 1 ? 2 : 0,
        status: i === 0 ? "working" : "idle",
        updated_at: `2026-12-${String(18 - i).padStart(2, "0")}T09:00:00Z`,
        thread_summary: null,
      }),
    );
    const engThreads: Chat[] = [
      makeChat(200, {
        kind: "thread",
        parent_chat_id: 2,
        root_message_id: 700,
        title: "Eng architecture review",
        members: eng.members,
        last_message: 800,
        unread: 0,
        updated_at: "2026-12-18T07:30:00Z",
        thread_summary: null,
      }),
      makeChat(201, {
        kind: "thread",
        parent_chat_id: 2,
        root_message_id: 701,
        title: "Eng release notes",
        members: eng.members,
        last_message: 801,
        unread: 0,
        updated_at: "2026-12-18T07:00:00Z",
        thread_summary: null,
      }),
    ];
    const archivedThread = makeChat(199, {
      kind: "thread",
      parent_chat_id: 1,
      root_message_id: 499,
      title: "Archived rollout checklist",
      members: ops.members,
      last_message: 599,
      archived_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      thread_summary: null,
    });
    mock.chats = [ops, eng, ...threads, ...engThreads, archivedThread];
    mock.messages.set(1, []);
    mock.messages.set(2, []);
    for (const t of [...threads, ...engThreads, archivedThread]) mock.messages.set(t.id, []);
    return mock;
  }

  it("places layout controls in outer TitleBar only and keeps inner chat header conversation-only", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await waitFor(() => expect(screen.getByTestId("chat-surface")).toBeTruthy());

    // Outer TitleBar owns Sidebar toggle, Side/Full toggle, and Hide button in Full mode (no Portal button)
    const titleBar = screen.getByTestId("title-bar");
    expect(titleBar.querySelector('[data-testid="chat-list-toggle"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-portal"]')).toBeNull();
    expect(titleBar.querySelector('[data-testid="chrome-chat-layout"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-chat-hide"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-chat-show"]')).toBeNull();

    // Inner ChatSurface has ZERO layout buttons
    const surface = screen.getByTestId("chat-surface");
    expect(surface.querySelector('[data-testid="companion-dock"]')).toBeNull();
    expect(surface.querySelector("[data-companion-action]")).toBeNull();
  });

  it("opens local chat switcher in Side mode (not ⌘K) and scoped thread popover in Full mode (Option T1)", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "side", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await waitFor(() => expect(screen.getByTestId("chat-title-trigger")).toBeTruthy());

    // Side mode -> local chat switcher with Global search… ⌘K footer
    fireEvent.click(screen.getByTestId("chat-title-trigger"));
    expect(screen.getByTestId("local-chat-switcher")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();

    // Escape closes local popover without collapsing Side to Pill
    fireEvent.keyDown(screen.getByTestId("local-chat-switcher"), { key: "Escape" });
    expect(screen.queryByTestId("local-chat-switcher")).toBeNull();
    expect(hud.getState().form).toBe("side");

    // Global search footer opens ⌘K
    fireEvent.click(screen.getByTestId("chat-title-trigger"));
    fireEvent.click(screen.getByTestId("local-switcher-global-search"));
    expect(hud.getState().cmdk).toBe(true);
    hud.getState().setCmdk(false);

    // Switch to Full mode -> clicking title opens ScopedThreadPopover (Option T1)
    hud.getState().setForm("full");
    await waitFor(() => expect(screen.getByTestId("chat-title-trigger").textContent).toContain("6 threads"));
    fireEvent.click(screen.getByTestId("chat-title-trigger"));
    const popover = await screen.findByTestId("scoped-thread-popover");
    expect(popover).toBeTruthy();

    // Include archived reveals archived thread
    expect(popover.textContent).not.toContain("Archived rollout checklist");
    fireEvent.click(screen.getByTestId("scoped-threads-include-archived"));
    await waitFor(() => expect(screen.getByTestId("scoped-thread-popover").textContent).toContain("Archived rollout checklist"));
  });

  it("pushes full-sidebar thread page from All N threads, filters/archives, slides back on Back or Escape, and restores root state", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    const allBtn = await screen.findByTestId("all-threads-1");
    const rootScroll = screen.getByTestId("chat-rail-scroll");
    rootScroll.scrollTop = 42;

    // Push full-sidebar thread page (no broken ScopedThreadPopover overlay inside sidebar)
    fireEvent.click(allBtn);
    const page = await screen.findByTestId("sidebar-threads-page");
    expect(page).toBeTruthy();
    expect(screen.queryByTestId("scoped-thread-popover")).toBeNull();
    expect(screen.getByTestId("sidebar-root-page").hasAttribute("inert")).toBe(true);

    // Filter threads & toggle Include archived
    fireEvent.change(screen.getByTestId("sidebar-threads-search"), { target: { value: "Polar" } });
    await waitFor(() => expect(page.textContent).toContain("Cloud billing Polar webhook retry"));
    fireEvent.change(screen.getByTestId("sidebar-threads-search"), { target: { value: "" } });
    expect(page.textContent).not.toContain("Archived rollout checklist");
    fireEvent.click(screen.getByTestId("sidebar-threads-include-archived"));
    await waitFor(() => expect(page.textContent).toContain("Archived rollout checklist"));

    // Back button pops the page, restores root scroll, and keeps expanded state
    fireEvent.click(screen.getByTestId("sidebar-threads-back"));
    expect(screen.getByTestId("sidebar-root-page").hasAttribute("inert")).toBe(false);
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull(), { timeout: 1000 });
    expect(rootScroll.scrollTop).toBe(42);
    expect(screen.getByTestId("chat-threads-1")).toBeTruthy();

    // Push again and press Escape -> pops sidebar page without leaving Full mode
    fireEvent.click(screen.getByTestId("all-threads-1"));
    await screen.findByTestId("sidebar-threads-page");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull(), { timeout: 1000 });
    expect(hud.getState().form).toBe("full");
  });

  it("closes a preview modal, ⌘K or title popover over the thread page on the first Escape, then the page on the next", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);
    fireEvent.click(await screen.findByTestId("all-threads-1"));
    await screen.findByTestId("sidebar-threads-page");

    // Preview modal opened from chat, focus left in the thread page filter.
    screen.getByTestId("sidebar-threads-search").focus();
    act(() => hud.getState().setPreview({ kind: "task", taskId: 7, target: "task:7" }));
    await screen.findByTestId("preview-modal");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    expect(hud.getState().preview).toBeNull();
    expect(screen.getByTestId("sidebar-threads-page")).toBeTruthy();
    expect(hud.getState().railPage).not.toBeNull();

    // The same Escape pressed inside the page (its own key handler) also yields.
    act(() => hud.getState().setPreview({ kind: "task", taskId: 7, target: "task:7" }));
    await screen.findByTestId("preview-modal");
    fireEvent.keyDown(screen.getByTestId("sidebar-threads-search"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
    expect(screen.getByTestId("sidebar-threads-page")).toBeTruthy();

    // ⌘K over the page closes first.
    act(() => hud.getState().setCmdk(true));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(hud.getState().cmdk).toBe(false);
    expect(screen.getByTestId("sidebar-threads-page")).toBeTruthy();

    // A title popover over the page closes first.
    fireEvent.click(screen.getByTestId("chat-title-trigger"));
    const popover = await screen.findByTestId("scoped-thread-popover");
    fireEvent.keyDown(popover, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("scoped-thread-popover")).toBeNull());
    expect(screen.getByTestId("sidebar-threads-page")).toBeTruthy();

    // Nothing left over the page: Escape pops it, Full stays.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull(), { timeout: 1000 });
    expect(hud.getState().railPage).toBeNull();
    expect(hud.getState().form).toBe("full");
  });

  it("closes a preview modal over the narrow chat list overlay before the list", async () => {
    const width = window.innerWidth;
    window.innerWidth = 700;
    try {
      const mock = setupMockWithThreads();
      const hud = createHud({ form: "full", chatId: 1 });
      render(<App api={mock} hud={hud} />);
      await screen.findByTestId("chat-surface");
      act(() => hud.getState().setNarrowRailOpen(true));
      await screen.findByTestId("all-threads-1");
      act(() => hud.getState().setPreview({ kind: "task", taskId: 7, target: "task:7" }));
      await screen.findByTestId("preview-modal");

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("preview-modal")).toBeNull());
      expect(hud.getState().narrowRailOpen).toBe(true);

      fireEvent.keyDown(window, { key: "Escape" });
      expect(hud.getState().narrowRailOpen).toBe(false);
      expect(hud.getState().form).toBe("full");
    } finally {
      window.innerWidth = width;
    }
  });

  it("keeps the all-threads page, filter and selected thread across Full <-> Side and hide -> show; Home stays Home", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    // Home stays Home across Full -> Side -> Full and hide -> show.
    await screen.findByTestId("all-threads-1");
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    expect(hud.getState().form).toBe("side");
    await waitFor(() => expect(screen.queryByTestId("chat-rail")).toBeNull());
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    await screen.findByTestId("all-threads-1");
    expect(screen.queryByTestId("sidebar-threads-page")).toBeNull();
    expect(hud.getState().railPage).toBeNull();

    // Drill into ops-bot's all-threads page, filter it and pick a thread.
    fireEvent.click(screen.getByTestId("all-threads-1"));
    await screen.findByTestId("sidebar-threads-page");
    fireEvent.change(screen.getByTestId("sidebar-threads-search"), { target: { value: "Staging" } });
    const row = async (id: number) =>
      waitFor(() => {
        const el = screen.getByTestId("sidebar-threads-page").querySelector<HTMLButtonElement>(`button[data-thread-id="${id}"]`);
        expect(el).toBeTruthy();
        return el!;
      });
    fireEvent.click(await row(102));
    await waitFor(() => expect(hud.getState().threadId).toBe(102));

    const expectSamePage = async () => {
      const page = await screen.findByTestId("sidebar-threads-page");
      expect((screen.getByTestId("sidebar-threads-search") as HTMLInputElement).value).toBe("Staging");
      expect(screen.getByTestId("sidebar-root-page").hasAttribute("inert")).toBe(true);
      await waitFor(() => expect(page.textContent).not.toContain("Cloud billing Polar webhook retry"));
      expect((await row(102)).hasAttribute("data-selected")).toBe(true);
      expect(hud.getState().threadId).toBe(102);
    };

    // Full -> Side -> Full (⌘⇧B, the top-bar button).
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull());
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    expect(hud.getState().form).toBe("full");
    await expectSamePage();

    // Full -> hidden -> Full (⌘B).
    act(() => void executeChatCommand("toggle_chat_visibility", hud));
    expect(hud.getState().form).toBe("hidden");
    act(() => void executeChatCommand("toggle_chat_visibility", hud));
    expect(hud.getState().form).toBe("full");
    await expectSamePage();

    // Back returns to Home, which then also survives a switch.
    fireEvent.click(screen.getByTestId("sidebar-threads-back"));
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull(), { timeout: 1000 });
    expect(hud.getState().railPage).toBeNull();
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    act(() => void executeChatCommand("toggle_chat_layout", hud));
    await screen.findByTestId("all-threads-1");
    expect(screen.queryByTestId("sidebar-threads-page")).toBeNull();
  });

  it("keeps unread-first ordering without promoting selected read thread, separates unread dot from selection, and persists collapse", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    const sublayer = await screen.findByTestId("chat-threads-1");
    const buttons = () => [...sublayer.querySelectorAll<HTMLButtonElement>("button[data-thread-id]")];
    expect(buttons().map((b) => Number(b.dataset.threadId))).toEqual([101, 100, 102, 103]);

    // Select 3rd thread (read, id=102) -> stays in slot 3, wears data-selected, NO data-unread on dot!
    fireEvent.click(buttons()[2]);
    await waitFor(() => expect(hud.getState().threadId).toBe(102));
    expect(buttons().map((b) => Number(b.dataset.threadId))).toEqual([101, 100, 102, 103]);
    expect(buttons()[2].hasAttribute("data-selected")).toBe(true);
    expect(buttons()[2].querySelector("[data-unread]")).toBeNull();
    // Unread thread (id=101) keeps its unread dot
    expect(buttons()[0].querySelector("[data-unread]")).toBeTruthy();
    const rail = screen.getByTestId("chat-rail");
    expect(rail.querySelector('button[data-active-ancestor="true"]')).toBeTruthy();

    // Collapsing chat 1 persists in localStorage and marks collapsing wrapper inert immediately
    fireEvent.click(screen.getByTestId("chat-expand-1"));
    const collapseWrap = screen.queryByTestId("chat-threads-collapse-1");
    if (collapseWrap) {
      expect(collapseWrap.hasAttribute("inert")).toBe(true);
    }
    await waitFor(() => expect(screen.queryByTestId("chat-threads-1")).toBeNull(), { timeout: 1000 });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("axe.sidebar.expanded."));
    expect(keys.length).toBe(1);
    expect(JSON.parse(localStorage.getItem(keys[0]) ?? "{}")).toEqual({ "1": false });
  });

  it("supports keyboard resize on the sidebar separator with clamping and profile persistence", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    const resizer = await screen.findByTestId("chat-rail-resizer");
    expect(resizer.getAttribute("role")).toBe("separator");
    expect(resizer.getAttribute("aria-valuenow")).toBe(String(RAIL_WIDTH.default));

    // ArrowRight grows by 16px and persists to profile
    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(hud.getState().railWidth).toBe(RAIL_WIDTH.default + 16);
    await waitFor(() => expect(mock.profiles.profiles[0].client.railWidth).toBe(RAIL_WIDTH.default + 16));

    // Home clamps to min; End clamps to responsive max
    fireEvent.keyDown(resizer, { key: "Home" });
    expect(hud.getState().railWidth).toBe(RAIL_WIDTH.min);
    fireEvent.keyDown(resizer, { key: "End" });
    expect(hud.getState().railWidth).toBeLessThanOrEqual(RAIL_WIDTH.max);
    expect(hud.getState().railWidth).toBeGreaterThanOrEqual(RAIL_WIDTH.min);
  });

  it("animates bot section switches interruptibly and respects prefers-reduced-motion", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await screen.findByTestId("chat-threads-1");
    // Rapid toggle between bot 2 and bot 1 -> stays coherent, no stale expanded state
    const bot2Btn = screen.getByTestId("chat-rail").querySelector('button[data-chat-id="2"]') as HTMLButtonElement;
    const bot1Btn = screen.getByTestId("chat-rail").querySelector('button[data-chat-id="1"]') as HTMLButtonElement;
    fireEvent.click(bot2Btn);
    await waitFor(() => expect(hud.getState().chatId).toBe(2));
    // Bot 1's collapsing section is immediately inert (no hidden focus targets)
    const c1 = screen.queryByTestId("chat-threads-collapse-1");
    if (c1) expect(c1.hasAttribute("inert")).toBe(true);
    // Interrupt mid-collapse back to bot 1
    fireEvent.click(bot1Btn);
    await waitFor(() => expect(hud.getState().chatId).toBe(1));
    await waitFor(() => expect(screen.getByTestId("chat-threads-collapse-1").hasAttribute("data-expanded")).toBe(true));

    // Reduced motion collapses immediately without waiting for timeout
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    fireEvent.click(screen.getByTestId("chat-expand-1"));
    expect(screen.queryByTestId("chat-threads-1")).toBeNull();
  });

  it("preserves unread-first ordering, selection, and unread dots across live reorders and suppresses motion under reduced-motion", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await screen.findByTestId("chat-threads-1");
    const rail = screen.getByTestId("chat-rail");
    const chatIds = () =>
      [...rail.querySelectorAll<HTMLButtonElement>("button[data-chat-id]")].map((b) => Number(b.dataset.chatId));
    expect(chatIds()).toEqual([1, 2]);
    expect(rail.querySelector('button[data-chat-id="1"]')?.getAttribute("data-selected")).toBe("true");

    // Bot 2 receives a newer unread message -> moves to top while bot 1 stays selected with its expanded threads
    mock.chats = mock.chats.map((c) =>
      c.id === 2 ? { ...c, unread: 3, updated_at: "2026-12-18T11:00:00Z" } : c,
    );
    mock.emit({ type: "resync" });

    await waitFor(() => expect(chatIds()).toEqual([2, 1]));
    expect(hud.getState().chatId).toBe(1);
    expect(rail.querySelector('button[data-chat-id="1"]')?.getAttribute("data-selected")).toBe("true");
    expect(rail.querySelector('button[data-chat-id="2"]')?.getAttribute("data-unread")).toBe("true");
    expect(screen.getByTestId("chat-threads-1")).toBeTruthy();

    // Reduced motion: live reorder still updates truth immediately without invoking Element.prototype.animate
    const animateSpy = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }) as unknown as Animation);
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = animateSpy;
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    try {
      mock.chats = mock.chats.map((c) =>
        c.id === 1 ? { ...c, unread: 1, updated_at: "2026-12-18T12:00:00Z" } : c,
      );
      mock.emit({ type: "resync" });
      await waitFor(() => expect(chatIds()).toEqual([1, 2]));
      expect(animateSpy).not.toHaveBeenCalled();
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it("defers read-induced thread reorder while active in inline and full lists, keeping markRead and unread counters immediate", async () => {
    const mock = setupMockWithThreads();
    // Give threads 101 (unread, older than 100) and 104 (unread, older than all top-4 read threads) bot messages so ChatSurface fires markRead.
    mock.chats = mock.chats.map((c) => {
      if (c.id === 1) return { ...c, thread_summary: { total: 6, unread: 5, working: 0 } };
      if (c.id === 100) return { ...c, status: "idle" };
      if (c.id === 101) return { ...c, unread: 2, updated_at: "2026-12-15T09:00:00Z" };
      if (c.id === 104) return { ...c, unread: 3, updated_at: "2026-12-14T09:00:00Z" };
      return c;
    });
    for (const tid of [100, 101, 102, 103, 104, 105]) {
      mock.messages.set(tid, [
        {
          id: tid * 10,
          chat_id: tid,
          sender: "bot:ops-bot",
          kind: "text",
          text: `Bot update in thread ${tid}`,
          refs: [],
          attachments: [],
          reply_to: null,
          edit_of: null,
          cause: null,
          hops: 0,
          client: "",
          flags: {},
          at: "2026-12-18T09:00:00Z",
        },
      ]);
    }
    // Mirror server-side markRead clearing unread on subsequent pageChats fetches in this test.
    const origMarkRead = mock.markRead.bind(mock);
    mock.markRead = (chatId: number, seq: number) => {
      const target = mock.chats.find((c) => c.id === chatId);
      if (target && target.unread > 0) {
        const delta = target.unread;
        target.unread = 0;
        if (target.parent_chat_id) {
          const parent = mock.chats.find((c) => c.id === target.parent_chat_id);
          if (parent?.thread_summary) {
            parent.thread_summary = {
              ...parent.thread_summary,
              unread: Math.max(0, parent.thread_summary.unread - delta),
            };
          }
        }
      }
      return origMarkRead(chatId, seq);
    };
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    const sublayer = await screen.findByTestId("chat-threads-1");
    const inlineIds = () =>
      [...sublayer.querySelectorAll<HTMLButtonElement>("button[data-thread-id]")].map((b) => Number(b.dataset.threadId));
    // Initial inline order: unread 101 (Dec 15), unread 104 (Dec 14), then read 100 (Dec 18), read 102 (Dec 16)
    expect(inlineIds()).toEqual([101, 104, 100, 102]);

    // 1. Click unread thread 104 (at index 1, below unread 101) -> markRead fires immediately, unread dot clears immediately,
    //    row stays at index 1 (NOT pinned to top and NOT dropped out of K=4 limit!).
    fireEvent.click(sublayer.querySelector('button[data-thread-id="104"]') as HTMLButtonElement);
    await waitFor(() =>
      expect(mock.calls.some((c) => c.method === "markRead" && c.args[0] === 104)).toBe(true),
    );
    await waitFor(() =>
      expect(sublayer.querySelector('button[data-thread-id="104"]')?.hasAttribute("data-unread")).toBe(false),
    );
    expect(inlineIds()).toEqual([101, 104, 100, 102]);
    expect(sublayer.querySelector('button[data-thread-id="104"]')?.getAttribute("data-selected")).toBe("true");
    // Unread counter on parent chat updated immediately (5 -> 2)
    expect(screen.getByTestId("chat-rail").textContent).toContain("6 threads · 2 unread");

    // 2. Open full-sidebar thread page while 104 is still active -> retained position preserved there too!
    fireEvent.click(screen.getByTestId("all-threads-1"));
    const page = await screen.findByTestId("sidebar-threads-page");
    const pageIds = () =>
      [...page.querySelectorAll<HTMLButtonElement>("button[data-sidebar-thread-item]")].map((b) => Number(b.dataset.threadId));
    await waitFor(() => expect(pageIds().slice(0, 4)).toEqual([101, 104, 100, 102]));

    // 3. Filter in full list excludes non-matching active retained thread (no ghost row)
    fireEvent.change(screen.getByTestId("sidebar-threads-search"), { target: { value: "Polar" } });
    await waitFor(() => expect(pageIds()).toEqual([105]));
    fireEvent.change(screen.getByTestId("sidebar-threads-search"), { target: { value: "" } });
    await waitFor(() => expect(pageIds().slice(0, 4)).toEqual([101, 104, 100, 102]));

    // 4. Select the other unread thread 101 while 104 is active -> 104 releases to its read position (after 100, 102, 103),
    //    101 is marked read immediately AND stays at index 0!
    fireEvent.click(page.querySelector('button[data-thread-id="101"]') as HTMLButtonElement);
    await waitFor(() =>
      expect(mock.calls.some((c) => c.method === "markRead" && c.args[0] === 101)).toBe(true),
    );
    await waitFor(() =>
      expect(page.querySelector('button[data-thread-id="101"]')?.hasAttribute("data-unread")).toBe(false),
    );
    expect(pageIds()).toEqual([101, 100, 102, 103, 104, 105]);

    // 5. Return to inline list -> 101 is still retained at index 0; incoming unread on 103 moves 103 above 101
    //    while 101 stays in the unread band.
    fireEvent.click(screen.getByTestId("sidebar-threads-back"));
    await waitFor(() => expect(screen.queryByTestId("sidebar-threads-page")).toBeNull(), { timeout: 1000 });
    expect(inlineIds()).toEqual([101, 100, 102, 103]);

    mock.chats = mock.chats.map((c) =>
      c.id === 103 ? { ...c, unread: 1, updated_at: "2026-12-18T12:00:00Z" } : c,
    );
    mock.emit({ type: "resync" });
    await waitFor(() => expect(inlineIds()).toEqual([103, 101, 100, 102]));

    // 6. Select read thread 100 -> 101 releases and moves to its read position (after 100 and 102).
    fireEvent.click(sublayer.querySelector('button[data-thread-id="100"]') as HTMLButtonElement);
    await waitFor(() => expect(hud.getState().threadId).toBe(100));
    expect(inlineIds()).toEqual([103, 100, 102, 101]);

    // 7. Archiving an active retained thread removes it immediately without leaving a ghost row.
    fireEvent.click(sublayer.querySelector('button[data-thread-id="103"]') as HTMLButtonElement);
    await waitFor(() =>
      expect(sublayer.querySelector('button[data-thread-id="103"]')?.hasAttribute("data-unread")).toBe(false),
    );
    expect(inlineIds()[0]).toBe(103);
    mock.chats = mock.chats.map((c) =>
      c.id === 103 ? { ...c, archived_at: "2026-12-18T12:05:00Z" } : c,
    );
    mock.emit({ type: "resync" });
    await waitFor(() => expect(inlineIds()).not.toContain(103));

    // 8. Verify no retained presentation state is persisted to localStorage
    const retainedKeys = Object.keys(localStorage).filter((k) => k.toLowerCase().includes("retain"));
    expect(retainedKeys).toEqual([]);
  });
});
