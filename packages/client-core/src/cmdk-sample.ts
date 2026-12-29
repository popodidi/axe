/**
 * For tests only: one made-up set of data, the words typed into a search, and
 * the rows they find in order. Desktop's ⌘K and the phone's search both run it.
 */
import type { BotSummary, Chat, SearchItem } from "@axe-os/api-types";

const T0 = Date.parse("2026-12-28T09:41:00Z");
const at = (minutesAgo: number) => new Date(T0 - minutesAgo * 60_000).toISOString();
const person = (principal: string) => ({ principal, role: "member", joined_at: at(9999), last_read_seq: 0 });
const chat = (id: number, title: string, who: string[], minutesAgo: number, more = {}) =>
  ({
    id,
    kind: "direct",
    title,
    created_by: "owner",
    policy: { bot_wake: "all" },
    archived_at: null,
    created_at: at(9999),
    updated_at: at(minutesAgo),
    members: who.map(person),
    unread: 0,
    last_message: 1,
    status: "idle",
    parent_chat_id: null,
    root_message_id: null,
    ...more,
  }) as unknown as Chat;
const thread = (id: number, title: string, parent: number, bot: string, minutesAgo: number, more = {}) => chat(id, title, ["owner", `bot:${bot}`], minutesAgo, { kind: "thread", parent_chat_id: parent, root_message_id: id * 10, ...more });

const item = (kind: SearchItem["kind"], id: string, title: string, subtitle: string, minutesAgo: number): SearchItem =>
  ({ ref: `${kind}:${id}`, kind, id, title, subtitle, path_or_id: id, owner: "bot:harbor", archived: false, updated_at: at(minutesAgo) }) as SearchItem;

export const SAMPLE_SHA = "a1".repeat(32);

export const sample = {
  now: T0,
  chats: [
    chat(1, "ledger", ["owner", "bot:ledger"], 46, { unread: 1 }),
    chat(2, "harbor", ["owner", "bot:harbor"], 17, { status: "working" }),
    chat(4, "harbor, calendar-sync", ["bot:harbor", "bot:calendar-sync"], 2),
    thread(21, "Slow checkout on Saturday", 2, "harbor", 6),
    thread(22, "Calendar **sync** bug", 2, "harbor", 64),
    thread(23, "Calendar feed", 2, "harbor", 90, { archived_at: at(80) }),
    // Opened and never written in: not a thread yet.
    thread(24, "Calendar, empty", 2, "harbor", 1, { last_message: null }),
  ],
  bots: ["ledger", "harbor", "calendar-sync", "front-desk"].map((name) => ({ name, agent: "claude", state: "active", archived: false, live_run: null }) as unknown as BotSummary),
  items: [
    item("task", "418", "Speed up the booking calendar", "#418 · in_progress", 6),
    item("task", "421", "Calendar sync drops the last day", "#421 · pending", 70),
    item("task", "4180", "Write to the schools", "#4180 · done", 900),
    item("doc", "guides/calendar", "How the calendar works", "", 4000),
    item("blob", SAMPLE_SHA, "calendar-before.png", "image/png · 212 KB", 4100),
  ],
};

/** `typed` as a person types it: a known prefix becomes the filter. `finds`: the ids of the rows. */
export const sampleSearches: { typed: string; finds: string[] }[] = [
  // Chats by last activity, a bot with no chat, then what one can only read.
  { typed: "", finds: ["t21", "c2", "c1", "t22", "bcalendar-sync", "bfront-desk", "c4"] },
  { typed: "calendar", finds: ["t22", "bcalendar-sync", "r-task%3A418", "r-task%3A421", "r-doc%3Aguides%2Fcalendar", `r-blob%3A${SAMPLE_SHA}`, "c4"] },
  { typed: "CHECKOUT", finds: ["t21"] },
  { typed: "#418", finds: ["r-task%3A418", "r-task%3A4180"] },
  { typed: "task:", finds: ["r-task%3A418", "r-task%3A421", "r-task%3A4180"] },
  { typed: "tasks: sync", finds: ["r-task%3A421"] },
  { typed: "thread:calendar", finds: ["t22"] },
  { typed: "bots:calendar", finds: ["bcalendar-sync", "c4"] },
  { typed: "doc:calendar", finds: ["r-doc%3Aguides%2Fcalendar"] },
  { typed: "Blob: before", finds: [`r-blob%3A${SAMPLE_SHA}`] },
  // An overview comes first.
  { typed: "fleet", finds: ["open-fleet-view"] },
  { typed: "runs", finds: ["open-runs-view"] },
  { typed: "tasks", finds: ["open-tasks-view"] },
  { typed: "Widget: machines", finds: ["open-fleet-view"] },
  { typed: "error: timeout", finds: [] },
  { typed: "status.example.com/today", finds: ["open-browser-url"] },
];
