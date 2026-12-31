/**
 * For tests only: made-up data for the widgets made of blocks, and what a
 * client must show of any blocks. Desktop and the phone draw the same samples:
 * the same words, and the same things to press (`textsOf`, `actionsOf`).
 */
import type { BotRun, NodeSample, NodeSummary, RuntimeReport, Service, TaskRun, TaskSummary } from "@axe-os/api-types";
import { mergeRuns, selectTasks, serviceSummaries } from "@axe-os/data-hub";
import type { Action, Block, Filter } from "./blocks";
import type { Values, WidgetData } from "./widget";
import { widgetOf, type DescribedWidgetId } from "./widgets";

export const SAMPLE_NOW = Date.parse("2026-12-28T09:41:00Z");
const at = (minutesAgo: number) => new Date(SAMPLE_NOW - minutesAgo * 60_000).toISOString();
const GIB = 2 ** 30;

const task = (id: number, title: string, state: string, owner: string, minutesAgo: number, labels: string[] = []) =>
  ({ id, title, state, status: state, owner: `bot:${owner}`, labels, repos: [], created_at: at(9999), updated_at: at(minutesAgo) }) as unknown as TaskSummary;
export const sampleTasks = [
  task(402, "Release 4.2", "escalated", "cos", 3, ["release"]),
  task(418, "Speed up the booking calendar", "in_progress", "harbor", 6, ["calendar"]),
  task(423, "Offline map for instructors", "in_progress", "atlas", 21),
  task(421, "Calendar sync drops the last day", "pending", "harbor", 70, ["calendar"]),
  task(409, "Move old-laptop out of the fleet", "waiting", "cos", 7200),
  task(390, "Match November invoices", "done", "ledger", 46),
];

export const sampleTaskRuns = [
  { id: 77, task_id: 418, agent: "claude-1", started_at: at(5), ended_at: null, exit_code: null, end_reason: null, live: true, current_activity: "Time the calendar on a copy" },
  { id: 76, task_id: 423, agent: "codex-1", started_at: at(60), ended_at: at(50), exit_code: 1, end_reason: "exit", live: false, current_activity: null },
] as unknown as TaskRun[];
export const sampleBotRuns = [
  { id: 90, bot: "harbor", context: "axe_chat:2", agent: "claude-1", started_at: at(12), ended_at: at(10), exit_code: 0, stop_reason: "exit", live: false, current_activity: null },
  { id: 89, bot: "ledger", context: "background", agent: "claude-2", started_at: at(300), ended_at: at(299), exit_code: null, stop_reason: "reconciled", live: false, current_activity: null },
  // An old one, from before runs had a context.
  { id: 12, bot: "scout", context: null, agent: "claude-2", started_at: at(9000), ended_at: at(8999), exit_code: 0, stop_reason: "exit", live: false, current_activity: null },
] as unknown as BotRun[];

export const sampleNodes = [
  { name: "office-mini", state: "active", connected: true },
  { name: "old-laptop", state: "active", connected: false },
] as unknown as NodeSummary[];
export const sampleLoad = {
  cpu_percent: 26,
  cpu_cores: 8,
  cpu_used_cores: 2.1,
  mem_used_bytes: 21 * GIB,
  mem_total_bytes: 32 * GIB,
  disk_free_bytes: 60 * GIB,
  disk_total_bytes: 500 * GIB,
  runs: { task: { "bot:harbor": 2 }, bot: { harbor: 1 }, service: { web: 1 }, scheduled: {} },
  node_version: "0.18.0 (abcdef)",
} as unknown as NodeSample;
export const sampleRuntimes = [
  { name: "claude-1", harness: "claude-code", state: "ok", healthy: true },
  { name: "codex-1", display_name: "Team account", harness: "codex", state: "needs_login", last_failure: { message: "The sign-in ran out" } },
] as unknown as RuntimeReport[];

export const sampleServices = [
  { bot: "cos", name: "web", command: "run", enabled: true, node: "office-mini", status: { state: "running", restarts: 0, failures: 0, started_at: at(180) } },
  { bot: "cos", name: "worker", command: "run", enabled: true, node: "office-mini", status: { state: "backoff", restarts: 5, failures: 5, crash_loop_since: at(20), next_start_at: at(-1), last_exit: "exit 1" } },
] as unknown as Service[];

const ready = { status: "ready", error: null } as const;
const tasksIn = (state?: string) => ({ kind: "tasks.list", ...ready, ...selectTasks(state === "active" ? sampleTasks.filter((t) => t.state !== "done") : sampleTasks, { kind: "tasks.list", ...(state ? { state } : {}) }) });
const runsNow = { kind: "runs.list", ...ready, runs: mergeRuns(sampleTaskRuns, sampleBotRuns, { kind: "runs.list" }) };
const titles = { kind: "refs.batch", ...ready, refs: Object.fromEntries(sampleTasks.map((t) => [`task:${t.id}`, { ref: `task:${t.id}`, found: true, title: t.title }])) };
const runtimesNow = { kind: "runtimes.list", ...ready, view: { runtimes: sampleRuntimes, harnesses: [], not_installed: [], clis: {}, failed_logins: {} } };
const refused = { status: "error", error: "403 forbidden" };

