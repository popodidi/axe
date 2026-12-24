/**
 * Settings → Profile → Notification Rules as a model of the owner's
 * subscriptions on the server (`GET /api/subscriptions`, store doc
 * harvis/docs/decisions/axe-desktop-notifications-design.md §3): the
 * rules the section edits (all chats, per bot, bot-to-bot chats,
 * escalations, done tasks, new tasks, service and routine failures) read out
 * of the list, and the request bodies that change them. Anything else the
 * owner subscribed to (a label, one task, one service) is listed as is.
 */
import type { NotificationSink, Subscription } from "./api-types";

/** How a chat rule notifies: every bot message, only mentions, or never. */
export type ChatLevel = "all" | "mentions" | "mute";

/** The target of one rule, as `POST` and `DELETE /api/subscriptions` take it. */
export type RuleTarget = { all: true } | { chat: string } | { bot: string } | { service: "*" } | { routine: "*" };
export type RuleBody = RuleTarget & { wake: string[] };

export type Rules = {
  /** `chat *`; null: no rule (chats do not notify). */
  chats: ChatLevel | null;
  /** Bot-to-bot chats the owner only reads (`observed` on `chat *`). */
  observed: boolean;
  /** Per-bot overrides (`bot <name>`). */
  bots: Record<string, ChatLevel>;
  escalations: boolean;
  /** Every done task (noisy, off by default). */
  doneTasks: boolean;
  /** Every new task (noisy, off by default). */
  newTasks: boolean;
  services: boolean;
  routines: boolean;
  /** Every other subscription, shown read-only. */
  other: Subscription[];
};

export const SERVICE_FAILURES = ["failed", "crash_loop"];
export const ROUTINE_FAILURES = ["failed"];

const levelOf = (wake: string[]): ChatLevel => (wake.includes("message") ? "all" : wake.includes("mention") ? "mentions" : "mute");
export const chatWake = (l: ChatLevel, observed = false): string[] => [
  ...(l === "all" ? ["message", "mention"] : l === "mentions" ? ["mention"] : []),
  ...(observed ? ["observed"] : []),
];

export function rulesOf(subs: Subscription[]): Rules {
  const r: Rules = { chats: null, observed: false, bots: {}, escalations: false, doneTasks: false, newTasks: false, services: false, routines: false, other: [] };
  for (const s of subs) {
    const k = `${s.target_kind}:${s.target_id}`;
    if (k === "chat:*") {
      r.chats = levelOf(s.wake);
      r.observed = s.wake.includes("observed");
    } else if (s.target_kind === "bot") r.bots[s.target_id] = levelOf(s.wake);
    else if (k === "all:*") {
      r.escalations = s.wake.includes("escalated");
      r.doneTasks = s.wake.includes("done");
      r.newTasks = s.wake.includes("new");
    } else if (k === "service:*" && s.wake.some((w) => SERVICE_FAILURES.includes(w))) r.services = true;
    else if (k === "routine:*" && s.wake.includes("failed")) r.routines = true;
    else r.other.push(s);
  }
  return r;
}

/** The `<kind> *` rule with some events switched, its other events kept (the CLI can set more than the section shows); empty removes it. */
export function workWake(subs: Subscription[], kind: "all" | "service" | "routine", events: string[], on: boolean): string[] {
  const rest = (subs.find((s) => s.target_kind === kind && s.target_id === "*")?.wake ?? []).filter((w) => !events.includes(w));
  return on ? [...rest, ...events] : rest;
}

/** What the section's controls show, each by the name remote control has for it (`settings.rules.<name>`). */
export type RuleSettings = {
  chats: ChatLevel;
  botChats: boolean;
  /** Every bot of the server; `default`: as `chats`. */
  bots: Record<string, ChatLevel | "default">;
  escalations: boolean;
  doneTasks: boolean;
  newTasks: boolean;
  serviceFailures: boolean;
  routineFailures: boolean;
  /** Delivery in Axe. */
  axe: boolean;
  /** The Telegram fallback, the bot it sends through (null: no bot yet) and its delay in seconds. */
  telegram: boolean;
  telegramBot: string | null;
  telegramDelay: number;
};

/** The owner's rules as the server has them; `bots`: the names in the section's order. */
export type RuleData = { subscriptions: Subscription[]; sinks: NotificationSink[]; bots: string[] };

export function ruleSettings({ subscriptions, sinks, bots }: RuleData): RuleSettings {
  const r = rulesOf(subscriptions);
  const telegram = sinkOf(sinks, "telegram");
  return {
    chats: r.chats ?? "mute",
    botChats: r.observed,
    bots: Object.fromEntries(bots.map((b) => [b, r.bots[b] ?? "default"])),
    escalations: r.escalations,
    doneTasks: r.doneTasks,
    newTasks: r.newTasks,
    serviceFailures: r.services,
    routineFailures: r.routines,
    axe: sinkOf(sinks, "desktop")?.enabled ?? true,
    telegram: telegram?.enabled ?? false,
    telegramBot: telegram?.config.bot ?? bots[0] ?? null,
    telegramDelay: telegram?.config.delay_seconds ?? 300,
  };
}

/** One line for a rule the section does not edit. */
export function ruleText(s: Subscription): string {
  const what = s.target_kind === "all" ? "Every task" : `${s.target_kind} ${s.target_id}`;
  return `${what}: ${s.wake.length ? s.wake.join(", ") : "muted"}`;
}

/** Telegram fallback delays offered (seconds). */
export const DELAYS: [number, string][] = [
  [0, "At once"],
  [300, "After 5 min unread"],
  [900, "After 15 min unread"],
  [3600, "After 1 h unread"],
];

export const sinkOf = (sinks: NotificationSink[], s: NotificationSink["sink"]) => sinks.find((x) => x.sink === s);

/** Mute This Mac: an hour, or until 08:00 tomorrow (local time). */
export function muteUntil(how: "hour" | "tomorrow", now: number): number {
  if (how === "hour") return now + 3600_000;
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(8, 0, 0, 0);
  return d.getTime();
}
