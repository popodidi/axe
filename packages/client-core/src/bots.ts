/**
 * Bots as every client's management view shows them: a bot's state in words,
 * the wake a limited runtime holds, and what archiving, moving or
 * disconnecting one says before and after.
 */
import type { BotSummary, TaskSummary } from "@axe-os/api-types";
import type { RunsListItem } from "@axe-os/data-hub";
import type { Ask } from "./ask";
import { ago } from "./chat-list";
import { nodeStatus, platform, type NodeView } from "./fleet-nodes";
import type { RuntimesView } from "./runtimes";

/** Why a bot's wakes wait: `until` null is no end (out of credit). */
export type WakeHold = { until: string | null; why: string };
/** The wake a hold delays: due before the hold ends, so it waits. */
export function heldWake(b: { next_wake: string | null; wake_hold?: WakeHold | null }): WakeHold | null {
  const h = b.wake_hold;
  if (!h || !b.next_wake) return null;
  return !h.until || Date.parse(b.next_wake) < Date.parse(h.until) ? h : null;
}
/** A bot's state in words. */
export function botStatus(b: { state: string; attention: boolean; archived?: boolean }) {
  if (b.archived) return "Archived";
  return b.attention ? "Needs attention" : b.state === "paused" ? "Paused" : "Active";
}
/** The bots a list shows: archived ones only when asked. */
export function visibleBots<T extends { archived?: boolean }>(bots: T[], archived: boolean) {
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

/** What archiving asks first; the client ends the last sentence with how to hand its open work over. */
export const archiveAsk = (name: string): Ask => ({
  title: `Archive ${name}?`,
  description:
    "Stops its live run, cancels queued wakes, pauses it and its schedules and its Telegram channel, and hides it from lists. Nothing is deleted; Unarchive turns it back on. Refused while it owns open work (tasks, goals, routines, services, tunnels): give that to another bot first",
  confirm: `Archive ${name}`,
});

/** What disconnecting its Telegram bot does. */
export const DISCONNECT_NOTE = "Stops the poller and deletes the token and chats; message history stays.";

/** What resetting the Telegram owner asks first. */
export const resetOwnerAsk: Ask = {
  title: "Reset owner?",
  description: "Bots stop taking this account's messages as the owner's until someone pairs again.",
  confirm: "Reset owner",
};

/** What another runtime does to its session. */
export const RUNTIME_CHANGE_NOTE = "Changing the runtime starts a fresh session; notes and history stay.";

/** A node as a choice of where a bot lives: `cloud (active · linux/amd64)`. */
export function nodeChoice(n: NodeView): { value: string; label: string } {
  const p = platform(n);
  return { value: n.name, label: `${n.name} (${nodeStatus(n).word.toLowerCase()}${p ? ` · ${p}` : ""})` };
}

/** The runtime `agent` (a name or a harness) means on a node, from that node's runtimes. */
function runtimeOn(agent: string, v: RuntimesView) {
  const list = (v.runtimes ?? []).filter((r) => !r.pending);
  const r = list.find((x) => x.name === agent) ?? list.find((x) => x.harness === agent || x.harness.startsWith(`${agent}-`));
  return r ? { name: r.display_name ?? r.name, ok: r.state === "ok", state: r.state.replace(/_/g, " ") } : null;
}

/** What a move to `target` meets there: `view` is that node's runtimes, undefined while read, null when it told none. */
export function moveCheck(agent: string, target: string, view: RuntimesView | null | undefined): { check: "pending" | "ok" | "bad"; text: string } {
  if (view === undefined) return { check: "pending", text: `checking ${agent} on ${target}…` };
  if (!view) return { check: "bad", text: `${target} has not reported its runtimes; checked when it does` };
  const r = runtimeOn(agent, view);
  if (!r) return { check: "bad", text: `no ${agent} runtime on ${target}; add one there first (the move is refused without it)` };
  return r.ok ? { check: "ok", text: `${r.name} ready on ${target}` } : { check: "bad", text: `${r.name} is ${r.state} on ${target}` };
}

/** Why a moved bot would wait on `to`; null when it starts there at once. */
export function moveWait(to: NodeView | undefined): string | null {
  if (to && !to.connected) return `${to.name} is offline: the bot waits there until it connects.`;
  return to?.state === "draining" ? `${to.name} is draining: the bot waits there until it is undrained.` : null;
}

/** What a move does to the bot. */
export const moveNotes = (from: string, target: string): string[] => [
  `Its session resets; a fresh workspace is built on ${target}. Notes and history stay.`,
  `Its services and tunnels on ${from} stop and start again on ${target}.`,
];

// ---- what a bot does now -------------------------------------------------------

/** Something a bot has running: a run of its own, or of a task it owns. */
export type LiveRun = { id: number; kind: "chat" | "telegram" | "background" | "task" | "run"; task?: number; since: string };

/** What `bot` has running, the longest first; `tasks`: at least the ones that run now. */
export function liveRuns(bot: string, runs: readonly RunsListItem[], tasks: readonly TaskSummary[]): LiveRun[] {
  const own = new Set(tasks.filter((t) => t.owner === `bot:${bot}`).map((t) => t.id));
  const out: LiveRun[] = [];
  for (const r of runs) {
    if (!r.live) continue;
    if (r.source === "task") {
      if (own.has(r.task_id)) out.push({ id: r.id, kind: "task", task: r.task_id, since: r.started_at });
    } else if (r.bot === bot) {
      const c = r.context ?? "";
      out.push({ id: r.id, kind: c.startsWith("axe_chat:") ? "chat" : c.startsWith("telegram:") ? "telegram" : c === "background" ? "background" : "run", since: r.started_at });
    }
  }
  return out.sort((a, b) => a.since.localeCompare(b.since));
}

const DOING: Record<LiveRun["kind"], string> = {
  chat: "Working in a chat",
  telegram: "Working in Telegram",
  background: "Working in the background",
  task: "Working on a task",
  run: "Working",
};
const minutes = (since: string, now: number) => {
  const t = ago(since, now);
  return t === "now" || !t ? "" : t;
};

export type BotNow = { state: "working" | "waiting" | "paused" | "archived" | "idle"; text: string; /** For how long it has been at it. */ since: string | null };

/** What a bot does now, in a few words; `when` writes a time. */
export function botNow(b: BotSummary, runs: readonly LiveRun[], when: (at: number) => string, now = Date.now()): BotNow {
  const say = (state: BotNow["state"], text: string, since: string | null = null): BotNow => ({ state, text, since });
  if (b.archived) return say("archived", b.archived_at ? `Archived ${when(Date.parse(b.archived_at) / 1000)}` : "Archived");
  if (runs.length > 0) {
    const what = runs.length === 1 ? DOING[runs[0]!.kind] : `Working on ${runs.length} things`;
    // A paused bot starts nothing, and a task it owns may still run.
    return say("working", b.state === "paused" ? `Paused · ${what.toLowerCase()}` : what, minutes(runs[0]!.since, now) || null);
  }
  if (b.live_run !== null) return say("working", "Working");
  if (b.state === "paused") return say("paused", b.attention ? "Paused after its runs failed" : "Paused");
  const held = heldWake({ next_wake: b.next_wake ?? null, wake_hold: b.wake_hold });
  if (held) return say("waiting", `Waits for its runtime${held.until ? `, ${when(Date.parse(held.until) / 1000)}` : ""}`);
  if (b.queued && (!b.next_wake || Date.parse(b.next_wake) <= now)) return say("waiting", "Waiting to start");
  return say("idle", "Idle");
}

/** `its run in a chat (6m)`: one thing that would stop. */
const stops = (r: LiveRun, now: number) => {
  const t = minutes(r.since, now);
  const where = { chat: "its run in a chat", telegram: "its run in Telegram", background: "its background run", task: "", run: "its run" }[r.kind];
  return t ? `${where} (${t})` : where;
};
const listed = (all: string[]) => (all.length < 2 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`);
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
/** What ends when a bot is stopped, and what goes on. */
function ending(b: BotSummary, runs: readonly LiveRun[], now: number) {
  const own = runs.filter((r) => r.kind !== "task");
  const tasks = runs.filter((r) => r.kind === "task" && r.task !== undefined).map((r) => `#${r.task}`);
  return {
    ends: own.length > 0 ? listed(own.map((r) => stops(r, now))) : b.live_run !== null ? "its run" : "",
    goesOn: tasks.length > 0 ? ` Its running ${tasks.length === 1 ? "task" : "tasks"} ${listed(tasks)} ${tasks.length === 1 ? "goes" : "go"} on.` : "",
  };
}

export function stopAsk(b: BotSummary, runs: readonly LiveRun[], now = Date.now()): Ask {
  const { ends, goesOn } = ending(b, runs, now);
  return {
    title: `Stop ${b.name}?`,
    description: `${ends ? `Ends ${ends} now.` : "It is not running anything now."} What it has not finished stays undone; a new message starts it again.${goesOn}`,
    confirm: "Stop run",
  };
}

export function pauseAsk(b: BotSummary, runs: readonly LiveRun[], now = Date.now()): Ask {
  const { ends, goesOn } = ending(b, runs, now);
  return {
    title: `Pause ${b.name}?`,
    description: `${ends ? `Ends ${ends} now. ` : ""}It answers no message and starts nothing until you resume it. What comes in meanwhile waits. Its services stay on.${goesOn}`,
    confirm: `Pause ${b.name}`,
  };
}

export const resetAsk = (name: string): Ask => ({
  title: `Reset ${name}'s session?`,
  description: `This cannot be undone. ${name} forgets what it has in mind from every conversation and starts the next one fresh. Its notes, chats and history stay.`,
  confirm: "Reset session",
});

/** Open work that stands in the way of archiving a bot, by name. */
export type OwnedWork = { tasks: number[]; goals: string[]; routines: string[]; services: string[]; tunnels: number };
export const ownsWork = (w: OwnedWork) => w.tasks.length + w.goals.length + w.routines.length + w.services.length + w.tunnels > 0;

/** `2 tasks (#4, #7), 1 service (site)`: what a bot owns, with the names while they are few. */
export function ownedWork(w: OwnedWork, names = 4): string {
  const part = (n: number, one: string, all: readonly string[]) =>
    n === 0 ? [] : [`${n} ${one}${n === 1 ? "" : "s"}${all.length > 0 ? ` (${all.slice(0, names).join(", ")}${all.length > names ? ", …" : ""})` : ""}`];
  return listed([
    ...part(w.tasks.length, "open task", w.tasks.map((t) => `#${t}`)),
    ...part(w.goals.length, "goal", w.goals),
    ...part(w.routines.length, "routine", w.routines),
    ...part(w.services.length, "service", w.services),
    ...part(w.tunnels, "tunnel", []),
  ]);
}

/** What archiving `b` stops, by name; `where`: the place that brings it back. */
export function archiveEffect(b: BotSummary, runs: readonly LiveRun[], telegram: string | null, now = Date.now(), where = "Archived in Settings"): string {
  const { ends } = ending(b, runs, now);
  const first = [...(ends ? [`ends ${ends}`] : []), "cancels what waits for it", "pauses its schedules", ...(telegram ? [`turns off ${telegram} in Telegram`] : [])];
  return `${cap(listed(first))}, and hides it from the lists. What waited is dropped for good. The rest is kept, and ${where} brings the bot back.`;
}

/** What a server says when open work stands in the way. */
export const refusedForWork = (error: string) => /cannot archive .*\bowns\b/i.test(error);

/** What another list of nodes ends or resets, one idea per line; null: nothing. The first of each list is the bot's home. Nodes are ids (two may share a title), `title` names them. */
export function nodesEffect(b: BotSummary, before: readonly string[], after: readonly string[], services: readonly { name: string; node: string }[], runs: readonly LiveRun[], title: (node: string) => string = (n) => n, now = Date.now()): string[] | null {
  const gone = before.filter((n) => !after.includes(n));
  if (gone.length === 0 || after.length === 0) return null;
  const left = listed(gone.map(title));
  const { ends } = ending(b, runs, now);
  const out: string[] = [];
  if (ends) out.push(before.length === gone.length ? `Ends ${ends} now.` : `Ends what it is running on ${left} now.`);
  if (gone.includes(before[0]!)) out.push(`${b.name} starts over on ${title(after[0]!)} with a fresh session, which cannot be undone.`, `Files it only has on ${title(before[0]!)} stay there.`);
  const there = services.filter((s) => gone.includes(s.node)).map((s) => s.name);
  if (there.length > 0)
    out.push(
      before.length === 1 && after.length === 1
        ? `Its ${there.length === 1 ? "service" : "services"} ${listed(there)} ${there.length === 1 ? "moves" : "move"} along and ${there.length === 1 ? "restarts" : "restart"} on ${title(after[0]!)}.`
        : `Its ${there.length === 1 ? "service" : "services"} ${listed(there)} ${there.length === 1 ? "stops" : "stop"} until set up again on one of its nodes.`,
    );
  out.push(`Its tunnels on ${left} close.`, "Notes, chats and history stay.");
  return out;
}

/** The change that makes `after` the bot's nodes (`before` now): its home alone replaces the list. */
export function nodesEdit(before: readonly string[], after: readonly string[]): { node?: string; allow_nodes?: string[]; disallow_nodes?: string[]; stop?: boolean } {
  if (after[0] !== before[0]) return { node: after[0]!, ...(after.length > 1 ? { allow_nodes: after.slice(1) } : {}), stop: true };
  const add = after.filter((n) => !before.includes(n));
  const drop = before.filter((n) => !after.includes(n));
  return { ...(add.length > 0 ? { allow_nodes: add } : {}), ...(drop.length > 0 ? { disallow_nodes: drop, stop: true } : {}) };
}
