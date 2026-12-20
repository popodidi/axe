import type { ChannelBadge } from "./channels";
import type { Run } from "./model";
import { labelsOf } from "./scope";
// Read shapes of the axe bot API (crates/axe-core/src/bot.rs). Message text is never
// read: wakes come back redacted and `activity` is metadata only.
export type BotSummary = {
  name: string;
  /** What the bot works on (`bots.labels`); absent from older servers. */
  labels?: string[];
  agent: string;
  state: string;
  /** Paused by repeated failures: needs the owner. */
  attention: boolean;
  failures: number;
  live_run: number | null;
  next_wake: string | null;
  /** Wakes held by the bot's limited primary runtime (`runtime::wake_hold`); absent from older servers. */
  wake_hold?: WakeHold | null;
  queued: number;
  last_run_end: string | null;
  /** The bot's Telegram channel for the list badge; absent from older servers. */
  telegram?: ChannelBadge;
  /** Archived (task 3032): hidden from lists unless asked; absent from older servers. */
  archived?: boolean;
  archived_at?: string | null;
  /** The node it lives on (`node:<id>`, task 3574; the list shows it, task 3644); absent from servers before v45. */
  node?: string;
  /** Its owner-approved nodes in order (`node:<id>`, v60), the first preferred; absent from older servers. */
  allowed_nodes?: string[];
};
export type Bot = BotSummary & {
  id: number;
  identity: string;
  conduct: string;
  notes: string;
  nudge_after_seconds: number;
  session_agent: string | null;
  session_id: string | null;
  resume_count: number;
  created_at: string;
  updated_at: string;
};
export type Wake = {
  id: number;
  kind: string;
  body: string;
  due_at: string;
  created_at: string;
  actor: string;
  run_id: number | null;
  delivered_via: string | null;
  redelivered: boolean;
  /** Redacted (`server.rs` `redact`): `text` is a button press's data only. */
  message?: {
    id: number;
    kind: string;
    at: string;
    text?: string;
    reply_to?: number | null;
    /** An `axe_chat` message's chat and sender; none for Telegram. */
    chat?: number;
    sender?: string;
  } | null;
  /** Its context key (`background`, `telegram:<chat>`, `axe_chat:<chat>`); absent from older servers. */
  context?: string;
  /** Where an operator wake came from (`axe_control_plane`: the portal). */
  client?: string;
};
/** A bot's context (`GET /api/bots/<name>/contexts`). */
export type BotContext = {
  context_key: string;
  channel: string;
  /** Its name for people; absent from older servers. */
  label?: string;
  home?: boolean;
  /** The node its stored session lives on (`node:<id>`); absent before v61 servers. */
  session_node?: string;
  /** The node of its latest run (`node:<id>`); absent before v61 servers. */
  last_node?: string;
};
export type BotEvent = {
  id: number;
  at: string;
  actor: string;
  session: string | null;
  kind: string;
  body: string;
};
export type BotSchedule = {
  id: number;
  name: string;
  cron: string;
  timezone: string;
  objective: string;
  enabled: boolean;
  next_at: string;
  last_fired_at: string | null;
};
export type BotRun = {
  id: number;
  bot: string;
  agent: string;
  mode: string;
  session_id: string | null;
  claim: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  stop_reason: string | null;
  log_path: string;
  current_activity: string | null;
  last_activity_at: string | null;
  live: boolean;
  /** Its context key; absent from older servers. */
  context?: string;
};
export type MessageMeta = {
  id: number;
  direction: "in" | "out";
  kind: string;
  reply_to: number | null;
  edit_of: number | null;
  attachments: number;
  at: string;
};
export type TaskAction = {
  task_id: number;
  at: string;
  actor: string;
  kind: string;
};
export type Activity = { messages: MessageMeta[]; task_actions: TaskAction[] };
/** Slot use the dispatcher reports in `/api/admission` (axe `pools`). */
export type Slots = { used: number; total: number | null; configured?: number | null };
export type Admission = {
  admitting: boolean | null;
  bots_admitting?: boolean | null;
  bots_reason?: string | null;
  pools?: { tasks: Slots; bots: Slots };
};
/** `used/total`, with `?` when the dispatcher could not count active bots. */
export const slots = (s: Slots) => `${s.used}/${s.total ?? "?"}`;
/** Bot and task slot summary for the Bots view; null from an older dispatcher. */
export function poolSummary(a: Admission | null) {
  const p = a?.pools;
  if (!p) return null;
  const auto = p.bots.configured == null ? " (one per active bot)" : "";
  return `Bot slots ${slots(p.bots)}${auto} · Task slots ${slots(p.tasks)}`;
}
/** Why new bot runs are held (the resource floor), or null when they start. */
/** Why a bot's wakes wait: `until` null is no end (out of credit). */
export type WakeHold = { until: string | null; why: string };
/** The wake a hold delays: due before the hold ends, so it waits (task 3126). */
export function heldWake(b: Pick<BotSummary, "next_wake" | "wake_hold">): WakeHold | null {
  const h = b.wake_hold;
  if (!h || !b.next_wake) return null;
  return !h.until || Date.parse(b.next_wake) < Date.parse(h.until) ? h : null;
}
export function botHold(a: Admission | null) {
  return a?.bots_admitting === false ? a.bots_reason || "unknown" : null;
}
/** Every read is the latest this many records (the server cap). */
export const BOT_READ_LIMIT = 1000;
// The board is first: what the owner should see about the bot
// (crates/axe-core/src/board.rs), the same model a Telegram pin renders.
export const botTabs = ["board", "profile", "wakes", "runs", "events", "stats", "settings"];
export function botStatus(b: Pick<BotSummary, "state" | "attention" | "archived">) {
  if (b.archived) return "Archived";
  return b.attention ? "Needs attention" : b.state === "paused" ? "Paused" : "Active";
}
/** The bots a list shows: archived ones only when asked (task 3032). */
export function visibleBots<T extends Pick<BotSummary, "archived">>(bots: T[], archived: boolean) {
  return bots.filter((b) => archived || !b.archived);
}
/** What `POST /api/bots/<name>/archive` or `/unarchive` turned off or back on (`bot_archive::Change`). */
export type ArchiveChange = {
  bot: string;
  state: string;
  live_run?: number;
  wakes: number;
  schedules: string[];
  services: string[];
  telegram?: string;
  /** The bot its open work went to (`axe bot archive --transfer-to`). */
  transfer_to?: string;
};
/** One line on what an archive or unarchive did, for the settings card. */
export function archiveSummary(action: "archive" | "unarchive", c: ArchiveChange) {
  const parts: string[] = [];
  const list = (l: string[]) => l.join(", ");
  if (action === "archive") {
    if (c.transfer_to) parts.push(`open work given to ${c.transfer_to}`);
    if (c.live_run) parts.push(`live run #${c.live_run} stopped`);
    if (c.wakes) parts.push(`${c.wakes} queued wake${c.wakes === 1 ? "" : "s"} cancelled`);
    if (c.schedules.length) parts.push(`schedules paused: ${list(c.schedules)}`);
    if (c.telegram) parts.push("Telegram disabled");
    return `Archived${parts.length ? ": " + parts.join("; ") : ""}.`;
  }
  parts.push(c.state === "active" ? "active again" : "still paused");
  if (c.schedules.length) parts.push(`schedules resumed: ${list(c.schedules)}`);
  if (c.services.length) parts.push(`services started: ${list(c.services)}`);
  if (c.telegram) parts.push("Telegram back on");
  return `Unarchived: ${parts.join("; ")}.`;
}
/** A bot's labels. */
export const botLabels = (b: Pick<BotSummary, "labels">) => labelsOf(b.labels);
/** A bot run in the task-run shape, so `RunList` renders it unchanged. */
export function asRun(r: BotRun): Run {
  return {
    id: r.id,
    task_id: 0,
    agent: r.agent,
    mode: r.mode,
    started_at: r.started_at,
    ended_at: r.ended_at,
    exit_code: r.exit_code,
    current_activity:
      r.current_activity ?? (r.ended_at && r.stop_reason ? `Ended: ${r.stop_reason}` : null),
    last_activity_at: r.last_activity_at,
    log_path: r.log_path,
    session_id: r.session_id,
  };
}
/** Diff bodies of identity, conduct and notes edits, newest first. */
export function profileHistory(events: BotEvent[], field: string) {
  return events
    .filter((e) => e.kind === field)
    .slice()
    .reverse();
}
