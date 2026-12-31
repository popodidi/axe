/**
 * What Settings → Runtimes shows: every node's runtimes with who runs on
 * them, what is wrong on top, and the one thing that fixes it. The last data
 * of each profile is kept in memory with its time, so it stays readable while
 * the server is away.
 */
import { nodeTitle, runtimeNodes } from "@axe-os/client-core";
import { display, runtimeActions, runtimeUses, stateText, usesText, windowName } from "@axe-os/client-core/runtimes";
import type { RuntimesListSnapshot } from "@axe-os/data-hub";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotSummary, NodeSummary, RuntimeReport, RuntimesView } from "../shared/api-types";
import { useAxe } from "./api";
import { hubClientFor, useHubNodes } from "./hub-client";

/** One node's runtimes; `name` is empty for the default node (none is listed). */
export type RuntimeNode = {
  name: string;
  title: string;
  /** The node is connected: its runtimes can be changed. */
  online: boolean;
  /** The server is away: this is what was last known. */
  old?: true;
  view: RuntimesView | undefined;
  error: string | null;
};
export type RuntimesData = {
  nodes: RuntimeNode[];
  /** The first answers are not in yet. */
  loading: boolean;
  /** Which nodes there are is known. */
  settled: boolean;
  /** Why the nodes could not be read. */
  error: string | null;
  /** When this was last true (ms); null while connected. */
  since: number | null;
};

type Kept = { nodes: RuntimeNode[]; at: number };
const kept = new Map<string, Kept>();
/** Forgets what is kept (tests). */
export const forgetRuntimes = () => kept.clear();

function nodeOf(n: NodeSummary | null, snap: RuntimesListSnapshot | undefined): RuntimeNode {
  return {
    name: n?.name ?? "",
    title: n ? nodeTitle(n) : "",
    online: n ? n.connected : snap?.view?.stale !== true,
    view: snap?.view ?? undefined,
    error: snap?.status === "error" ? (snap.error ?? "It did not answer.") : null,
  };
}

/** Every node's runtimes of `profile`'s server; `connected`: the app reaches it. */
export function useRuntimes(profile: string, connected: boolean, enabled = true): RuntimesData {
  const api = useAxe();
  const listed = useHubNodes(enabled);
  const list = useMemo(() => listed.data ?? [], [listed.data]);
  const settled = !listed.isPending;
  // Also a node that is offline: its last report says what is on it.
  const names = list.length > 0 ? list.map((n) => n.name).sort() : enabled ? runtimeNodes(list, settled) : [];
  const asked = JSON.stringify(names);
  const subscribe = useCallback(
    (changed: () => void) => {
      const offs = (JSON.parse(asked) as string[]).map((node) => hubClientFor(api).subscribe({ kind: "runtimes.list", ...(node ? { node } : {}) }, changed));
      return () => offs.forEach((off) => off());
    },
    [api, asked],
  );
  const [version, setVersion] = useState(0);
  useEffect(() => {
    // The view may have answered before this effect ran.
    const off = subscribe(() => setVersion((n) => n + 1));
    void Promise.resolve().then(() => setVersion((n) => n + 1));
    return off;
  }, [subscribe]);
  const live = useMemo(() => {
    void version;
    const snap = (node: string) => hubClientFor(api).getSnapshot({ kind: "runtimes.list", ...(node ? { node } : {}) });
    return list.length > 0 ? list.map((n) => nodeOf(n, snap(n.name))) : (JSON.parse(asked) as string[]).map((node) => nodeOf(null, snap(node)));
  }, [api, list, asked, version]);
  const has = live.some((n) => n.view);
  const [lost, setLost] = useState<Kept | null>(null);
  const last = useRef<Kept | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (!connected) return void Promise.resolve().then(() => setLost(last.current ?? kept.get(profile) ?? null));
    void Promise.resolve().then(() => setLost(null));
    if (!has) return;
    const keep = () => {
      last.current = { nodes: live, at: Date.now() };
      kept.set(profile, last.current);
    };
    keep();
    // Connected, what is shown is current: the time it was last true is when that ends.
    return keep;
  }, [profile, connected, enabled, has, live]);
  const old = connected ? null : lost;
  const shown = old && !has ? old.nodes : live;
  const nodes = useMemo(() => (connected ? shown : shown.map((n) => ({ ...n, old: true as const }))), [connected, shown]);
  return {
    nodes,
    loading: connected && !has && !live.some((n) => n.error) && (!settled || live.length > 0),
    settled,
    error: listed.error?.message ?? null,
    since: connected ? null : (old?.at ?? null),
  };
}

// ---- rows --------------------------------------------------------------------

export type Fix = "login" | "install" | "switch" | "check" | "retry";
export type RuntimeRow = {
  id: string;
  r: RuntimeReport;
  node: RuntimeNode;
  title: string;
  group: "fix" | "working" | "off" | "offline";
  /** What is wrong; null while it works. */
  problem: string | null;
  fix: Fix | null;
  /** Its last login check failed though it still counts as working: the node keeps its state then. */
  failed: { message: string; at: number } | null;
  /** Who runs on it, and how much is running now. */
  facts: string[];
};

