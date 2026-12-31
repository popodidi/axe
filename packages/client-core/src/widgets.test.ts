/** What the described widgets say, for the same data in every client. */
import { mergeRuns, selectTasks, serviceSummaries, type NodeMetricsSnapshot, type NodesListSnapshot, type RuntimesListSnapshot, type ServiceLogsSnapshot } from "@axe-os/data-hub";
import type { BotRun, NodeSample, NodeSeries, NodeSummary, RuntimeReport, Service, TaskRun, TaskSummary } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import type { Block, BlockOf, BlockType, DescribedWidget, Values, Widget, WidgetData } from "./index";
import { fleet, runs, RUNS_LIMIT, services, tasks, widgetHeading, WIDGETS } from "./index";

const NOW = Date.parse("2026-12-21T10:00:00Z");
const GIB = 2 ** 30;

const say = (w: DescribedWidget, data: object, settings: Values = w.defaults) => w.describe(data as WidgetData, settings, NOW);
const head = (w: DescribedWidget, data: object, settings: Values = w.defaults) => w.head(data as WidgetData, settings);
const reads = (w: DescribedWidget, data: object, settings: Values = w.defaults) => w.reads(settings, data as WidgetData);
/** Every block of a type, also those inside others. */
function all<T extends BlockType>(blocks: readonly Block[], type: T): BlockOf<T>[] {
  return blocks.flatMap((b): BlockOf<T>[] => [
    ...(b.type === type ? [b as BlockOf<T>] : []),
    ...(b.type === "section" ? all(b.blocks, type) : b.type === "cards" ? b.items.flatMap((c) => all(c.blocks, type)) : []),
  ]);
}
const types = (blocks: readonly Block[]) => blocks.map((b) => b.type);
const stats = (blocks: readonly Block[]) => all(blocks, "stats")[0]!.items.map((s) => [s.label, s.value]);

const service = (name: string, over: object = {}) =>
  ({
    bot: "cos",
    name,
    command: "run",
    enabled: true,
    status: { state: "running", restarts: 0, failures: 0, started_at: "2026-12-21T07:00:00Z" },
    node: "node-a",
    ...over,
  }) as unknown as Service;
const SERVICES = {
  kind: "services.list" as const,
  status: "ready" as const,
  error: null,
  services: serviceSummaries([
    service("web"),
    service("worker", {
      status: { state: "backoff", restarts: 5, failures: 5, crash_loop_since: "2026-12-21T09:40:00Z", next_start_at: "2026-12-21T10:01:00Z", last_exit: "exit 1" },
    }),
    service("digest", { schedule: { cron: "0 8 * * *", timezone: "UTC" }, status: { state: "scheduled", restarts: 0, failures: 0, next_run_at: "2026-12-21T10:30:00Z" } }),
  ]),
};

