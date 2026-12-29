/**
 * What the `axe.pulse` overview shows of the live work (pure, no DOM): who
 * runs what on which node, the work around it, and how wide each part of the
 * graph may be. `pulse-canvas.ts` draws it.
 */
import { nodeTitle } from "@axe-os/client-core";
import type { BotSummary, NodeSample, NodeSummary, ServiceSummary, TaskSummary } from "@axe-os/api-types";

/** Finished work stays on screen this long. */
export const DONE_MS = 3 * 3600_000;
/** The row of tasks and runs no bot owns. */
export const NO_BOT = "no bot";

export type Finished = { task: TaskSummary; at: number; fresh: boolean };

/** `bot:cos` reads `cos`; a task or run without an owner reads "no bot". */
export function ownerKey(owner: string | null | undefined): string {
  const name = owner?.startsWith("bot:") ? owner.slice(4) : (owner ?? "");
  return !name || name === "human" || name === "unowned" ? NO_BOT : name;
}

export const nodeId = (node: string | null | undefined) => (node ?? "").replace(/^node:/, "");
/**
 * Where work on node `id` belongs: that node, `""` for no node (never placed,
 * or its node was removed: the list leaves those out), or null while the list
 * is not `ready` and cannot tell.
 */
export function placeOf(nodes: readonly NodeSummary[], ready: boolean, id: string): string | null {
  return !id || nodes.some((n) => n.name === id) ? id : ready ? "" : null;
}
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `40s`, `5m`, `3h`, `2d`. */
export function age(seconds: number): string {
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

/** How long ago `at` was; under a minute reads "now". */
export function since(at: string | number | undefined, now: number): string {
  const s = (now - (typeof at === "number" ? at : Date.parse(at ?? ""))) / 1000;
  return Number.isFinite(s) && s < 60 ? "now" : age(s);
}

/** A task's state as the graph and the list group it: a pending task that waits on another one is blocked. */
export function workState(t: Pick<TaskSummary, "state" | "status">): "running" | "queued" | "blocked" | "escalated" | "done" {
  if (t.state === "in_progress") return "running";
  if (t.state === "escalated") return "escalated";
  if (t.state === "done") return "done";
  if (t.state === "waiting" || t.state === "blocked" || t.status === "blocked") return "blocked";
  return "queued";
}

type Dep = TaskSummary["deps"]["blocks"][number];
/** Open dependencies only: a finished prerequisite no longer holds anything. */
export const openDeps = (list: readonly Dep[] | undefined) => (list ?? []).filter((d) => d.state !== "done");

export type Agent = {
  key: string;
  bot: BotSummary | null;
  /** Live runs: task runs, bot sessions and services. */
  task: number;
  session: number;
  service: number;
  total: number;
  queued: TaskSummary[];
  blocked: TaskSummary[];
};
export type Edge = { node: string; agent: string; task: number; session: number; service: number };
export type Flow = {
  agents: Agent[];
  edges: Edge[];
  /** Escalated tasks by the node that holds them (`""`: on no node, see `placeOf`). */
  escalated: Map<string, TaskSummary[]>;
  /** Tasks done in the last hours by node, newest first; those on no node only beside escalated ones. */
  done: Map<string, Finished[]>;
};
export type Samples = Readonly<Record<string, NodeSample | null | undefined>>;

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => void (m.get(k)?.push(v) ?? m.set(k, [v]));

/**
 * The graph's model. Strands are real: each node's newest sample counts its
 * live runs per owner. `only` narrows it to one bot.
 */
export function buildFlow(input: {
  nodes: readonly NodeSummary[];
  /** The node list was read: work on a node it lacks is on no node. Until then that work is left out. */
  nodesReady: boolean;
  samples: Samples;
  bots: readonly BotSummary[];
  tasks: readonly TaskSummary[];
  done: readonly Finished[];
  only?: string;
}): Flow {
  const { nodes, samples, only } = input;
  const place = (t: TaskSummary) => placeOf(nodes, input.nodesReady, nodeId(t.pinned_node));
  const agents = new Map<string, Agent>();
  const agent = (key: string) => {
    let a = agents.get(key);
    if (!a) agents.set(key, (a = { key, bot: null, task: 0, session: 0, service: 0, total: 0, queued: [], blocked: [] }));
    return a;
  };
  const shown = (key: string) => !only || key === only;
  if (only) agent(only);
  for (const b of input.bots) if (!b.archived && shown(b.name)) agent(b.name).bot = b;

  const edges: Edge[] = [];
  for (const n of nodes) {
    const runs = samples[n.name]?.runs;
    if (!runs) continue;
    const per = new Map<string, Edge>();
    const add = (counts: Record<string, number> | undefined, kind: "task" | "session" | "service") => {
      for (const [owner, count] of Object.entries(counts ?? {})) {
        const key = ownerKey(owner);
        if (!(count > 0) || !shown(key)) continue;
        const a = agent(key);
        a[kind] += count;
        a.total += count;
        let e = per.get(key);
        if (!e) per.set(key, (e = { node: n.name, agent: key, task: 0, session: 0, service: 0 }));
        e[kind] += count;
      }
    };
    add(runs.task, "task");
    add(runs.bot, "session");
    add(runs.service, "service");
    add(runs.scheduled, "service");
    edges.push(...per.values());
  }

  const escalated = new Map<string, TaskSummary[]>();
  for (const t of [...input.tasks].sort((a, b) => a.id - b.id)) {
    const key = ownerKey(t.owner);
    const state = workState(t);
    if (!shown(key) || state === "running" || state === "done") continue;
    const a = agent(key);
    // An escalated task already ran, so it sits with the node that holds it.
    if (state === "escalated") {
      const at = place(t);
      if (at !== null) push(escalated, at, t);
    } else a[state].push(t);
  }
  // Tasks that wait on another task sit nearest their bot, the ones held by themselves past them.
  for (const a of agents.values()) a.blocked.sort((x, y) => Number(x.state !== "pending") - Number(y.state !== "pending"));
  const done = new Map<string, Finished[]>();
  for (const d of input.done) {
    const at = shown(ownerKey(d.task.owner)) ? place(d.task) : null;
    // Finished work alone draws no row for no node.
    if (at || (at === "" && escalated.has(""))) push(done, at, d);
  }

  const rank = (a: Agent) => (a.total ? 0 : a.bot?.live_run != null ? 1 : a.bot?.state === "paused" ? 3 : 2);
  const waits = (a: Agent) => a.queued.length + a.blocked.length;
  const list = [...agents.values()].sort((a, b) => rank(a) - rank(b) || b.total - a.total || waits(b) - waits(a) || a.key.localeCompare(b.key));
  return { agents: list, edges, escalated, done };
}

export const runCount = (edges: readonly Edge[]) => edges.reduce((n, e) => n + e.task + e.session + e.service, 0);

/** One line per live run, with what it is. */
export type Strand = { node: string; agent: string; title: string; detail: string; task: TaskSummary | null };

/** Names each strand: its task, its bot session or its service. */
export function nameStrands(
  flow: Flow,
  input: { nodes: readonly NodeSummary[]; bots: readonly BotSummary[]; tasks: readonly TaskSummary[]; services: readonly ServiceSummary[] },
): Strand[] {
  const running = new Map<string, TaskSummary[]>();
  for (const t of [...input.tasks].sort((a, b) => a.id - b.id)) if (t.state === "in_progress") push(running, ownerKey(t.owner), t);
  const services = new Map<string, string[]>();
  for (const s of input.services) if (s.status.state === "running") push(services, `${serviceOwner(s)}@${serviceNode(s)}`, s.name);
  const out: Strand[] = [];
  for (const e of flow.edges) {
    const where = nodeName(input.nodes, e.node);
    const live = input.bots.find((b) => b.name === e.agent)?.live_run;
    for (let i = 0; i < e.session; i++)
      out.push({ node: e.node, agent: e.agent, title: `${e.agent} bot session`, detail: `${live != null ? `run #${live} · ` : ""}on ${where}`, task: null });
    for (let i = 0; i < e.task; i++) {
      // The task placed on this node, else one whose node is not known.
      const list = running.get(e.agent) ?? [];
      const here = list.findIndex((t) => nodeId(t.pinned_node) === e.node);
      const at = here >= 0 ? here : list.findIndex((t) => !t.pinned_node);
      const task = at >= 0 ? list.splice(at, 1)[0]! : null;
      out.push({
        node: e.node,
        agent: e.agent,
        title: task ? `#${task.id} ${task.title}` : `${e.agent} task run`,
        detail: task ? `${e.agent} · task run on ${where}` : `on ${where}`,
        task,
      });
    }
    for (let i = 0; i < e.service; i++)
      out.push({
        node: e.node,
        agent: e.agent,
        title: services.get(`${e.agent}@${e.node}`)?.shift() ?? `${e.agent} service`,
        detail: `${e.agent} · service on ${where}`,
        task: null,
      });
  }
  return out;
}

export const serviceOwner = (s: ServiceSummary) => ownerKey(s.owner || s.bot);
export const serviceNode = (s: ServiceSummary) => nodeId(s.status.dispatcher || s.node);

/** A node's name; one not in the list keeps a short id. */
export function nodeName(nodes: readonly NodeSummary[], id: string): string {
  const n = nodes.find((x) => x.name === id);
  if (n) return nodeTitle(n);
  if (!id) return "No node";
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? id.slice(0, 8) : id;
}

/** What a bot is doing, under its name. */
export function agentDetail(a: Agent): string {
  const parts: string[] = [];
  if (a.session) parts.push(a.session === 1 ? "bot awake" : `${a.session} bot sessions`);
  else if (a.bot?.live_run != null) parts.push("bot awake");
  if (a.task) parts.push(plural(a.task, "task run"));
  if (a.service) parts.push(plural(a.service, "service"));
  if (parts.length === 0) parts.push(a.bot?.state === "paused" ? "paused" : "idle");
  return parts.join(" · ");
}

// ---- Widths ----------------------------------------------------------------

/** Queued and escalated tasks stay in one row up to this many dots. */
export const ROW = 12;
/** Dot spacing in the folded blocks of blocked and finished work, and the fork before them. */
export const FOLD = 11;
export const FORK = 18;
const NARROW = 640;

/** Rows of a folded block. */
export const foldRows = (n: number) => (n <= 3 ? 1 : n <= 8 ? 2 : n <= 24 ? 3 : 4);
const foldCols = (n: number) => Math.ceil(n / foldRows(n));

export type Zones = {
  /** Spacing of the queued and escalated dots. */
  step: number;
  /** Rows that many queued or escalated dots take. */
  rows: (n: number) => number;
  /** Widths of the queued and escalated dots. */
  queued: number;
  escalated: number;
  /** Columns the finished block gets. */
  doneCols: number;
  /** Widths of the bots' and the nodes' columns, and of a node's label. */
  left: number;
  right: number;
  nodeLabel: number;
};

/**
 * The graph's column widths. Widths follow the focus: queued and escalated
 * work stays in one row up to `ROW` dots, blocked and finished work folds into
 * blocks at the two ends. When the pane is tight, finished work gives way
 * before those rows fold. Every zone starts at the same x on each row, so the
 * columns line up.
 */
export function zones({ agents, escalated, done }: Flow, width: number, labelWidth: number): Zones {
  const narrow = width < NARROW;
  const nodeLabel = Math.min(labelWidth, narrow ? 96 : 150);
  const agentLabel = narrow ? 112 : 152;
  const most = (l: number[]) => l.reduce((a, b) => Math.max(a, b), 0);
  // Even steps: a single task coming or going moves nothing.
  const even = (n: number) => n + (n % 2);
  const queuedCounts = agents.map((a) => a.queued.length);
  const escalatedCounts = [...escalated.values()].map((l) => l.length);
  const blockedCols = most(agents.map((a) => foldCols(a.blocked.length)));
  const allDone = most([...done.values()].map((l) => foldCols(l.length)));

  const plan = (step: number, extra: number, keep: number): Zones => {
    // Three or fewer never fold.
    const rows = (n: number) => Math.max(1, Math.min(3, Math.ceil(n / ROW) + extra, Math.ceil(n / 3)));
    const cols = (l: number[]) => even(most(l.map((n) => Math.ceil(n / rows(n)))));
    const queuedCols = cols(queuedCounts);
    const queued = queuedCols ? Math.max(narrow ? 1 : 3, queuedCols) * step : 0;
    const held = cols(escalatedCounts) * step;
    const left = agentLabel + 32 + queued + (blockedCols ? FORK + blockedCols * FOLD : 0);
    const base = nodeLabel + 34 + held;
    const fit = Math.floor((width * 0.7 - left - base - FORK) / FOLD);
    const doneCols = Math.max(Math.min(allDone, keep), Math.min(allDone, fit));
    return { step, rows, queued, escalated: held, doneCols, left, right: base + (doneCols ? FORK + doneCols * FOLD : 0), nodeLabel };
  };
  // Per step: dot spacing, extra rows, and how many finished columns must fit.
  const steps: [number, number, number][] = [
    [18, 0, allDone],
    [15, 0, allDone],
    [15, 0, 4],
    [13, 0, 4],
    [13, 1, 4],
    [13, 2, 4],
  ];
  let z = plan(...steps[0]!);
  for (const s of steps) {
    z = plan(...s);
    if (width - z.left - z.right >= width * 0.3) break;
  }
  // Too narrow for all of it: the finished block gives way first, then the blocked one.
  const middle = Math.max(40, width * 0.12);
  const over = () => z.left + z.right + middle - width;
  if (over() > 0) z.right -= Math.min(over(), z.doneCols ? FORK + z.doneCols * FOLD : 0);
  if (over() > 0) z.left -= Math.min(over(), blockedCols ? (blockedCols - 1) * (FOLD - 5) : 0);
  return { ...z, left: Math.round(z.left), right: Math.round(z.right) };
}

/** A cron line in a word or two. */
export function cronWords(cron: string): string {
  const f = cron.trim().split(/\s+/);
  if (f.length < 5) return "";
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string];
  const step = (x: string) => /^(?:\*|\d+-\d+)\/(\d+)$/.exec(x)?.[1];
  const anyDay = dom === "*" && mon === "*";
  if (anyDay && dow === "*") {
    if (h === "*") {
      if (m === "*") return "every minute";
      if (step(m)) return `every ${step(m)} min`;
      return /^\d+$/.test(m) ? "hourly" : `${m.split(",").length}× an hour`;
    }
    if (step(h)) return `every ${step(h)} h`;
    if (/^\d+$/.test(m) && /^[\d,]+$/.test(h)) {
      const n = h.split(",").length;
      return n === 1 ? "daily" : `${n}× a day`;
    }
  }
  if (anyDay && /^\d+$/.test(h)) return /^(1-5|MON-FRI)$/i.test(dow) ? "weekdays" : /^\w+$/.test(dow) ? "weekly" : "some days";
  return dow === "*" && mon === "*" && /^\d+$/.test(dom) ? "monthly" : "custom";
}
