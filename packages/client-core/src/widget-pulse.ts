/**
 * `axe.pulse` where there is little room (the phone): its numbers, its graph
 * and its lists. Each client draws the graph itself; who runs what where comes
 * from pulse.ts, as on Desktop.
 */
import type { BotSummary, NodeSummary, TaskSummary } from "@axe-os/api-types";
import type { BotsListSnapshot, NodeMetricsSnapshot, NodesListSnapshot, RoutinesListSnapshot, RuntimesListSnapshot, ServicesListSnapshot, TasksListSnapshot, ViewSpec } from "@axe-os/data-hub";
import type { Block, Row, Tone } from "./blocks";
import { nodeStatus, nodeTitle, pctText, runtimeNodes } from "./nodes";
import { buildFlow, DONE_MS, groupTasks, nameStrands, ownerKey, plural, runCount, since, type Flow, type Strand, type TaskGroups } from "./pulse";
import { formatTaskStateLabel } from "./text";
import { waiting } from "./widget";

export type PulseData = {
  active?: TasksListSnapshot;
  nodes?: NodesListSnapshot;
  bots?: BotsListSnapshot;
  /** The finished tasks, for how many were done of late. */
  done?: TasksListSnapshot;
  services?: ServicesListSnapshot;
  routines?: RoutinesListSnapshot;
  [runtimes: `runtimes:${string}`]: RuntimesListSnapshot | undefined;
  [metrics: `metrics:${string}`]: NodeMetricsSnapshot | undefined;
};

/** What to read all the time. `done` is long: it is read only where it is shown, once and now and then. */
export const pulseReads = (d: PulseData): Record<string, ViewSpec> => ({
  active: { kind: "tasks.list", state: "active" },
  nodes: { kind: "nodes.list" },
  bots: { kind: "bots.list" },
  ...Object.fromEntries((d.nodes?.nodes ?? []).map((n) => [`metrics:${n.name}`, { kind: "node.metrics", node: n.name, range: "1h" }])),
});

/** Only the open page needs schedules and the runtimes of each node. */
export function pulsePageReads(d: PulseData): Record<string, ViewSpec> {
  const nodes = runtimeNodes(d.nodes?.nodes ?? [], d.nodes?.status === "ready" || d.nodes?.status === "error");
  return {
    ...pulseReads(d),
    services: { kind: "services.list" },
    routines: { kind: "routines.list" },
    ...Object.fromEntries(nodes.map((node) => [`runtimes:${node}`, { kind: "runtimes.list", ...(node ? { node } : {}) }])),
  };
}

export const PULSE_DONE = { kind: "tasks.list", state: "done", sort: "updated" } as const satisfies ViewSpec;

export type Pulse = {
  /** `loading` until the tasks or the nodes have answered; `error` when neither could be read. */
  state: "loading" | "ready" | "error";
  error: string | null;
  /** Null while not known. */
  runs: number | null;
  escalated: number | null;
  queued: number | null;
  nodesOn: string | null;
  /** `Live · 2 of 8 bots awake`. */
  line: string;
  bot: string;
  nodes: readonly NodeSummary[];
  tasks: TaskGroups;
  flow: Flow;
  strands: readonly Strand[];
};

const NO_NODES: readonly NodeSummary[] = [];
const NO_BOTS: readonly BotSummary[] = [];
const NO_TASKS: readonly TaskSummary[] = [];

const cpuOf = (d: PulseData, node: string) => d[`metrics:${node}`]?.series?.current?.cpu_percent ?? null;