const widget = (name: string, id: DescribedWidgetId, data: object, settings: Values = {}) => {
  const w = widgetOf(id)!;
  if (w.custom) throw new Error(`${id} is not made of blocks`);
  return { name, blocks: w.describe(data as WidgetData, { ...w.defaults, ...settings }, SAMPLE_NOW) };
};

/** Every kind of block at least once, with every field one can have. */
const every: Block[] = [
  { type: "text", text: "Two people read this" },
  { type: "section", title: "Outer", aside: "Unavailable", blocks: [{ type: "section", key: "in", title: "Inner", aside: 4, blocks: [{ type: "log", label: "Its log", text: "first line\nlast line" }] }] },
  {
    type: "list",
    of: "thing",
    label: "Things",
    rows: [{ key: "a", mark: { tone: "warn" }, state: "Late", id: "#1", name: "harbor", title: "A thing", whole: true, by: "cos", detail: "why it is late", where: "office-mini", took: "5m", time: { text: "2h ago" }, action: { set: { open: undefined } }, inside: [{ type: "text", text: "what is in it", quiet: true }] }],
  },
  { type: "notice", kind: "partial", text: "Showing 1 of 3" },
];

export const widgetSamples: { name: string; blocks: readonly Block[] }[] = [
  widget("tasks", "axe.tasks", { list: tasksIn("active"), active: tasksIn("active") }),
  widget("tasks, narrowed to none", "axe.tasks", { list: { ...tasksIn("active"), tasks: [], total: 0 }, active: tasksIn("active") }, { filter: "escalated", owner: "bot:harbor", label: "calendar", sort: "id" }),
  widget("tasks, refused", "axe.tasks", { list: { ...tasksIn(), ...refused, tasks: [], total: 0 } }),
  widget("tasks, on their way", "axe.tasks", {}),
  widget("runs", "axe.runs", { runs: runsNow, titles }),
  widget("runs of bots", "axe.runs", { runs: runsNow, titles }, { source: "bot" }),
  widget("runs, none", "axe.runs", { runs: { ...runsNow, runs: [] } }),
  widget("fleet", "axe.fleet", { nodes: { kind: "nodes.list", ...ready, nodes: sampleNodes }, "metrics:office-mini": { kind: "node.metrics", ...ready, series: { current: sampleLoad } }, "metrics:old-laptop": { kind: "node.metrics", ...ready, series: { current: null } }, "runtimes:office-mini": runtimesNow }),
  widget("fleet, refused", "axe.fleet", { nodes: { kind: "nodes.list", ...refused, nodes: [] }, "runtimes:": { ...runtimesNow, ...refused, view: null } }),
  widget("services", "axe.services", { services: { kind: "services.list", ...ready, services: serviceSummaries(sampleServices) }, "log:web": { kind: "service.logs", name: "web", ...ready, log: { text: "listening\n", unavailable: null } } }, { open: "web" }),
  { name: "every block", blocks: every },
];

const chosen = (f: Filter) => (f.kind === "search" ? [] : f.kind === "pills" ? f.options.map((o) => o.label) : f.options.filter((o) => o.value === f.value).map((o) => o.label));

/** Every word the blocks say, in the order of the blocks. */
export function textsOf(blocks: readonly Block[]): string[] {
  const all = blocks.flatMap((b): (string | number | null | undefined)[] => {
    switch (b.type) {
      case "stats":
        return b.items.flatMap((s) => [s.label, s.value ?? "–"]);
      case "filters":
        return b.items.flatMap(chosen);
      case "list":
        return b.rows.flatMap((r) => [r.id, r.name, r.title, r.by, r.detail, r.state, r.where, r.took, r.time?.text, ...textsOf(r.inside ?? [])]);
      case "cards":
        return b.items.flatMap((c) => [c.title, c.state, c.note, ...textsOf(c.blocks)]);
      case "bars":
        return b.items.flatMap((i) => [i.label, i.text, i.detail]);
      case "section":
        return [b.title, b.aside, ...textsOf(b.blocks)];
      case "notice":
        return [b.text, b.action?.label];
      case "text":
      case "log":
        return [b.text];
      case "loading":
        return [b.label];
    }
  });
  return partsOf(all.map((t) => String(t ?? "")));
}

/** Words as they are compared: one client may join with a dot what another sets apart. */
export const partsOf = (texts: readonly string[]): string[] => texts.flatMap((t) => t.split(" · ")).map((t) => t.trim()).filter(Boolean);

/** What pressing each thing does, in the order of the blocks. A list to choose from (`select`) and the search box are apart: `filtersOf`. */
export function actionsOf(blocks: readonly Block[]): Action[] {
  return blocks.flatMap((b): Action[] => {
    switch (b.type) {
      case "filters":
        return b.items.flatMap((f) => (f.kind === "pills" ? f.options.map((o) => ({ set: { [f.key]: o.value } })) : []));
      case "list":
        return b.rows.flatMap((r) => [...(r.action ? [r.action] : []), ...actionsOf(r.inside ?? [])]);
      case "cards":
        return b.items.flatMap((c) => actionsOf(c.blocks));
      case "section":
        return actionsOf(b.blocks);
      case "notice":
        return b.action ? [b.action.action] : [];
      default:
        return [];
    }
  });
}

export const filtersOf = (blocks: readonly Block[]): Filter[] => blocks.flatMap((b) => (b.type === "filters" ? b.items : []));
