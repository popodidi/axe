// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Chat } from "../shared/api-types";
import { MockApi } from "../test/mock-api";
import { App } from "./app";
import { botInitials } from "./components/bot-monogram";
import { chatSubtitle, INLINE_THREAD_LIMIT, rankInlineThreads } from "./components/chat-rail";
import { createHud } from "./hud-store";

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

describe("rankInlineThreads (bounded K=4 sublayer)", () => {
  it("caps at K=4, pins active old thread at slot 1 even if beyond first page, and ranks working/unread ahead of idle", () => {
    const oldActive = makeChat(99, {
      kind: "thread",
      parent_chat_id: 1,
      title: "Cloud billing Polar webhook retry",
      updated_at: "2026-11-20T00:00:00Z",
      last_message: 990,
      thread_summary: null,
    });
    const threads: Chat[] = [
      makeChat(10, { kind: "thread", parent_chat_id: 1, title: "Idle newest", updated_at: "2026-12-18T09:05:00Z", thread_summary: null }),
      makeChat(11, { kind: "thread", parent_chat_id: 1, title: "Working thread", status: "working", updated_at: "2026-12-18T08:00:00Z", thread_summary: null }),
      makeChat(12, { kind: "thread", parent_chat_id: 1, title: "Unread thread", unread: 2, updated_at: "2026-12-18T08:30:00Z", thread_summary: null }),
      makeChat(13, { kind: "thread", parent_chat_id: 1, title: "Idle second", updated_at: "2026-12-18T09:01:00Z", thread_summary: null }),
      makeChat(14, { kind: "thread", parent_chat_id: 1, title: "Empty draft", last_message: null, updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
      makeChat(15, { kind: "thread", parent_chat_id: 1, title: "Archived thread", archived_at: "2026-12-18T09:10:00Z", updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
      makeChat(16, { kind: "thread", parent_chat_id: 2, title: "Other parent thread", updated_at: "2026-12-18T09:10:00Z", thread_summary: null }),
    ];

    const ranked = rankInlineThreads(threads, 1, oldActive, INLINE_THREAD_LIMIT);
    expect(ranked.map((t) => t.id)).toEqual([99, 12, 11, 10]);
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

describe("Desktop chat navigation, shell controls, and popovers", () => {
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
      thread_summary: { total: 0, unread: 0, working: 0 },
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
    mock.chats = [ops, eng, ...threads, archivedThread];
    mock.messages.set(1, []);
    mock.messages.set(2, []);
    for (const t of [...threads, archivedThread]) mock.messages.set(t.id, []);
    return mock;
  }

  it("places layout controls in outer TitleBar only and keeps inner chat header conversation-only", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await waitFor(() => expect(screen.getByTestId("chat-surface")).toBeTruthy());

    // Outer TitleBar owns Sidebar toggle, Dock, Full/Restore, and Collapse
    const titleBar = screen.getByTestId("title-bar");
    expect(titleBar.querySelector('[data-testid="chat-list-toggle"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-dock"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-full"]')).toBeTruthy();
    expect(titleBar.querySelector('[data-testid="chrome-collapse"]')).toBeTruthy();

    // Inner ChatSurface has ZERO layout buttons
    const surface = screen.getByTestId("chat-surface");
    expect(surface.querySelector('[data-testid="companion-dock"]')).toBeNull();
    expect(surface.querySelector('[data-companion-action]')).toBeNull();
  });

  it("opens local chat switcher in Focus mode (not ⌘K) and scoped thread popover in Full mode (Option T1)", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "focus", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    await waitFor(() => expect(screen.getByTestId("chat-title-trigger")).toBeTruthy());

    // Focus mode -> local chat switcher with Global search… ⌘K footer
    fireEvent.click(screen.getByTestId("chat-title-trigger"));
    expect(screen.getByTestId("local-chat-switcher")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();

    // Escape closes local popover without collapsing Focus to Pill
    fireEvent.keyDown(screen.getByTestId("local-chat-switcher"), { key: "Escape" });
    expect(screen.queryByTestId("local-chat-switcher")).toBeNull();
    expect(hud.getState().form).toBe("focus");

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

  it("shows bounded K=4 inline threads, enforces single raised pill rule, and persists collapse per profile", async () => {
    const mock = setupMockWithThreads();
    const hud = createHud({ form: "full", chatId: 1 });
    render(<App api={mock} hud={hud} />);

    const sublayer = await screen.findByTestId("chat-threads-1");
    expect(sublayer.querySelectorAll("button[data-thread-id]").length).toBe(4);
    expect(screen.getByTestId("all-threads-1").textContent).toContain("All 6 threads");

    // Selecting a child thread gives it data-selected and switches parent to data-active-ancestor
    const firstThreadBtn = sublayer.querySelector("button[data-thread-id]") as HTMLButtonElement;
    fireEvent.click(firstThreadBtn);
    await waitFor(() => expect(hud.getState().threadId).toBe(100));
    expect(firstThreadBtn.hasAttribute("data-selected")).toBe(true);
    const rail = screen.getByTestId("chat-rail");
    expect(rail.querySelector('button[data-active-ancestor="true"]')).toBeTruthy();

    // Collapsing chat 1 persists in localStorage
    fireEvent.click(screen.getByTestId("chat-expand-1"));
    expect(screen.queryByTestId("chat-threads-1")).toBeNull();
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("axe.sidebar.expanded."));
    expect(keys.length).toBe(1);
    expect(JSON.parse(localStorage.getItem(keys[0]) ?? "{}")).toEqual({ "1": false });
  });
});
