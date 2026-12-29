import type { BotSummary, Chat } from "@axe-os/api-types";
import { expect, test } from "vitest";
import { botInitials, chatRailItems, chatSubtitle, rankInlineThreads } from "./chat-list";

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
