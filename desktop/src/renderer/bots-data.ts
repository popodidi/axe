/**
 * What Settings → Bots shows: the bots in the side panel's order, what each
 * has running, and one bot's record. The last data of each profile is kept in
 * memory with its time, so it stays readable while the server is away.
 */
import { botsInOrder } from "@axe-os/client-core";
import { liveRuns, type LiveRun } from "@axe-os/client-core/bots";
import { ownChoice, type Served } from "@axe-os/client-core/routing";
import type { ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Rule } from "@axe-os/api-types";
import type { BotSummary, BotView } from "../shared/api-types";
import { useHubBots, useHubChats, useHubView } from "./hub-client";
import type { RuntimeRow, RuntimesData } from "./runtimes-data";
import { useConnection } from "./use-connection";

/** `useHubView` for a view named in place; null: none. */
export function useView<S extends ViewSpec>(spec: S | null): ViewSnapshotFor<S> | null {
  const key = JSON.stringify(spec);
  return useHubView(useMemo(() => JSON.parse(key) as S | null, [key]));
}

type Kept = { value: unknown; at: number };
const kept = new Map<string, Kept>();
/** Forgets what is kept (tests). */
export const forgetBots = () => kept.clear();

/** `live`, or what it last was under `key`; `since`: when that was last true (ms), null while connected. */
export function useLast<T>(key: string, live: T | undefined, connected: boolean): { value: T | undefined; since: number | null } {
  const [lost, setLost] = useState<{ key: string; was: Kept | undefined } | null>(null);
  useEffect(() => {
    let on = true;
    if (!connected) void Promise.resolve().then(() => on && setLost({ key, was: kept.get(key) }));
    return () => void (on = false);
  }, [key, connected]);
  useEffect(() => {
    if (!connected || live === undefined) return;
    const keep = () => void kept.set(key, { value: live, at: Date.now() });
    keep();
    // While connected what is shown is current: it was last true when that ends.
    return keep;
  }, [key, live, connected]);
  const old = !connected && lost?.key === key ? lost.was : undefined;
  return { value: live ?? (old?.value as T | undefined), since: connected ? null : (old?.at ?? null) };
}

/** The rules of `profile`'s server in the order it applies them; `error`: why they could not be read. */
export function useRules(profile: string, enabled: boolean): { rules: Rule[] | undefined; since: number | null; error: string | null } {
  const connected = useConnection().status === "connected";
  const read = useView(enabled ? { kind: "rules.list" } : null);
  const last = useLast<Rule[]>(`${profile} rules`, read && (read.status === "ready" || read.rules.length > 0) ? read.rules : undefined, connected);
  return { rules: last.value, since: last.since, error: last.value ? null : (read?.error ?? null) };
}
/** A bot's record with what it runs on by its own rule; `served`: what the server's record names, where that differs. */
export type OwnView = BotView & { served?: Served };
export function useOwn(profile: string, view: BotView | undefined): OwnView | undefined {
  const { rules } = useRules(profile, true);
  return useMemo(() => {
    if (!view) return undefined;
    const { served, ...bot } = ownChoice(view.bot, rules);
    return { ...view, bot: bot as BotView["bot"], ...(served ? { served } : {}) };
  }, [view, rules]);
}

export type BotsData = {
  /** Not archived, in the side panel's order. */
  bots: BotSummary[];
  archived: BotSummary[];
  loading: boolean;
  error: string | null;
  since: number | null;
  runsOf: (bot: string) => LiveRun[];
  connected: boolean;
};

export function useBots(profile: string, enabled: boolean): BotsData {
  const conn = useConnection();
  const connected = conn.status === "connected";
  const listed = useHubBots(enabled);
  const chats = useHubChats();
  const last = useLast(`${profile} bots`, enabled ? listed.data : undefined, connected);
  const runs = useView(enabled ? { kind: "runs.list", live: true } : null);
  const tasks = useView(enabled ? { kind: "tasks.list", state: "in_progress" } : null);
  const { rules } = useRules(profile, enabled);
  const all = useMemo(() => last.value?.map((b) => ownChoice(b, rules)), [last.value, rules]);
  const bots = useMemo(() => botsInOrder(all ?? [], chats.data ?? [], conn.principal), [all, chats.data, conn.principal]);
  const archived = useMemo(() => (all ?? []).filter((b) => b.archived).sort((a, b) => (b.archived_at ?? "").localeCompare(a.archived_at ?? "") || a.name.localeCompare(b.name)), [all]);
  return {
    bots,
    archived,
    loading: connected && !all && !listed.isError,
    error: all ? null : (listed.error?.message ?? null),
    since: last.since,
    runsOf: useCallback((bot) => liveRuns(bot, runs?.runs ?? [], tasks?.tasks ?? []), [runs, tasks]),
    connected,
  };
}

/** What `bot` has running; `ready`: that is known. */
export function useLiveRuns(bot: string | null): { runs: LiveRun[]; ready: boolean } {
  const runs = useView(bot ? { kind: "runs.list", live: true } : null);
  const tasks = useView(bot ? { kind: "tasks.list", state: "in_progress" } : null);
  const known = (s: { status: string } | null) => s?.status === "ready" || s?.status === "error";
  return { runs: bot ? liveRuns(bot, runs?.runs ?? [], tasks?.tasks ?? []) : [], ready: known(runs) && known(tasks) };
}

const bare = (node: string) => node.replace(/^node:/, "");
/** The nodes it may run on, its home first; empty: the server does not say. */
export const nodesOf = (b: { allowed_nodes?: string[]; node?: string }): string[] => {
  const all = (b.allowed_nodes?.length ? b.allowed_nodes : b.node ? [b.node] : []).map(bare);
  return all.filter((n) => n !== "none" && n !== "default");
};
/** The runtimes of the node a bot lives on. */
export function homeRuntimes(b: { allowed_nodes?: string[]; node?: string }, rows: readonly RuntimeRow[], data: RuntimesData): RuntimeRow[] {
  const home = nodesOf(b)[0] ?? (data.nodes.length === 1 ? data.nodes[0]!.name : undefined);
  return rows.filter((r) => r.node.name === home || r.node.name === "");
}
/** The one a bot's `agent` or `backup` names: a runtime, or a harness. */
export const runtimeNamed = (rows: readonly RuntimeRow[], name: string) => rows.find((r) => r.r.name === name) ?? rows.find((r) => r.r.harness === name || r.r.harness.startsWith(`${name}-`));