/** A limit that is over sooner than this is waited out (Retry); a longer one is worth moving the bots. */
const SOON_S = 6 * 3600;

/** The one thing that gets it to work again. */
export function fixOf(r: RuntimeReport, now = Date.now() / 1000): Fix | null {
  if (r.state === "installing" || r.state === "disabled") return null;
  if (r.state === "not_installed") return "install";
  if (r.pending || r.state === "needs_login") return "login";
  if (r.out_of_credit) return "check";
  if (r.state === "limited") return runtimeUses(r).primary.length > 0 && (r.until === null || r.until - now > SOON_S) ? "switch" : "retry";
  if (r.state === "degraded") return "retry";
  return r.healthy === false ? "check" : null;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** When something is over, as short as it is clear: the time today, else with its day. */
export function when(at: number, now = Date.now()): string {
  const d = new Date(at * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString([], at * 1000 - now < 6 * 86_400_000 && at * 1000 > now ? { weekday: "short" } : { month: "short", day: "numeric" })} ${time}`;
}

/** `r` with the bots that only may move to this node as fallbacks: the server
 * counts a bot on each of its nodes, and it lives on the first. */
function homeUses(r: RuntimeReport, node: string, bots: readonly BotSummary[]): RuntimeReport {
  const u = runtimeUses(r);
  const away = new Set(bots.filter((b) => node && (b.allowed_nodes?.length ?? 0) > 1 && b.allowed_nodes![0].replace(/^node:/, "") !== node).map((b) => b.name));
  if (![...u.primary, ...u.backup].some((b) => away.has(b))) return r;
  const at = (role: string, names: string[]) => (names.length > 0 ? [`${role} of ${names.join(", ")}`] : []);
  const home = (names: string[]) => names.filter((b) => !away.has(b));
  const moved = [...u.primary, ...u.backup].filter((b) => away.has(b));
  return { ...r, uses: [...at("primary", home(u.primary)), ...at("backup", home(u.backup)), ...at("fallback", [...u.fallback, ...moved].filter((b, i, all) => all.indexOf(b) === i)), ...(u.tasks ? ["tasks"] : [])] };
}

export function rowsOf(nodes: readonly RuntimeNode[], bots: readonly BotSummary[] = [], now = Date.now()): RuntimeRow[] {
  return nodes.flatMap((node) =>
    (node.view?.runtimes ?? []).map((reported): RuntimeRow => {
      const r = homeUses(reported, node.name, bots);
      const failed = r.state === "ok" && !r.pending ? (node.view?.failed_logins[r.name] ?? null) : null;
      const fix = failed ? "login" : fixOf(r, now / 1000);
      const cli = node.view?.clis[r.harness];
      const broken = fix !== null || r.state === "installing";
      const used = usesText(r);
      const problem = failed ? "login check failed" : broken ? problemOf(r, fix, cli?.percent, now) : null;
      return {
        id: `${node.name}/${r.name}`,
        r,
        node,
        title: r.display_name ?? display(r.name),
        group: !node.online ? "offline" : broken ? "fix" : r.state === "disabled" ? "off" : "working",
        problem,
        fix,
        failed,
        facts: [...(used ? [used] : []), ...(r.in_use > 0 ? [`${count(r.in_use, "run")} live`] : [])],
      };
    }),
  );
}

/** The colour of its dot; none while the server is away. */
export const toneOf = (row: RuntimeRow): "idle" | "ok" | "failed" | "warn" =>
  row.node.old || row.group === "offline" || row.group === "off" ? "idle" : !row.problem ? "ok" : row.fix === "login" || row.r.state === "degraded" || (row.r.healthy === false && row.r.state === "ok") ? "failed" : "warn";

/** What is wrong with it, in a few words. */
function problemOf(r: RuntimeReport, fix: Fix | null, percent: number | undefined, now: number): string {
  if (r.pending) return "waits for its first login";
  if (r.state === "installing") return `installing${percent !== undefined ? ` ${percent}%` : ""}`;
  if (r.state === "needs_login") return r.never_logged_in ? "no login yet" : "login expired";
  if (r.state === "limited" && !r.out_of_credit) return `${r.quota?.window ? `${windowName(r.quota.window).toLowerCase()} ` : ""}used up${r.until ? `, back ${when(r.until, now)}` : ""}`;
  return fix === "check" && !r.out_of_credit ? "not working" : stateText(r, (t) => when(t, now));
}

/** What the menu offers besides the one fix. */
export function menuOf(row: RuntimeRow) {
  const { r, node, fix } = row;
  const can = runtimeActions(r, node.view?.managed !== false);
  const missing = r.state === "not_installed" || r.state === "installing";
  const managed = can.remove;
  return {
    login: managed && can.login !== null && fix !== "login",
    check: managed && !missing && !r.pending && r.state !== "disabled" && fix !== "check",
    retry: managed && fix !== "retry" && (can.retry || (r.providers ?? []).some((p) => p.state === "out_of_credit" || p.state === "degraded")),
    upgrade: managed && can.upgrade,
    switch: managed && fix !== "switch" && runtimeUses(r).primary.length > 0,
    rename: managed && !r.pending && node.view?.can_set_display_name === true,
    cancel: managed && r.pending,
    remove: managed && !r.pending,
  };
}