describe("Services", () => {
  it("says each service with its state, place and time, a failing one with why", () => {
    const blocks = say(services, { services: SERVICES });
    expect(types(blocks)).toEqual(["stats", "filters", "list"]);
    expect(stats(blocks)).toEqual([["Running", 1], ["Scheduled", 1], ["Failing", 1], ["Stopped", 0]]);
    const [digest, web, worker] = all(blocks, "list")[0]!.rows;
    expect(digest).toMatchObject({ state: "Scheduled", mark: { tone: "idle" }, time: { text: "next in 30m" } });
    expect(web).toEqual({
      key: "web",
      mark: { tone: "ok" },
      state: "Running",
      title: "web",
      by: "cos",
      detail: "",
      where: "node-a",
      time: { text: "up 3h" },
      action: { set: { open: "web" } },
      inside: null,
    });
    expect(worker).toMatchObject({ state: "Crash looping", mark: { tone: "failed" }, detail: "last exit 1 · 5 restarts", time: { text: "restart in 1m" } });
    expect(head(services, { services: SERVICES })).toEqual({ title: "All", state: "ready", badge: { text: "1 failing", tone: "danger" }, spoken: "3 services" });
  });

  it("reads and shows the log of the open row only while it is in the list", () => {
    const open = { filter: "all", open: "web" };
    expect(reads(services, { services: SERVICES }, open)).toHaveProperty("log:web", { kind: "service.logs", name: "web", lines: 100 });
    expect(Object.keys(reads(services, { services: SERVICES }, { ...open, filter: "failing" }))).toEqual(["services", "nodes"]);
    const inside = (log?: Partial<ServiceLogsSnapshot>) => {
      const row = all(say(services, { services: SERVICES, "log:web": log && { kind: "service.logs", name: "web", status: "ready", log: null, error: null, ...log } }, open), "list")[0]!.rows[1]!;
      expect(row.action).toEqual({ set: { open: undefined } });
      return row.inside;
    };
    expect(inside()).toMatchObject([{ type: "loading" }]);
    expect(inside({ log: { text: "a\nb\n", unavailable: null } })).toMatchObject([{ type: "log", text: "a\nb" }, { type: "text", quiet: true }]);
    expect(inside({ log: { text: " \n", unavailable: null } })).toMatchObject([{ text: "Its log is empty." }]);
    expect(inside({ log: { text: null, unavailable: "Node is offline" } })).toMatchObject([{ text: "Node is offline" }]);
    expect(inside({ status: "error", error: "503" })).toMatchObject([{ text: "Unable to read its log: 503" }]);
  });

  it("says what is missing: not read yet, none, none that match, or an error", () => {
    expect(say(services, {}).at(-1)).toEqual({ type: "loading", label: "Loading services…", rows: 4 });
    expect(stats(say(services, {}))[0]).toEqual(["Running", null]);
    expect(head(services, {})).toMatchObject({ state: "loading" });
    expect(say(services, { services: { ...SERVICES, services: [] } }).at(-1)).toEqual({ type: "notice", kind: "empty", text: "No services yet." });
    expect(say(services, { services: SERVICES }, { filter: "daemon", node: "gone" }).at(-1)).toMatchObject({
      text: "No services match.",
      action: { label: "Show all services", action: { set: { filter: "all", node: "" } } },
    });
    const failed = { services: { ...SERVICES, services: [], status: "error", error: "403" } };
    expect(say(services, failed).at(-1)).toMatchObject({ kind: "error", text: "Unable to load services: 403", action: { action: { reload: "services" } } });
    expect(head(services, failed)).toMatchObject({ state: "error", error: "403", badge: { text: "Error" } });
  });
});

const task = (id: number, over: Partial<TaskSummary> = {}) =>
  ({ id, title: `Task ${id}`, state: "pending", updated_at: "2026-12-21T08:00:00Z", owner: "bot:cos", labels: [], repos: [], ...over }) as unknown as TaskSummary;
const TASKS = [task(1, { state: "in_progress", labels: ["web"] }), task(2, { state: "escalated", owner: "bot:qa" }), task(3, { state: "blocked" }), task(4, { state: "done" })];
const listOf = (tasks: TaskSummary[], over: object = {}) => ({ kind: "tasks.list" as const, status: "ready" as const, error: null, ...selectTasks(tasks, { kind: "tasks.list", state: "active", ...over }) });

describe("Tasks", () => {
  const data = { list: listOf(TASKS), active: listOf(TASKS) };

  it("says each task with its state, owner and age", () => {
    const blocks = say(tasks, data);
    expect(types(blocks)).toEqual(["stats", "filters", "list"]);
    expect(stats(blocks)).toEqual([["In progress", 1], ["Escalated", 1], ["Waiting", 1], ["Pending", 0]]);
    expect(all(blocks, "list")[0]!.rows.find((r) => r.key === "2")).toEqual({
      key: "2",
      mark: { task: "escalated" },
      state: "Escalated",
      id: "#2",
      title: "Task 2",
      where: "qa",
      time: { text: "2h ago", at: "2026-12-21T08:00:00Z" },
      about: "#2 · Escalated",
      action: { open: "task:2" },
    });
    expect(all(blocks, "filters")[0]!.items.map((f) => [f.key, f.kind === "search" ? f.placeholder : f.options.length])).toEqual([
      ["filter", 4],
      ["q", "Search tasks or #id"],
      ["owner", 3],
      ["label", 2],
      ["sort", 3],
    ]);
    expect(head(tasks, data)).toMatchObject({ title: "Active", badge: { text: "1 escalated", tone: "danger" }, spoken: "3 tasks" });
  });

  it("asks for what the filters say and counts in their scope", () => {
    const narrow = { filter: "all", sort: "id", owner: "bot:qa", label: "web", q: " fix " };
    expect(reads(tasks, {}, narrow)).toEqual({
      list: { kind: "tasks.list", owner: "bot:qa", label: "web", q: "fix", sort: "id", limit: 200 },
      active: { kind: "tasks.list", state: "active" },
    });
    expect(reads(tasks, {}, { filter: "nonsense" })).toMatchObject({ list: { state: "active", sort: "updated" } });
    expect(head(tasks, data, narrow)).toMatchObject({ title: "All · qa · web" });
    expect(stats(say(tasks, data, { owner: "bot:qa" }))).toEqual([["In progress", 0], ["Escalated", 1], ["Waiting", 0], ["Pending", 0]]);
  });

  it("says when there are more, none, or an error", () => {
    expect(say(tasks, { list: listOf(TASKS, { limit: 1 }) }).at(-1)).toMatchObject({ kind: "partial", text: "Showing 1 of 3. Narrow the filters or search to see the rest." });
    expect(say(tasks, {}).at(-1)).toMatchObject({ type: "loading" });
    expect(say(tasks, { list: listOf([]) }).at(-1)).toEqual({ type: "notice", kind: "empty", text: "No active tasks." });
    expect(say(tasks, { list: listOf([]) }, { filter: "active", q: "x" }).at(-1)).toMatchObject({ action: { action: { set: { filter: "active", owner: "", label: "", q: "" } } } });
    expect(say(tasks, { list: { ...listOf([]), status: "error", error: null } }).at(-1)).toMatchObject({ kind: "error", text: "Unable to load tasks: unknown error" });
  });
});

