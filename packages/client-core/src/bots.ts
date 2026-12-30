/**
 * Bots as every client's management view shows them: a bot's state in words,
 * the wake a limited runtime holds, and what archiving, moving or
 * disconnecting one says before and after.
 */
import type { Ask } from "./ask";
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
