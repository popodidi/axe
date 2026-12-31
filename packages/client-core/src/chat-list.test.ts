import type { BotSummary, Chat } from "@axe-os/api-types";
import { expect, test } from "vitest";
import { botInitials, botsInOrder, chatRailItems, chatSubtitle, newChatBots, railBot, rankInlineThreads, withBots } from "./chat-list";

const chat = (id: number, members: string[], updated_at: string, more: Partial<Chat> = {}) =>
  ({ id, kind: "direct", title: null, archived_at: null, members: members.map((principal) => ({ principal })), unread: 0, status: "idle", last_message: {}, updated_at, ...more }) as unknown as Chat;

test("unread first, then newest, then bots without a chat, then read-only chats", () => {
  const items = chatRailItems(
    [
      chat(1, ["owner", "bot:old"], "2026-01-01", { unread: 2 }),
      chat(2, ["owner", "bot:new"], "2026-01-03", { status: "working" }),
      chat(3, ["owner", "bot:mid"], "2026-01-02", { thread_summary: { total: 3, unread: 1, working: 0 } }),
      chat(4, ["bot:a", "bot:b"], "2026-01-04"),
      chat(5, ["owner", "bot:gone"], "2026-01-05", { archived_at: "2026-01-05" }),
    ],
    "owner",
    [{ name: "fresh", live_run: null } as BotSummary],
  );
  expect(items.map((i) => [i.label, i.readOnly ? "read-only" : chatSubtitle(i)])).toEqual([
    ["mid", "3 threads · 1 unread"],
    ["old", "Idle"],
    ["new", "Working…"],
    ["fresh", "Start a chat"],
    ["a ↔ b", "read-only"],
  ]);
});

test("at most four threads of the chat, none empty or archived", () => {
  const thread = (id: number, more: Partial<Chat> = {}) => chat(id, ["owner"], `2026-01-0${id}`, { kind: "thread", parent_chat_id: 1, ...more });
  const list = [thread(1, { unread: 1 }), thread(2), thread(3), thread(4), thread(5), thread(6, { archived_at: "x" }), thread(7, { last_message: null }), thread(8, { parent_chat_id: 9 })];
  expect(rankInlineThreads(list, 1).map((t) => t.id)).toEqual([1, 5, 4, 3]);
});

test("two letters for a tile", () => {
  expect(["ledger", "front-desk", "bot:axeOs", ""].map(botInitials)).toEqual(["LE", "FD", "AO", "?"]);
});

test("a paused bot says so, an archived one is left out, and every list keeps this order", () => {
  const chats = [
    chat(1, ["owner", "bot:old"], "2026-01-01"),
    chat(2, ["owner", "bot:new"], "2026-01-03", { status: "working" }),
    chat(3, ["owner", "bot:mid"], "2026-01-02", { thread_summary: { total: 3, unread: 1, working: 0 } } as Partial<Chat>),
    chat(4, ["owner", "bot:gone"], "2026-01-04"),
  ];
  const bot = (name: string, more: Partial<BotSummary> = {}) => ({ name, state: "active", archived: false, live_run: null, ...more }) as BotSummary;
  const bots = [bot("fresh", { state: "paused" }), bot("gone", { archived: true }), bot("mid", { state: "paused" }), bot("new", { state: "paused" }), bot("old", { state: "paused" })];
  const items = withBots(chatRailItems(chats, "owner", bots.slice(0, 1)), bots);
  expect(items.map((i) => [railBot(i), chatSubtitle(i)])).toEqual([
    ["mid", "3 threads · Paused"],
    ["new", "Working…"],
    ["old", "Paused"],
    ["fresh", "Paused"],
  ]);
  // What it still has unread stays in sight, as the badge counts it.
  expect(withBots(chatRailItems([{ ...chats[3]!, unread: 2 }], "owner"), bots).map(railBot)).toEqual(["gone"]);
  expect(botsInOrder(bots, chats, "owner").map((b) => b.name)).toEqual(["mid", "new", "old", "fresh"]);
  expect(withBots(chatRailItems(chats, "owner", bots.slice(0, 1)), undefined)).toHaveLength(5);
});

test("New chat: bots without a chat first, then the chat list's order, narrowed by name", () => {
  const chats = [
    chat(1, ["owner", "bot:old"], "2026-01-01"),
    chat(2, ["owner", "bot:new"], "2026-01-03"),
    chat(3, ["owner", "bot:unread"], "2026-01-02", { unread: 1 }),
    chat(4, ["bot:zed", "bot:old"], "2026-01-04"),
    chat(5, ["owner", "bot:again"], "2026-01-05", { archived_at: "2026-01-05" }),
  ];
  const bot = (name: string, more: Partial<BotSummary> = {}) => ({ name, state: "active", archived: false, live_run: null, ...more }) as BotSummary;
  const bots = [bot("old"), bot("zed", { state: "paused" }), bot("new"), bot("gone", { archived: true }), bot("again"), bot("unread")];
  expect(newChatBots(bots, chats, "owner")).toEqual([
    { name: "zed", chatId: null, paused: true },
    { name: "again", chatId: null, paused: false },
    { name: "unread", chatId: 3, paused: false },
    { name: "new", chatId: 2, paused: false },
    { name: "old", chatId: 1, paused: false },
  ]);
  expect(newChatBots(bots, chats, "owner", " E").map((b) => b.name)).toEqual(["zed", "unread", "new"]);
  expect(newChatBots(bots, chats, "owner", "gone")).toEqual([]);
});
