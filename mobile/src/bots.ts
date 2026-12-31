/**
 * What the app knows of the bots and does to them: Desktop's rules and words
 * (`bot-manage.ts` and `bots.ts` in client-core). What stops work is asked
 * first, in the system's own dialog, and only once it is known what it stops.
 */
import type { BotSummary, BotView } from "@axe-os/api-types";
import { runtimeNodes } from "@axe-os/client-core";
import { botMenu, notRenamed, openWork, ownsSaid, workViews, type BotMenuItem, type BotRight } from "@axe-os/client-core/bot-manage";
import { archiveEffect, liveRuns, ownedWork, ownsWork, pauseAsk, refusedForWork, stopAsk, type LiveRun } from "@axe-os/client-core/bots";
import { ownChoice, type Served } from "@axe-os/client-core/routing";
import { rowsOf, runtimeNode, type RuntimeNode, type RuntimeRow } from "@axe-os/client-core/runtime-rows";
import { Refusal } from "@axe-os/client-core/writes";
import type { HubAction, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useMemo, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert } from "react-native";
import { useSession, useView, useViews } from "./hooks";
import { openBot } from "./links";
import { SERVER, session } from "./session";

// ---- what is known -------------------------------------------------------------

const RUNS = { kind: "runs.list", live: true } as const;
const TASKS = { kind: "tasks.list", state: "in_progress" } as const;

/** The bots with what each runs on by its own rule; undefined until they are read. */
export function useBots(): BotSummary[] | undefined {
  const bots = useView({ kind: "bots.list" });
  const rules = useView({ kind: "rules.list" });
  return useMemo(() => (bots && (bots.status === "ready" || bots.bots.length > 0) ? bots.bots.map((b) => ownChoice(b, rules?.rules)) : undefined), [bots, rules]);
}

export type OwnView = BotView & { served?: Served };
/** One bot's record, as `useBots` has it. */
export function useBotView(name: string): { view: OwnView | null; status: string; error: string | null } {
  const got = useView({ kind: "bot.detail", bot: name });
  const rules = useView({ kind: "rules.list" });
  const view = useMemo(() => {
    if (!got?.detail) return null;
    const { served, ...bot } = ownChoice(got.detail.bot, rules?.rules);
    return { ...got.detail, bot, ...(served ? { served } : {}) } as OwnView;
  }, [got, rules]);
  return { view, status: got?.status ?? "loading", error: got?.error ?? null };
}

/** What `bot` has running, live. */
export function useLiveRuns(bot: string): LiveRun[] {
  const runs = useView(RUNS);
  const tasks = useView(TASKS);
  return useMemo(() => liveRuns(bot, runs?.runs ?? [], tasks?.tasks ?? []), [bot, runs, tasks]);
}

/** Every node's runtimes. */
export function useRuntimes(bots: readonly BotSummary[] | undefined): { nodes: RuntimeNode[]; rows: RuntimeRow[]; loading: boolean } {
  const listed = useView({ kind: "nodes.list" });
  const list = useMemo(() => listed?.nodes ?? [], [listed]);
  const settled = listed?.status === "ready" || listed?.status === "error";
  const specs = useMemo(() => (list.length ? list.map((n) => n.name) : runtimeNodes(list, settled)).map((node) => ({ kind: "runtimes.list", ...(node ? { node } : {}) }) as const), [list, settled]);
  const got = useViews(specs, true);
  return useMemo(() => {
    const nodes = specs.map((spec, i) => runtimeNode(list[i] ?? null, got[JSON.stringify(spec)]));
    return { nodes, rows: rowsOf(nodes, bots), loading: !settled || (nodes.length > 0 && !nodes.some((n) => n.view || n.error)) };
  }, [bots, got, list, settled, specs]);
}

// ---- what can be done ----------------------------------------------------------

const going = new Set<string>();
let marks = "";
const listeners = new Set<() => void>();
function mark(id: string, on: boolean) {
  if (on) going.add(id);
  else going.delete(id);
  marks = [...going].join("\n");
  listeners.forEach((f) => f());
}

export type BotRights = {
  /** No connection: every action is off, and none is kept for later. */
  offline: boolean;
  denied: ReadonlySet<BotRight>;
  gone: ReadonlySet<BotRight>;
  can: (right: BotRight) => boolean;
  busy: (id: string) => boolean;
  /** Why some of `rights` are off, in a line; null: none is. */
  why: (rights: readonly BotRight[]) => string | null;
};
export function useRights(): BotRights {
  const offline = useSession().conn.status !== "connected";
  const { denied, gone } = useSyncExternalStore(session.refused.subscribe, () => session.refused.of(SERVER));
  useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => void listeners.delete(f);
    },
    () => marks,
  );
  return {
    offline,
    denied,
    gone,
    can: (right) => !offline && !denied.has(right) && !gone.has(right),
    busy: (id) => going.has(id),
    why: (rights) => {
      const not = rights.filter((r) => denied.has(r));
      return offline ? "The server is not connected, so nothing can be changed now." : not.length ? session.refused.mayNot(not) : null;
    },
  };
}

const say = (words: string) => AccessibilityInfo.announceForAccessibility(words);
const tell = (title: string, text: string) => Alert.alert(title, text, [{ text: "OK" }]);

/** One change at a time by `id`; `said` tells who cannot see it, `failed` heads why it did not go through. */
async function run(id: string, action: HubAction, said: string | ((value: unknown) => string), failed: string): Promise<boolean> {
  if (going.has(id)) return false;
  mark(id, true);
  try {
    const value = await session.change(action);
    say(typeof said === "string" ? said : said(value));
    return true;
  } catch (e) {
    tell(failed, (e as Error).message);
    return false;
  } finally {
    mark(id, false);
  }
}