export function pulseOf(d: PulseData, bot = ""): Pulse {
  const nodes = d.nodes?.nodes ?? NO_NODES;
  const bots = (d.bots?.bots ?? NO_BOTS).filter((b) => !b.archived && (!bot || b.name === bot));
  const tasks = d.active?.tasks ?? NO_TASKS;
  const nodesKnown = d.nodes?.status === "ready" || nodes.length > 0;
  const tasksKnown = d.active?.status === "ready" || tasks.length > 0;
  const samples = Object.fromEntries(nodes.map((n) => [n.name, d[`metrics:${n.name}`]?.series?.current]));
  const flow = buildFlow({ nodes, nodesReady: d.nodes?.status === "ready", samples, bots, tasks, done: [], only: bot });
  const groups = groupTasks(tasks, bot);
  // Runs are counted by the nodes' samples: known once each has answered.
  const sampled = nodesKnown && nodes.every((n) => !waiting(d[`metrics:${n.name}`], samples[n.name] ? 1 : 0));
  const runs = sampled ? runCount(flow.edges) : null;
  const awake = bots.filter((b) => b.live_run !== null).length;
  const failed = d.nodes?.status === "error" && d.active?.status === "error" && !nodesKnown && !tasksKnown;
  return {
    state: failed ? "error" : nodesKnown || tasksKnown ? "ready" : "loading",
    error: failed ? (d.active?.error ?? d.nodes?.error ?? null) : null,
    runs,
    escalated: tasksKnown ? groups.escalated.length : null,
    queued: tasksKnown ? groups.queued.length : null,
    nodesOn: nodesKnown ? `${nodes.filter((n) => n.connected).length}/${nodes.length}` : null,
    line: [runs === null ? "" : runs > 0 ? "Live" : "Idle", bots.length > 0 ? `${awake} of ${plural(bots.length, "bot")} awake` : ""].filter(Boolean).join(" · "),
    bot,
    nodes,
    tasks: groups,
    flow,
    strands: nameStrands(flow, { nodes, bots, tasks, services: d.services?.services ?? [] }),
  };
}

export type PulseEnd = { key: string; title: string; detail: string; tone: Tone; quiet: boolean };
export type PulseGraph = { bots: PulseEnd[]; nodes: PulseEnd[]; strands: readonly Strand[]; /** Bots at work or in need of a look that found no room. */ more: number };

/** The two sides of the graph: bots at work first, then those with an escalated task, then others up to `few`; at most `most`. */
export function pulseGraph(d: PulseData, p: Pulse, { few, most, nodes: mostNodes }: { few: number; most: number; nodes: number }): PulseGraph {
  const held = new Map<string, number>();
  for (const t of p.tasks.escalated) held.set(ownerKey(t.owner), (held.get(ownerKey(t.owner)) ?? 0) + 1);
  const rank = (a: Flow["agents"][number]) => (a.total > 0 ? 0 : held.has(a.key) ? 1 : 2);
  const all = [...p.flow.agents].sort((a, b) => rank(a) - rank(b));
  const need = all.filter((a) => rank(a) < 2).length;
  const shown = all.slice(0, Math.min(most, Math.max(few, need)));
  const load = new Map<string, number>();
  for (const e of p.flow.edges) load.set(e.node, (load.get(e.node) ?? 0) + 1);
  const nodes = p.nodes.filter((n) => n.connected || load.has(n.name)).sort((a, b) => Number(load.has(b.name)) - Number(load.has(a.name)));
  return {
    bots: shown.map((a) => {
      const escalated = held.get(a.key) ?? 0;
      const waits = a.queued.length;
      const detail = a.total ? plural(a.total, "run") : escalated ? `${escalated} escalated` : waits ? `${waits} queued` : a.bot?.state === "paused" ? "paused" : a.bot?.live_run != null ? "awake" : "idle";
      return { key: a.key, title: a.key, detail, tone: !a.total && escalated ? "failed" : a.total ? "ok" : "idle", quiet: !a.total && !escalated };
    }),
    nodes: nodes.slice(0, mostNodes).map((n) => {
      const cpu = cpuOf(d, n.name);
      return { key: n.name, title: nodeTitle(n), detail: cpu === null ? "" : `CPU ${pctText(Math.round(cpu))}`, tone: "ok", quiet: !load.has(n.name) };
    }),
    strands: p.strands,
    more: Math.max(0, need - shown.length),
  };
}

const taskRow = (t: TaskSummary, now: number): Row => ({
  key: String(t.id),
  mark: { task: t.state },
  state: formatTaskStateLabel(t.state),
  id: `#${t.id}`,
  title: t.title,
  where: ownerKey(t.owner),
  time: { text: since(t.updated_at, now), at: t.updated_at },
  action: { open: `task:${t.id}` },
});

