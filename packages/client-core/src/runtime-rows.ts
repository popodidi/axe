/**
 * Every node's runtimes as rows: who runs on them, what is wrong on top, the
 * one thing that fixes it, and which of them a bot runs on.
 */
import type { BotSummary, NodeSummary, RuntimeReport, RuntimesView } from "@axe-os/api-types";
import type { RuntimesListSnapshot } from "@axe-os/data-hub";
import { nodeTitle } from "./nodes";
import { display, runtimeActions, runtimeUses, stateText, usesText, windowName } from "./runtimes";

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

export function runtimeNode(n: NodeSummary | null, snap: RuntimesListSnapshot | undefined): RuntimeNode {
  return {
    name: n?.name ?? "",
    title: n ? nodeTitle(n) : "",
    online: n ? n.connected : snap?.view?.stale !== true,
    view: snap?.view ?? undefined,
    error: snap?.status === "error" ? (snap.error ?? "It did not answer.") : null,
  };
}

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

// ---- what a bot runs on --------------------------------------------------------

const bare = (node: string) => node.replace(/^node:/, "");
/** The nodes it may run on, its home first; empty: the server does not say. */
export const nodesOf = (b: { allowed_nodes?: string[]; node?: string }): string[] => {
  const all = (b.allowed_nodes?.length ? b.allowed_nodes : b.node ? [b.node] : []).map(bare);
  return all.filter((n) => n !== "none" && n !== "default");
};
/** The runtimes of the node a bot lives on. */
export function homeRuntimes(b: { allowed_nodes?: string[]; node?: string }, rows: readonly RuntimeRow[], data: { nodes: readonly RuntimeNode[] }): RuntimeRow[] {
  const home = nodesOf(b)[0] ?? (data.nodes.length === 1 ? data.nodes[0]!.name : undefined);
  return rows.filter((r) => r.node.name === home || r.node.name === "");
}
/** The one a bot's `agent` or `backup` names: a runtime, or a harness. */
export const runtimeNamed = (rows: readonly RuntimeRow[], name: string) => rows.find((r) => r.r.name === name) ?? rows.find((r) => r.r.harness === name || r.r.harness.startsWith(`${name}-`));

/** A node's title; two with the same one also show their ids. */
export function place(runtimes: { nodes: readonly RuntimeNode[] }, name: string): string {
  const title = runtimes.nodes.find((n) => n.name === name)?.title || name;
  return title !== name && runtimes.nodes.some((n) => n.name !== name && (n.title || n.name) === title) ? `${title} (${name.slice(0, 8)})` : title;
}