const taskRun = (id: number, over: Partial<TaskRun> = {}) =>
  ({ id, task_id: 7, agent: "claude-1", started_at: "2026-12-21T09:00:00Z", ended_at: "2026-12-21T09:20:00Z", exit_code: 0, end_reason: "exit", live: false, current_activity: null, ...over }) as unknown as TaskRun;
const botRun = (id: number, over: Partial<BotRun> = {}) =>
  ({ id, bot: "cos", agent: "codex-1", context: "axe_chat:12", started_at: "2026-12-21T09:30:00Z", ended_at: "2026-12-21T09:31:00Z", exit_code: 0, stop_reason: "exit", live: false, current_activity: null, ...over }) as unknown as BotRun;
const runsOf = (t: TaskRun[], b: BotRun[]) => ({ kind: "runs.list" as const, status: "ready" as const, error: null, runs: mergeRuns(t, b, { kind: "runs.list" }) });

describe("Runs", () => {
  const RUNS = runsOf(
    [taskRun(1, { started_at: "2026-12-21T09:55:00Z", ended_at: null, live: true, current_activity: "Bash: npm test" }), taskRun(2, { task_id: 8, exit_code: 1 }), taskRun(3, { end_reason: "reconciled", exit_code: null })],
    [botRun(9)],
  );

  it("says each run with what it is of, its outcome and its times", () => {
    const titles = { kind: "refs.batch", status: "ready", error: null, refs: { "task:7": { ref: "task:7", found: true, title: "Fix it" }, "task:8": null } };
    const blocks = say(runs, { runs: RUNS, titles });
    expect(types(blocks)).toEqual(["stats", "filters", "list", "text"]);
    expect(stats(blocks)).toEqual([["Running", 1], ["In tasks", 1], ["In bots", 0], ["Failed", 1]]);
    const rows = Object.fromEntries(all(blocks, "list")[0]!.rows.map((r) => [r.key, r]));
    expect(rows["task-1"]).toEqual({
      key: "task-1",
      mark: { tone: "ok", live: true },
      state: "Running",
      id: "#7",
      title: "Fix it",
      about: "Task #7 · run #1",
      detail: "Bash: npm test",
      where: "claude-1",
      took: "5m 00s",
      time: { text: "5m ago", at: "2026-12-21T09:55:00Z" },
      action: { open: "run:task/1" },
    });
    // A task whose title could not be read goes by its run.
    expect(rows["task-2"]).toMatchObject({ title: "Run #2", state: "Failed", mark: { tone: "failed" } });
    expect(rows["task-3"]).toMatchObject({ state: "Interrupted", mark: { tone: "idle" } });
    expect(rows["bot-9"]).toMatchObject({ name: "cos", title: "Chat 12", state: "Done", took: "1m 00s", action: { open: "run:bot/9" } });
    expect(head(runs, { runs: RUNS }, { source: "bot" })).toMatchObject({ title: "All · Bot runs", badge: { text: "1 running", tone: "info" }, spoken: "1 runs" });
  });

  it("counts in its last line the runs it reads", () => {
    const line = (r: object, settings?: Values) => say(runs, { runs: r }, settings).at(-1);
    expect(line(RUNS)).toEqual({ type: "text", text: "The latest 4 runs of tasks and bots, newest first.", quiet: true });
    expect(line(RUNS, { filter: "failed" })).toMatchObject({ text: "From the latest 4 runs of tasks and bots, newest first." });
    expect(line(runsOf([], [botRun(9)]))).toMatchObject({ text: "The latest run of tasks and bots, newest first." });
    // 100 of each are read, 100 of them are the latest.
    const many = runsOf(Array.from({ length: 100 }, (_, i) => taskRun(i + 1)), Array.from({ length: 100 }, (_, i) => botRun(i + 1)));
    expect(all(say(runs, { runs: many }), "list")[0]!.rows).toHaveLength(RUNS_LIMIT);
    expect(line(many)).toMatchObject({ text: "The latest 100 runs of tasks and bots, newest first." });
  });

  it("asks for the titles of the runs shown, and for each second only while one runs", () => {
    expect(reads(runs, { runs: RUNS })).toEqual({ runs: { kind: "runs.list", limit: 100 }, titles: { kind: "refs.batch", refs: ["task:7", "task:8"] } });
    expect(Object.keys(reads(runs, { runs: RUNS }, { source: "bot" }))).toEqual(["runs"]);
    expect([runs.tick({ runs: RUNS }), runs.tick({ runs: runsOf([], [botRun(9)]) }), runs.tick({})]).toEqual([1000, 60_000, 60_000]);
  });

  it("says when nothing is there, or it could not be read", () => {
    expect(say(runs, {}).at(-1)).toMatchObject({ type: "loading" });
    expect(say(runs, { runs: runsOf([], []) }).at(-1)).toEqual({ type: "notice", kind: "empty", text: "No runs yet." });
    expect(say(runs, { runs: runsOf([], []) }, { filter: "running" }).at(-1)).toMatchObject({ text: "Nothing is running.", action: { label: "Show all runs" } });
    expect(say(runs, { runs: { ...runsOf([], []), status: "error", error: "403" } }).at(-1)).toMatchObject({ kind: "error", text: "Unable to load runs: 403" });
  });
});

