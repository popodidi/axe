/**
 * What the apps ask before they change a node: exactly what stops, by name,
 * and what of it comes back. (The portal's own words are in `fleet-nodes.ts`.)
 */
import type { BotSummary, NodeDetail, NodeMigration } from "@axe-os/api-types";
import type { Ask } from "./ask";

type BotMove = NodeMigration["bots"][number];

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const listed = (all: readonly string[]) => (all.length < 2 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`);
/** Names while they are few, then how many more. */
const some = (all: readonly string[], max = 6) => (all.length > max ? `${all.slice(0, max).join(", ")} and ${all.length - max} more` : listed(all));
const is = (n: number) => (n === 1 ? "is" : "are");
const s = (n: number, verb: string) => (n === 1 ? `${verb}s` : verb);

/** The runs a node has open. */
export const openRuns = (n: Pick<NodeDetail, "live_runs" | "live_bot_runs">) => n.live_runs + n.live_bot_runs;

/** `n`'s bots by what they lose with it: the ones that live only there, and the ones with another node. */
export function botsOn(n: Pick<NodeDetail, "name" | "bots">, bots: readonly Pick<BotSummary, "name" | "allowed_nodes">[]): { only: string[]; also: string[] } {
  const elsewhere = (name: string) => bots.find((b) => b.name === name)?.allowed_nodes?.some((x) => x.replace(/^node:/, "") !== n.name) === true;
  return { only: n.bots.filter((b) => !elsewhere(b)), also: n.bots.filter(elsewhere) };
}

/** What draining does; `stopServices`: its services stop as well. Its tunnels stay. */
export function drainNodeAsk(title: string, n: Pick<NodeDetail, "live_runs" | "live_bot_runs" | "services" | "bots">, stopServices: boolean): Ask {
  const runs = openRuns(n);
  const out = [`No new task and no scheduled service run starts on ${title} until you undrain it.`];
  out.push(runs > 0 ? `What runs there now (${count(runs, "run")}) finishes.` : "Nothing runs there now.");
  if (n.bots.length > 0) out.push(`${some(n.bots)} ${s(n.bots.length, "keep")} answering.`);
  if (stopServices && n.services.length > 0) out.push(`${n.services.length === 1 ? "Its service" : "Its services"} ${some(n.services)} ${s(n.services.length, "stop")} once ${n.services.length === 1 ? "its bot is" : "their bots are"} warned, and ${s(n.services.length, "start")} again when you undrain it.`);
  else if (n.services.length > 0) out.push(`${n.services.length === 1 ? "Its service" : "Its services"} ${some(n.services)} ${s(n.services.length, "stay")} on.`);
  return { title: `Drain ${title}?`, description: out.join(" "), confirm: "Drain" };
}

/** What closing the runs an offline node left open does. */
export function fixRunsAsk(title: string, n: Pick<NodeDetail, "live_runs" | "live_bot_runs">): Ask {
  const parts = [
    ...(n.live_runs > 0 ? [`${count(n.live_runs, "task run")} ${s(n.live_runs, "end")}, and ${n.live_runs === 1 ? "its task comes" : "their tasks come"} to you as escalated`] : []),
    ...(n.live_bot_runs > 0 ? [`${count(n.live_bot_runs, "bot run")} ${s(n.live_bot_runs, "end")}`] : []),
  ];
  return {
    title: `Fix stuck runs of ${title}?`,
    description: `${parts.length > 0 ? `${listed(parts)}.` : "It has no run open. A task it still holds comes to you as escalated."} What they had not saved is lost, which cannot be undone. Only do this when ${title} is not coming back soon: it may still be at work without a connection.`,
    confirm: "Fix stuck runs",
  };
}

/** What a new key does to the old ones. */
export function changeKeyAsk(title: string, n: Pick<NodeDetail, "pubkey" | "keys" | "connected">, graceSeconds: number): Ask {
  const old = n.keys === 0 ? "It has no other key." : graceSeconds > 0 ? `${n.keys === 1 ? "Its key" : `Its ${n.keys} keys`} ${s(n.keys, "stop")} working in ${graceSeconds >= 3600 ? count(Math.round(graceSeconds / 3600), "hour") : count(Math.round(graceSeconds / 60), "minute")}.` : `${n.keys === 1 ? "Its key stops" : `Its ${n.keys} keys stop`} working now.`;
  const then = n.pubkey
    ? "The key it made for itself when it joined stays, so it goes on working. The new one is only for starting it with a key file."
    : graceSeconds > 0
      ? `Start ${title} with the new key before that, or it loses its connection.`
      : `${title} loses its connection until you start it with the new key.`;
  return { title: `Change the key of ${title}?`, description: `${old} ${then} This cannot be undone.`, confirm: "Change key" };
}

/** Why a node cannot be removed as it is; null: it can. */
export function removeHeld(n: Pick<NodeDetail, "live_runs" | "live_bot_runs">, only: readonly string[]): string | null {
  const runs = openRuns(n);
  const out = [...(only.length > 0 ? [`${some(only)} ${s(only.length, "live")} only there`] : []), ...(runs > 0 ? [`it has ${count(runs, "run")} open`] : [])];
  return out.length > 0 ? listed(out) : null;
}

/** What removing a node takes with it; `force`: also what holds it back. */
export function removeAsk(title: string, n: NodeDetail, bots: { only: readonly string[]; also: readonly string[] }, force: boolean): Ask {
  const held = removeHeld(n, bots.only);
  const runs = openRuns(n);
  const out: string[] = [];
  if (held && !force) out.push(`It cannot be removed yet: ${held}. Move the bots and let the runs end first, or remove it anyway.`);
  else {
    out.push(`This cannot be undone: ${title} loses its access and has to join again.`);
    if (runs > 0) out.push(`Ends ${count(runs, "open run")}${n.live_runs > 0 ? `; ${n.live_runs === 1 ? "its task comes" : "their tasks come"} to you as escalated` : ""}.`);
    if (bots.only.length > 0) out.push(`${some(bots.only)} ${is(bots.only.length)} paused, ${s(bots.only.length, "lose")} ${bots.only.length === 1 ? "its" : "their"} session and ${s(bots.only.length, "need")} another node before ${bots.only.length === 1 ? "it works" : "they work"} again.`);
    if (bots.also.length > 0) out.push(`${some(bots.also)} ${s(bots.also.length, "keep")} working on ${bots.also.length === 1 ? "its" : "their"} other nodes.`);
    if (n.services.length > 0) out.push(`Its ${n.services.length === 1 ? "service" : "services"} ${some(n.services)} ${s(n.services.length, "stop")} there.`);
    if (n.tunnels > 0) out.push(`${count(n.tunnels, "tunnel")} ${s(n.tunnels, "close")}.`);
    out.push("Its files stay on that computer.");
  }
  return { title: `Remove ${title}?`, description: out.join(" "), confirm: held && force ? "Remove anyway" : "Remove" };
}

/** What moving a node's bots does. `ends`: the bots with a run that is stopped for it. */
export function moveBotsAsk(from: string, to: string, plan: readonly Pick<BotMove, "bot" | "live_run">[], services: readonly string[]): Ask {
  const names = plan.map((p) => p.bot);
  const ends = plan.filter((p) => p.live_run !== null).map((p) => p.bot);
  const one = names.length === 1;
  return {
    title: `Move ${count(names.length, "bot")} to ${to}?`,
    description: `${ends.length > 0 ? `Ends what ${listed(ends)} ${is(ends.length)} running now. ` : ""}${listed(names)} ${s(names.length, "start")} over on ${to} with a fresh session, which cannot be undone, and files ${one ? "it only has" : "they only have"} on ${from} stay there. ${services.length > 0 ? `${one ? "Its" : "Their"} ${services.length === 1 ? "service" : "services"} ${listed(services)} ${s(services.length, "move")} along and ${s(services.length, "restart")} there. ` : ""}${one ? "Its" : "Their"} tunnels on ${from} close. Notes, chats and history stay.`,
    confirm: `Move ${one ? names[0]! : count(names.length, "bot")}`,
  };
}

/** A server's words without the commands it hints at: `node x has no runtime for y (axe runtimes add …)`. */
export const withoutHints = (text: string): string =>
  text
    .replace(/\s*\([^()]*(?:\baxe |--)[^()]*\)/g, "")
    .replace(/[;,:]?\s*(?:or )?`axe [^`]*`[^;,.]*/g, "")
    .replace(/[;,]?\s*(?:or |to )?pass --\w+[^;,.]*/g, "")
    .replace(/\s*\(\)/g, "")
    .trim();
