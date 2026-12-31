/**
 * Managing a bot, the same on every client: what its menu offers, what a key
 * may be refused, the form that makes one, and what its page says of its work
 * and its runtimes.
 */
import { botNameProblem, ROLE_CAP, runtimeReady, type BotDetail, type BotEdit, type BotSummary, type Goal, type NewBot } from "@axe-os/api-types";
import type { GoalsListSnapshot, HubAction, RoutinesListSnapshot, ServicesListSnapshot, StatsCostSnapshot, TasksListSnapshot, TunnelsListSnapshot } from "@axe-os/data-hub";
import { actionIcons, type Icon } from "@axe-os/tokens";
import { heldWake, type OwnedWork } from "./bots";
import { cardState, type CardState, type Channel } from "./channels";
import { botCost, usd } from "./cost";
import { heldBack, type Served } from "./routing";
import { runtimeNamed, when, type RuntimeNode, type RuntimeRow } from "./runtime-rows";
import { display } from "./runtimes";
import { Refusal, sentence, type WriteKind } from "./writes";

export const botIcons = {
  settings: [["circle", { cx: 8, cy: 8, r: 2 }], ["path", { d: "M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" }]],
  pause: [["path", { d: "M5.75 3.5v9M10.25 3.5v9" }]],
  resume: [["path", { d: "M5.25 3.25v9.5L12.5 8z" }]],
  stop: [["rect", { x: 4.25, y: 4.25, width: 7.5, height: 7.5, rx: 1 }]],
  reset: [["path", { d: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5V5h-2.5" }]],
  rename: actionIcons.rename,
  archive: actionIcons.archive,
} as const satisfies Record<string, Icon>;

/** One action as a menu shows it; `group`: a line stands between two groups. */
export type BotMenuItem = { id: "settings" | "pause" | "resume" | "stop" | "reset" | "rename" | "archive"; label: string; icon: Icon; danger?: true; disabled?: boolean; group: number };

/**
 * What a menu of `b` offers, in order: Settings, pause and stop where the bot
 * is one of a list (`menu`), Reset session on its own page only.
 */
export function botMenu(b: BotSummary, where: "menu" | "page", { gone, can, busy }: { gone: ReadonlySet<BotRight>; can: (right: BotRight) => boolean; busy: (id: string) => boolean }): BotMenuItem[] {
  const has = (right: BotRight) => !gone.has(right);
  const out: (BotMenuItem | false)[] = [
    where === "menu" && { id: "settings", label: "Settings", icon: botIcons.settings, group: 0 },
    where === "menu" &&
      (b.state === "paused"
        ? has("resumeBot") && { id: "resume", label: "Resume", icon: botIcons.resume, group: 1, disabled: !can("resumeBot") || busy(`resume ${b.name}`) }
        : has("pauseBot") && { id: "pause", label: "Pause…", icon: botIcons.pause, group: 1, disabled: !can("pauseBot") }),
    where === "menu" && has("stopBot") && { id: "stop", label: "Stop run…", icon: botIcons.stop, group: 1, disabled: !can("stopBot") || b.live_run === null },
    has("renameBot") && { id: "rename", label: "Rename…", icon: botIcons.rename, group: 2, disabled: !can("renameBot") },
    where === "page" && has("resetBot") && { id: "reset", label: "Reset session…", icon: botIcons.reset, group: 2, disabled: !can("resetBot") },
    has("archiveBot") && { id: "archive", label: "Archive…", icon: botIcons.archive, group: where === "page" ? 3 : 2, danger: true, disabled: !can("archiveBot") },
  ];
  // An archived one can only be brought back, on its page.
  return out.filter((i): i is BotMenuItem => i !== false && (!b.archived || i.id === "settings"));
}

// ---- what may be refused ---------------------------------------------------------

/** What a key may be allowed apart from the rest, in words. */
const MAY = {
  createBot: "make bots",
  renameBot: "rename bots",
  pauseBot: "pause bots",
  resumeBot: "resume bots",
  stopBot: "stop a run",
  resetBot: "reset a session",
  archiveBot: "archive bots",
  unarchiveBot: "bring bots back",
  runtime: "change a bot's runtime",
  nodes: "move bots",
  about: "change what a bot is",
  names: "change a bot's labels or repos",
  telegram: "change a bot's Telegram",
  telegramOwner: "reset the Telegram owner",
} as const;
export type BotRight = keyof typeof MAY;

/** Which of them an action needs. */
export function rightOf(a: HubAction): BotRight {
  if (a.type === "editBot") {
    const e = a.edit;
    if (e.agent !== undefined || e.backup !== undefined) return "runtime";
    if (e.node !== undefined || e.allow_nodes || e.disallow_nodes) return "nodes";
    return e.add_labels || e.remove_labels || e.repos ? "names" : "about";
  }
  if (a.type === "resetTelegramOwner") return "telegramOwner";
  // One chat's run.
  if (a.type === "stopRun") return "stopBot";
  if (a.type in MAY) return a.type as BotRight;
  return "telegram";
}

/** Why the server refused, without its command hints. */
export function plainRefusal(error: string): string {
  if (/has no live run/i.test(error)) return "It is not running anything any more.";
  if (/live run|is running/i.test(error)) return "It is working right now. Stop it first, or try again when it is done.";
  if (/^webhook set/i.test(error)) return "Something else receives this Telegram bot's messages.";
  if (/different Telegram bot/i.test(error)) return "This token is for a different Telegram bot.";
  if (/^no bot |^bot \S+ not found/i.test(error)) return "This bot is not there any more.";
  return sentence(error);
}

/** What a notice about `bot` is filed under: a newer one takes the last one's place. */
export const aboutBot = (bot: string) => `bot ${bot}`;

export const botWrites: WriteKind<BotRight> = {
  may: MAY,
  rightOf,
  plain: plainRefusal,
  // Refused for this name, not for every rename.
  once: (error) => (/access is by name/.test(error) ? "That name would change who may reach what, so the server refused it. Pick another." : null),
  about: (a) => ("bot" in a && typeof a.bot === "string" ? aboutBot(a.bot) : undefined),
};

/** Why the server did not rename it, without its command hints. */
export function renameProblem(error: string, bot: string, to: string): string {
  if (/is running/i.test(error)) return `${bot} is working right now. Try again once it is done.`;
  if (/already exists|stays reserved/i.test(error)) return `${to} is taken. Pick another name.`;
  return `Could not rename ${bot}: ${error}`;
}

/** Why a form's change did not go through; `taken`: another name may. */
type NotDone = { taken: boolean; text: string };
const notDone = (e: unknown, plain: (error: string) => string): NotDone => {
  const text = plain((e instanceof Refusal && e.said) || (e instanceof Error ? e.message : String(e)));
  const taken = /is taken/.test(text);
  return { taken, text: !taken && e instanceof Refusal && (e.status === 0 || e.status === 403 || e.old) ? e.message : text };
};
export const notRenamed = (e: unknown, bot: string, to: string) => notDone(e, (error) => renameProblem(error, bot, to));
export const notCreated = (e: unknown, name: string) => notDone(e, (error) => createProblem(error, name));

// ---- a new one -----------------------------------------------------------------

export type NewBotDraft = { name: string; purpose: string; node: string | null; agent: string | null };
export const EMPTY_BOT: NewBotDraft = { name: "", purpose: "", node: null, agent: null };

/** Whether a runtime can work now. */
export const works = (r: RuntimeRow) => r.group === "working" && runtimeReady(r.r);

/** The node and runtime a draft stands for now, and the bot it would make: null until it is complete. */
export function pickOf(d: NewBotDraft, nodes: readonly RuntimeNode[], rows: readonly RuntimeRow[]) {
  const online = nodes.filter((n) => n.online && n.view);
  const ready = (n: RuntimeNode) => rows.some((r) => r.node.name === n.name && works(r));
  // What was picked stays picked; else the first node that has a runtime at work.
  const node = nodes.find((n) => n.name === d.node) ?? online.find(ready) ?? online[0];
  const runtimes = rows.filter((r) => r.node.name === node?.name && !r.r.pending);
  const runtime = runtimes.find((r) => r.r.name === d.agent) ?? runtimes.find(works) ?? undefined;
  const name = d.name.trim();
  const bot: NewBot | null = runtime && works(runtime) && node && !botNameProblem(name) && d.purpose.length <= ROLE_CAP ? { name, agent: runtime.r.name, identity: d.purpose.trim(), ...(node.name ? { node: node.name } : {}) } : null;
  return { online, node, runtimes, runtime, bot };
}

/** Why the server did not make it. */
export function createProblem(error: string, name: string): string {
  if (/already exists|stays reserved|once called/i.test(error)) return `${name} is taken. Pick another name.`;
  return `${name} could not be made: ${error}`;
}

// ---- its page ------------------------------------------------------------------

/** The first words of an identity or a conduct. */
export const firstLine = (text: string) =>
  text
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find(Boolean) ?? "";

/** Its Telegram bot in words. */
const TELEGRAM: Record<CardState, string> = { none: "Not connected", pairing: "Waits to be paired", active: "Connected", error: "Not working", disabled: "Turned off" };
export const telegramWords = (channels: readonly Channel[]) => TELEGRAM[cardState(channels.find((c) => c.kind === "telegram"))];

type Known = { status: string } | null | undefined;
const settled = (s: Known) => s?.status === "ready" || s?.status === "error";

/** The views that tell what a bot owns and has going. */
export const workViews = (bot: string) => ({
  goals: { kind: "goals.list", bot } as const,
  services: { kind: "services.list", owner: `bot:${bot}` } as const,
  routines: { kind: "routines.list", owner: `bot:${bot}` } as const,
  tasks: { kind: "tasks.list", owner: `bot:${bot}`, state: "active" } as const,
  tunnels: { kind: "tunnels.list" } as const,
  cost: { kind: "stats.cost", since: "7d", breakdown: "bot" } as const,
});
export type WorkData = {
  goals: GoalsListSnapshot | null;
  services: ServicesListSnapshot | null;
  routines: RoutinesListSnapshot | null;
  tasks: TasksListSnapshot | null;
  tunnels: TunnelsListSnapshot | null;
  cost: StatsCostSnapshot | null;
};

/** Open work of `bot`, as far as the views tell; the server has the last word. `ready`: they all answered. */
export function openWork(bot: string, { tasks, goals, routines, services, tunnels }: Omit<WorkData, "cost">): { work: OwnedWork; ready: boolean } {
  const owner = `bot:${bot}`;
  const theirs = tunnels?.tunnels.filter((t) => t.owner === owner && t.state === "open").length ?? 0;
  const mine = (services?.services ?? []).filter((s) => s.bot === bot || s.owner === owner);
  return {
    work: {
      tasks: (tasks?.tasks ?? []).filter((t) => t.state !== "done").map((t) => t.id),
      goals: (goals?.goals ?? []).filter((g) => g.owner === owner && g.state !== "done" && g.state !== "dropped").map((g) => g.name),
      routines: (routines?.routines ?? []).filter((r) => !r.archived).map((r) => r.name || r.title),
      services: mine.map((s) => s.name),
      // A service's tunnel goes with the service.
      tunnels: Math.max(0, theirs - mine.filter((s) => s.tunnel).length),
    },
    ready: [tasks, goals, routines, services, tunnels].every(settled),
  };
}
/** What the server says a bot owns, from its refusal to archive it. */
export const ownsSaid = (error: string) => /\bowns (.*?)(?:;|$)/i.exec(error)?.[1] ?? "open work";

/** "Next at 18:00" today, "Next Mon 09:00" later. */
export const nextAt = (at: number) => `Next ${new Date(at * 1000).toDateString() === new Date().toDateString() ? "at " : ""}${when(at)}`;

const GOAL: Record<string, string> = { active: "Active", proposed: "Proposed", paused: "Paused", done: "Done", dropped: "Dropped" };
export const goalStateWord = (g: Pick<Goal, "state">) => GOAL[g.state] ?? g.state;

/** When it wakes next: `in 40 min`; null: nothing is due. `more`: what else there is to say of it. */
export function nextWake(b: BotSummary, now = Date.now()): { text: string; more: string } | null {
  if (!b.queued && !b.next_wake) return null;
  const at = b.next_wake ? Date.parse(b.next_wake) : now;
  const min = Math.ceil((at - now) / 60_000);
  const held = heldWake({ next_wake: b.next_wake ?? null, wake_hold: b.wake_hold });
  const due = min <= 0 ? "now" : min < 60 ? `in ${min} min` : min < 24 * 60 ? `in ${Math.round(min / 60)} h` : when(at / 1000, now);
  const waiting = b.queued && b.queued > 1 ? `${b.queued} wakes wait for it.` : "";
  const why = held ? `Its runtime cannot work${held.until ? ` until ${when(Date.parse(held.until) / 1000, now)}` : " now"}: ${held.why}.` : b.state === "paused" ? "It is paused: what is due waits until it is resumed." : "";
  return { text: held || b.state === "paused" ? "Waits" : due, more: [`${min <= 0 ? "Due now" : `Due ${when(at / 1000, now)}`}.`, waiting, why].filter(Boolean).join(" ") };
}

/** What it has going, a few words each; null: not known. */
export function workFacts(bot: string, { goals, services, routines, cost }: Pick<WorkData, "goals" | "services" | "routines" | "cost">): Record<"goals" | "services" | "routines" | "cost", string | null> {
  const known = (s: Known) => s?.status === "ready";
  const active = (goals?.goals ?? []).filter((g) => g.state === "active").length;
  const all = services?.services ?? [];
  const running = all.filter((s) => s.status.state === "running").length;
  const next = (routines?.routines ?? []).filter((r) => r.enabled && !r.archived && r.next_at > 0).map((r) => r.next_at);
  return {
    goals: known(goals) ? (active > 0 ? `${active} active` : "None") : null,
    services: known(services) ? (all.length === 0 ? "None" : running > 0 ? `${running} running` : `${all.length} set up`) : null,
    routines: known(routines) ? (next.length > 0 ? nextAt(Math.min(...next)) : "None") : null,
    cost: known(cost) ? usd(botCost(cost?.data ?? null, bot) ?? 0) : null,
  };
}

/** What a runtime or backup is called and what is wrong with it: `Codex 1 · login expired`. */
export function runsOnWords(row: RuntimeRow | undefined, name: string): { title: string; wrong: string | null } {
  return { title: row?.title ?? display(name), wrong: (row && (row.group === "offline" ? "its node is offline" : row.problem)) || null };
}

export type RuntimeChoice = { /** Empty: none. */ value: string; title: string; facts: string | null; row?: RuntimeRow; off: boolean };

/**
 * What a bot can run on (`runtime`) or fall back to (`backup`): `mine` are the
 * runtimes of the node it lives on, `served` what the server's record names
 * where that differs from the bot's own rule.
 */
export function runtimeChoices(part: "runtime" | "backup", d: Pick<BotDetail, "agent"> & { backup?: string | null }, served: Served | undefined, mine: readonly RuntimeRow[]) {
  const other = runtimeNamed(mine, (part === "runtime" ? d.backup : d.agent) ?? "")?.r.name;
  const set = part === "runtime" ? d.agent : (d.backup ?? "");
  const now = set ? (runtimeNamed(mine, set)?.r.name ?? set) : "";
  const usable = mine.filter((r) => !r.r.pending);
  // With a more exact rule for the bot the server compares with that one's runtimes, and takes some choices without changing anything.
  const held = (v: string) => v !== now && heldBack(served, part, v, d.backup ?? null);
  const choices: RuntimeChoice[] = [
    ...(part === "backup" ? [{ value: "", title: "None", facts: null, off: held("") }] : []),
    ...(now && !usable.some((r) => r.r.name === now) ? [{ value: now, title: `${display(now)} · not on this node`, facts: null, off: true }] : []),
    ...usable.map((r) => ({
      value: r.r.name,
      title: r.title,
      facts: [r.group === "offline" ? "its node is offline" : r.group === "off" ? "turned off" : (r.problem ?? "Ready"), ...(r.r.name === other ? [part === "runtime" ? "its backup now" : "its runtime now"] : [])].join(" · "),
      row: r,
      off: (r.group === "off" || held(r.r.name) || (part === "backup" && r.r.name === other)) && r.r.name !== now,
    })),
  ];
  return {
    /** The one it has, "" for none. */
    now,
    choices,
    none: usable.length === 0,
    held,
    title: (v: string) => usable.find((r) => r.r.name === v)?.title ?? display(v),
    /** The ones a rule for only some of its runs stands in the way of. */
    stuck: [...(part === "backup" && held("") ? ["None"] : []), ...usable.filter((r) => held(r.r.name)).map((r) => r.title)],
  };
}
export const stuckNote = (bot: string, stuck: readonly string[]) => `${stuck.join(" and ")} cannot be chosen here while a rule for only some of ${bot}'s runs names other runtimes. Remove that rule under Routing first.`;
/** The change a choice is. */
export const runtimeEdit = (part: "runtime" | "backup", value: string): BotEdit => (part === "runtime" ? { agent: value } : { backup: value || "none" });
/** What was done by it; `title` names the runtime. */
export const runtimeSaid = (part: "runtime" | "backup", bot: string, value: string, title: string) => (part === "runtime" ? `${bot} runs on ${title}` : value ? `${title} stands in for ${bot}` : `${bot} has no backup`);
export const RUNTIME_BUSY = (bot: string) => `${bot} is working right now. Its runtime can change when it is done, or once you stop its run.`;
export const BACKUP_NOTE = "Its session starts fresh on the backup, and again on the way back.";