describe("Fleet", () => {
  const nodes = (...list: object[]): NodesListSnapshot => ({ kind: "nodes.list", status: "ready", nodes: list as NodeSummary[], error: null });
  const metrics = (current: object | null): NodeMetricsSnapshot => ({ kind: "node.metrics", status: "ready", series: { current: current as NodeSample | null } as NodeSeries, error: null });
  const runtimes = (...list: object[]): RuntimesListSnapshot => ({
    kind: "runtimes.list",
    status: "ready",
    view: { runtimes: list as RuntimeReport[], harnesses: [], not_installed: [], clis: {}, failed_logins: {} },
    error: null,
  });
  const A = { name: "a", state: "active", connected: true };
  const B = { name: "b", state: "active", connected: false };
  const SAMPLE = {
    cpu_percent: 42,
    cpu_cores: 8,
    cpu_used_cores: 3.36,
    mem_used_bytes: null,
    mem_total_bytes: null,
    disk_free_bytes: 50 * GIB,
    disk_total_bytes: 500 * GIB,
    runs: { task: { "bot:cos": 2 }, bot: { cos: 1 }, service: {}, scheduled: {} },
    node_version: "0.21.0 (abcdef)",
  };
  const OK = { name: "claude-1", harness: "claude-code", state: "ok", healthy: true };
  const LOGGED_OUT = { name: "claude-2", display_name: "Team", harness: "claude-code", state: "needs_login", last_failure: { message: "token expired" } };

  it("says each node with its load and runs, and the runtimes by node", () => {
    const data = { nodes: nodes(B, A), "metrics:a": metrics(SAMPLE), "metrics:b": metrics(null), "runtimes:a": runtimes(OK, LOGGED_OUT) };
    const blocks = say(fleet, data);
    expect(types(blocks)).toEqual(["stats", "section", "section"]);
    expect(stats(blocks)).toEqual([["Nodes online", "1/2"], ["Running", 3], ["Runtimes", "1/2"], ["Need a look", 1]]);
    const [a, b] = all(blocks, "cards")[0]!.items;
    expect(a).toMatchObject({ key: "a", state: "Online", mark: { tone: "ok" }, note: "0.21.0" });
    expect(all(a!.blocks, "bars")[0]!.items.map((m) => [m.about, m.text, m.detail, m.high])).toEqual([
      ["CPU in use", "42%", "3.4 of 8 cores", false],
      ["Memory in use", "–", "", false],
      ["Disk in use", "90%", "450 of 500 GiB", true],
    ]);
    expect(a!.blocks.at(-1)).toEqual({ type: "text", text: "2 task runs · 1 bot run · 0 services" });
    expect(b).toMatchObject({ state: "Offline", mark: { tone: "failed" }, blocks: [{ text: "No recent sample: it reports once connected." }] });
    const groups = (blocks[2] as BlockOf<"section">).blocks as BlockOf<"section">[];
    expect(groups.map((g) => [g.title, g.aside, all(g.blocks, "list")[0]?.rows.map((r) => r.key)])).toEqual([
      ["a", undefined, ["a-claude-1", "a-claude-2"]],
      ["b", "Offline", undefined],
    ]);
    expect(all(blocks, "list")[0]!.rows[1]).toEqual({
      key: "a-claude-2",
      mark: { tone: "failed" },
      state: "Needs login",
      title: "Team",
      whole: true,
      by: "claude-code",
      detail: "token expired",
      manages: { node: "a", runtime: "claude-2" },
    });
    expect(head(fleet, data)).toEqual({ title: "Nodes and runtimes", state: "ready", badge: { text: "1 offline", tone: "danger" } });
  });

  it("asks per node once the nodes are known, and not for an offline one's runtimes", () => {
    expect(Object.keys(reads(fleet, {}))).toEqual(["nodes"]);
    expect(Object.keys(reads(fleet, { nodes: nodes(B, A) }))).toEqual(["nodes", "metrics:a", "metrics:b", "runtimes:a"]);
    expect(reads(fleet, { nodes: nodes() })).toMatchObject({ "runtimes:": { kind: "runtimes.list" } });
  });

  it("says what is missing or failed, a node's apart from the others'", () => {
    const empty = say(fleet, {});
    expect(all(empty, "loading").map((l) => l.label)).toEqual(["Loading nodes…", "Loading runtimes…"]);
    expect(stats(empty).map(([, v]) => v)).toEqual([null, null, null, null]);
    expect(all(say(fleet, { nodes: nodes(), "runtimes:": runtimes() }), "notice").map((n) => n.text)).toEqual(["No nodes yet.", "No runtimes yet."]);
    const failed = { status: "error", view: null, error: "503" };
    expect(all(say(fleet, { nodes: { ...nodes(), status: "error", error: "403" }, "runtimes:": { ...runtimes(), ...failed } }), "notice")).toMatchObject([
      { kind: "error", text: "Unable to load nodes: 403", action: { action: { reload: "nodes" } } },
      { kind: "error", text: "Unable to load runtimes: 503", action: { action: { reload: "runtimes" } } },
    ]);
    const half = say(fleet, { nodes: nodes(A, { ...B, connected: true }), "metrics:a": metrics(SAMPLE), "runtimes:a": runtimes(OK), "runtimes:b": { ...runtimes(), ...failed } });
    // One node's samples are still to come, so the sum is not known.
    expect(stats(half)).toEqual([["Nodes online", "2/2"], ["Running", null], ["Runtimes", "1/1"], ["Need a look", 0]]);
    expect(all(half, "loading").map((l) => l.label)).toEqual(["Loading its load…"]);
    expect(all(half, "section").map((s) => s.aside)).toEqual([2, 1, undefined, "Unavailable"]);
  });
});

describe("the list", () => {
  it("has each widget once, and an overview opens by name", () => {
    expect(new Set(WIDGETS.map((w) => w.id)).size).toBe(WIDGETS.length);
    for (const w of WIDGETS as readonly Widget[]) if (w.overview) expect(w.search, w.id).toBeDefined();
  });

  it("titles a frame by the item it shows, and one it does not know by its id", () => {
    expect(widgetHeading("axe.run", { source: "bot", runId: 3 })).toBe("Bot run #3");
    expect(widgetHeading("axe.browser", { tunnelId: "t" })).toBe("Tunnel t");
    expect(widgetHeading("axe.services", {})).toBe("All services");
    expect(widgetHeading("mine", {})).toBe("mine");
  });
});