/** Queued and blocked tasks listed under the ones that move or need a look. */
const QUEUED_ROWS = 10;

/** The four numbers, before the graph. */
export const pulseStats = (p: Pulse, live = true): Block => {
  const stat = (label: string, value: number | string | null, tone: Tone) => ({ label, value, mark: { tone: value === 0 ? "idle" : tone } as const });
  return { type: "stats", label: "Pulse", items: [stat(live ? "Runs live" : "Last known runs", p.runs, "ok"), stat("Escalated", p.escalated, "failed"), stat("Queued", p.queued, "idle"), stat("Nodes", p.nodesOn, "ok")] };
};

/** The lists after the graph: what goes on now, and the nodes. */
export function pulseLists(d: PulseData, p: Pulse, now: number): Block[] {
  const done = d.done?.status === "ready" || d.done?.tasks.length ? d.done!.tasks.filter((t) => (!p.bot || ownerKey(t.owner) === p.bot) && Date.parse(t.updated_at) >= now - DONE_MS).length : null;
  const { escalated, running, queued, blocked } = p.tasks;
  const rest = [...queued, ...blocked];
  const rows = [...escalated, ...running, ...rest.slice(0, QUEUED_ROWS)];
  const tasks: Block[] =
    d.active?.status === "error" && rows.length === 0
      ? [{ type: "notice", kind: "error", text: `Unable to load tasks: ${d.active.error ?? "unknown error"}`, action: { label: "Retry", action: { reload: "tasks" } } }]
      : waiting(d.active, rows.length)
        ? [{ type: "loading", label: "Loading tasks…", rows: 3 }]
        : rows.length === 0
          ? [{ type: "notice", kind: "empty", text: "No active tasks." }]
          : [
              { type: "list", of: "task", label: "Active tasks", rows: rows.map((t) => taskRow(t, now)) },
              ...(rest.length > QUEUED_ROWS ? [{ type: "notice", kind: "partial", text: `${rest.length - QUEUED_ROWS} more are waiting.` } as const] : []),
            ];
  const off = p.nodes.filter((n) => !n.connected).length;
  const nodes: Block[] =
    d.nodes?.status === "error" && p.nodes.length === 0
      ? [{ type: "notice", kind: "error", text: `Unable to load nodes: ${d.nodes.error ?? "unknown error"}`, action: { label: "Retry", action: { reload: "nodes" } } }]
      : waiting(d.nodes, p.nodes.length)
        ? [{ type: "loading", label: "Loading nodes…", rows: 2 }]
        : p.nodes.length === 0
          ? [{ type: "notice", kind: "empty", text: "No nodes yet." }]
          : [
              {
                type: "list",
                of: "node",
                label: "Nodes",
                rows: [...p.nodes]
                  .sort((a, b) => Number(b.connected) - Number(a.connected) || nodeTitle(a).localeCompare(nodeTitle(b)))
                  .map((n): Row => {
                    const { word, tone } = nodeStatus(n);
                    const cpu = cpuOf(d, n.name);
                    return { key: n.name, mark: { tone: n.connected ? tone : "idle" }, state: word === "Online" && cpu !== null ? `CPU ${pctText(Math.round(cpu))}` : word, title: nodeTitle(n) };
                  }),
              },
            ];
  return [
    { type: "section", key: "now", title: "Now", ...(done === null ? {} : { aside: `${done} done in the last 3 h` }), blocks: tasks },
    { type: "section", key: "nodes", title: "Nodes", ...(off > 0 ? { aside: `${off} offline` } : {}), blocks: nodes },
  ];
}

export function pulseFilter(d: PulseData, bot: string): Block {
  const names = new Set((d.bots?.bots ?? []).filter((b) => !b.archived).map((b) => b.name));
  if (bot) names.add(bot);
  const options = [{ value: "", label: "All bots" }, ...[...names].sort().map((value) => ({ value, label: value }))];
  return { type: "filters", items: [{ kind: "select", key: "bot", label: "Bot", value: bot, options }] };
}