/** How long a dialog may wait for what it has to say. */
const READ_MS = 6_000;
/** A view once it has answered; null: it did not. */
function read<S extends ViewSpec>(spec: S): Promise<ViewSnapshotFor<S> | null> {
  return new Promise((done) => {
    let end = () => {};
    const late = setTimeout(() => finish(null), READ_MS);
    const finish = (v: ViewSnapshotFor<S> | null) => {
      clearTimeout(late);
      done(v);
      end();
    };
    const take = (v: ViewSnapshotFor<S>) => (v.status === "ready" || v.status === "error") && finish(v);
    const sub = session.hub.subscribe(spec, take);
    end = sub.unsubscribe;
    take(sub.snapshot);
  });
}

/** The bot and what it has running, for a dialog; told and null when the server did not say. */
async function now(name: string): Promise<{ b: BotSummary; runs: LiveRun[] } | null> {
  const [bots, runs, tasks] = await Promise.all([read({ kind: "bots.list" }), read(RUNS), read(TASKS)]);
  const b = bots?.bots.find((x) => x.name === name);
  if (b && runs && tasks) return { b, runs: liveRuns(name, runs.runs, tasks.tasks) };
  tell(`${name} could not be read`, "What this would stop is not known, so nothing was done. Try again in a moment.");
  return null;
}

type Asked = { title: string; description: string; confirm: string };
const ask = (a: Asked, go: () => void) =>
  Alert.alert(a.title, a.description, [
    { text: "Cancel", style: "cancel" },
    { text: a.confirm, style: "destructive", onPress: go },
  ]);

/** One dialog at a time: a second press while the first is read asks nothing. */
let asking = false;
const once = (f: () => Promise<void>) => {
  if (asking) return;
  asking = true;
  void f().finally(() => (asking = false));
};

export const resumeBot = (bot: string) => void run(`resume ${bot}`, { type: "resumeBot", bot }, `${bot} is back at work`, `Could not resume ${bot}`);

export const askPause = (bot: string) =>
  once(async () => {
    const it = await now(bot);
    if (it) ask(pauseAsk(it.b, it.runs), () => void run(`pause ${bot}`, { type: "pauseBot", bot }, `${bot} is paused`, `Could not pause ${bot}`));
  });

export const askStop = (bot: string) =>
  once(async () => {
    const it = await now(bot);
    if (it) ask(stopAsk(it.b, it.runs), () => void run(`stop ${bot}`, { type: "stopBot", bot }, `Stopped what ${bot} was doing`, `Could not stop ${bot}`));
  });

/** Stops what `bot` does in one chat; its other work goes on. */
export const askStopChat = (b: BotSummary, chatId: number, runs: readonly LiveRun[]) =>
  ask(stopAsk(b, runs), () => void run(`stop ${b.name}`, { type: "stopRun", chatId }, (v) => ((v as { stopped?: boolean })?.stopped === false ? `${b.name} had finished here already` : `Stopped what ${b.name} was doing here`), `Could not stop ${b.name}`));

const owns = (bot: string, work: string) => tell(`${bot} still has open work`, `It owns ${work}. Another bot has to take that over first. Archive it in Axe on a computer, where you choose who gets it.`);

/** `done`: it is archived. */
export const askArchive = (bot: string, done?: () => void) =>
  once(async () => {
    const v = workViews(bot);
    const [it, detail, tasks, goals, routines, services, tunnels] = await Promise.all([now(bot), read({ kind: "bot.detail", bot }), read(v.tasks), read(v.goals), read(v.routines), read(v.services), read(v.tunnels)]);
    if (!it) return;
    const { work, ready } = openWork(bot, { tasks, goals, routines, services, tunnels });
    if (ownsWork(work)) return owns(bot, ownedWork(work));
    if (!ready || !detail?.detail) return tell(`${bot} could not be read`, "What archiving it would turn off is not known, so nothing was done. Try again in a moment.");
    const channel = detail.detail.channels.find((c) => c.kind === "telegram" && c.state !== "disabled");
    ask({ title: `Archive ${bot}?`, description: archiveEffect(it.b, it.runs, channel ? (channel.username ? `@${channel.username}` : "its bot") : null, undefined, "Settings in Axe on a computer"), confirm: `Archive ${bot}` }, () => void archive(bot, done));
  });

async function archive(bot: string, done?: () => void) {
  const id = `archive ${bot}`;
  if (going.has(id)) return;
  mark(id, true);
  try {
    await session.change({ type: "archiveBot", bot });
    say(`${bot} is archived`);
    done?.();
  } catch (e) {
    // The server found work the views did not show.
    if (e instanceof Refusal && refusedForWork(e.said)) owns(bot, ownsSaid(e.said));
    else tell(`Could not archive ${bot}`, (e as Error).message);
  } finally {
    mark(id, false);
  }
}

/** Why it was not renamed; null: it was. */
export async function renameBot(bot: string, to: string): Promise<string | null> {
  try {
    await session.change({ type: "renameBot", bot, to });
    say(`${bot} is now ${to}`);
    return null;
  } catch (e) {
    return notRenamed(e, bot, to).text;
  }
}

const ACTS: Partial<Record<BotMenuItem["id"], (bot: string) => void>> = { settings: openBot, pause: askPause, resume: resumeBot, stop: askStop, archive: askArchive };
/** What holding a bot on the home screen offers. Its name is changed on its page. */
export const heldMenu = (b: BotSummary, rights: BotRights) =>
  botMenu(b, "menu", rights).flatMap((i) => {
    const act = ACTS[i.id];
    // The system's dialog follows, and needs no dots before it but where all of it goes.
    return act ? [{ ...i, label: i.id === "archive" ? i.label : i.label.replace("…", ""), act: () => act(b.name) }] : [];
  });
