/**
 * A made-up busy instance for the `axe.pulse` overview: what each data-hub
 * view answers, relative to now. Tests override single views.
 */
import type { TaskSummary } from "@axe-os/api-types";
import type { ViewSpec } from "@axe-os/data-hub";

const GIB = 2 ** 30;
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
/** The same wobble every run, 0-1. */
const wobble = (i: number) => Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1;

const TITLES = [
  "Draft the release notes for the spring update",
  "Bump patch dependencies and rerun the suite",
  "Speed up the search index rebuild",
  "Add retry with backoff to the import job",
  "Compare three layouts for the settings page",
  "Write the onboarding guide for new teams",
  "Trim cold start of the preview service",
  "Fix the flaky upload test on slow disks",
];

export function pulseTask(id: number, state: string, owner: string, over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: TITLES[id % TITLES.length]!,
    state,
    status: state,
    owner: `bot:${owner}`,
    labels: [],
    repos: [],
    updated_at: iso((id * 7) % 170),
    created_at: iso(600),
    deps: { blocked_by: [], blocks: [] },
    ...over,
  } as unknown as TaskSummary;
}

const dep = (id: number, state = "in_progress") => ({ id, title: TITLES[id % TITLES.length]!, state, status: state });

export function pulseTasks(): TaskSummary[] {
  const on = (n: string) => ({ pinned_node: `node:${n}` }) as Partial<TaskSummary>;
  return [
    ...[401, 402, 403].map((id) => pulseTask(id, "in_progress", "atlas", on(id === 403 ? "cloud" : "studio"))),
    pulseTask(404, "in_progress", "beacon", { ...on("cloud"), deps: { blocked_by: [], blocks: [dep(431, "pending"), dep(432, "pending")] } as unknown as TaskSummary["deps"] }),
    pulseTask(405, "in_progress", "comet", on("cloud")),
    ...Array.from({ length: 7 }, (_, i) => pulseTask(411 + i, "pending", "atlas")),
    ...[421, 422].map((id) => pulseTask(id, "pending", "beacon")),
    ...[431, 432].map((id) =>
      pulseTask(id, "pending", "beacon", { status: "blocked", deps: { blocked_by: [dep(404)], blocks: [] } as unknown as TaskSummary["deps"] }),
    ),
    ...[433, 434, 435].map((id) => pulseTask(id, "waiting", "atlas")),
    pulseTask(436, "blocked", "comet"),
    ...[441, 442, 443].map((id) => pulseTask(id, "escalated", "atlas", on("studio"))),
    pulseTask(444, "escalated", "comet", on("cloud")),
  ];
}

/** Finished tasks: the first `recent` within three hours, the rest over two weeks. */
export function pulseDone(recent = 14): TaskSummary[] {
  return Array.from({ length: 90 }, (_, i) =>
    pulseTask(390 - i, "done", ["atlas", "beacon", "comet", "delta"][i % 4]!, {
      updated_at: iso(i < recent ? 4 + i * 12 : 200 + (i - recent) * 250),
      pinned_node: i % 3 ? "node:studio" : "node:cloud",
    } as Partial<TaskSummary>),
  );
}

const midnight = (daysAgo: number) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo);
};
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function pulseCost() {
  const buckets = Array.from({ length: 14 }, (_, i) => {
    const cost = (i === 13 ? 14 : 30) + wobble(i) * 40;
    const start = midnight(13 - i).getTime() / 1000;
    return {
      start,
      end: start + 86400,
      cost,
      runs: 60 + Math.round(wobble(i + 50) * 90),
      splits: {
        model: { "claude-opus-4-1": cost * 0.55, "claude-sonnet-4-5": cost * 0.25, "gpt-5": cost * 0.12, "gemini-2.5-pro": cost * 0.05 },
        owner: { atlas: cost * 0.5, beacon: cost * 0.3, comet: cost * 0.2 },
      },
    };
  });
  const total = (k: "cost" | "runs") => buckets.reduce((a, b) => a + b[k], 0);
  return { total: { cost: total("cost"), runs: total("runs") }, series: { buckets } };
}

export function pulseHistory(done = pulseDone()) {
  return {
    events: done.map((t) => ({ id: t.id, task_id: t.id, kind: "state", from_value: "in_progress", to_value: "done", at: t.updated_at })),
    runs: Array.from({ length: 300 }, (_, i) => ({ id: i, task_id: 301 + (i % 90), started_at: iso(wobble(i) * 13 * 1440) })),
  };
}

export function pulseAttention(quiet = false) {
  const days = Array.from({ length: 14 }, (_, i) => localDay(midnight(13 - i)));
  const hour = new Date().getHours();
  const zero = days.map(() => Array<number>(24).fill(0));
  if (quiet) return { total: { interactions: 0 }, series: { buckets: days.map(() => ({ interactions: 0, asks: 0 })) }, heatmap: { days, owner: zero, runs: zero } };
  const grid = (scale: number, from: number, to: number) =>
    days.map((_, d) => Array.from({ length: 24 }, (_, h) => (h >= from && h < to && (d < 13 || h <= hour) ? Math.floor(wobble(d * 24 + h + scale) * scale) : 0)));
  const owner = grid(9, 8, 23);
  return {
    total: { interactions: owner.flat().reduce((a, b) => a + b, 0) },
    series: { buckets: owner.map((row, i) => ({ interactions: row.reduce((a, b) => a + b, 0), asks: 2 + (i % 5) })) },
    heatmap: { days, owner, runs: grid(14, 0, 24) },
  };
}

export function pulseSample(runs: Record<string, Record<string, number>>, over: Record<string, unknown> = {}) {
  return {
    at: Date.now() / 1000 - 5,
    cpu_percent: 38,
    cpu_cores: 10,
    cpu_used_cores: 3.8,
    mem_used_bytes: 21 * GIB,
    mem_total_bytes: 32 * GIB,
    load1: 3.12,
    load5: 2,
    load15: 2,
    disk_free_bytes: 410 * GIB,
    disk_total_bytes: 994 * GIB,
    disk_path: "/",
    runs: { task: {}, bot: {}, service: {}, scheduled: {}, ...runs },
    node_version: "0.21.0 (abcdef123456)",
    cli_version: "0.21.0 (abcdef123456)",
    net_rx_bytes_per_second: 2.4 * 1048576,
    net_tx_bytes_per_second: 310 * 1024,
    ...over,
  };
}

export function pulseSeries(node: string, current: ReturnType<typeof pulseSample> | null, base = 34) {
  const now = Date.now() / 1000;
  const points = Array.from({ length: 60 }, (_, i) => ({
    t: now - (60 - i) * 60,
    n: 6,
    cpu_avg: base + 14 * Math.sin(i / 6) + 8 * wobble(i),
    mem_used_avg: (19 + 2 * Math.sin(i / 14)) * GIB,
    mem_total: 32 * GIB,
  }));
  return { node, range: "1h", source: "raw", step_seconds: 60, from: now - 3600, to: now, now, sample_seconds: 10, points: current ? points : [], current, server_version: "0.21.0 (abcdef123456)" };
}

export const runtime = (name: string, harness: string, over: Record<string, unknown> = {}) => ({
  name,
  harness,
  state: "ok",
  pending: false,
  healthy: true,
  never_logged_in: false,
  last_failure: null,
  logins: [],
  login_providers: [],
  quota: null,
  in_use: 0,
  until: null,
  ...over,
});

const service = (name: string, bot: string, status: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  name,
  bot,
  enabled: true,
  kind: "daemon",
  restart: "on-failure",
  node: "studio",
  labels: [],
  tunnel: false,
  status: { restarts: 0, failures: 0, ...status },
  created_at: iso(9000),
  updated_at: iso(60),
  ...over,
});

const routine = (id: number, name: string, cron: string, inMinutes: number, over: Record<string, unknown> = {}) => ({
  id,
  name,
  cron,
  timezone: "UTC",
  title: TITLES[id % TITLES.length],
  owner: "bot:beacon",
  labels: [],
  repos: ["site"],
  enabled: true,
  archived: false,
  next_at: Date.now() / 1000 + inMinutes * 60,
  latest_task: 380,
  created_at: iso(9000),
  updated_at: iso(600),
  ...over,
});

/** One node's runtimes view. */
export const pulseRuntimes = (runtimes: unknown[]) => ({
  status: "ready",
  error: null,
  view: {
    runtimes,
    harnesses: [
      { harness: "claude", display: "Claude Code" },
      { harness: "codex", display: "Codex" },
      { harness: "gemini", display: "Gemini" },
    ],
    not_installed: [],
    clis: {},
  },
});

/** What the hub answers for `spec`; `over` replaces single views by kind (`tasks.done` for the done list, `runtimes.list:<node>` for one node's runtimes). */
export function pulseRespond(over: Record<string, unknown> = {}) {
  const tasks = pulseTasks();
  const done = pulseDone();
  const quota = (utilization: number, window: string) => ({ window, utilization, resets_at: Date.now() / 1000 + 190_000, status: "allowed", group: null });
  const views: Record<string, unknown> = {
    "tasks.list": { status: "ready", tasks, total: tasks.length, error: null },
    "tasks.done": { status: "ready", tasks: done, total: done.length, error: null },
    "bots.list": {
      status: "ready",
      error: null,
      bots: ["atlas", "beacon", "comet", "delta", "ember"].map((name, i) => ({ name, agent: "claude", state: i === 4 ? "paused" : "active", archived: false, live_run: i < 2 ? 900 + i : null })),
    },
    "nodes.list": {
      status: "ready",
      error: null,
      nodes: [
        { name: "studio", state: "active", connected: true, host: "studio" },
        { name: "cloud", state: "active", connected: true, host: "cloud" },
      ],
    },
    "node.metrics:studio": {
      status: "ready",
      error: null,
      series: pulseSeries("studio", pulseSample({ task: { "bot:atlas": 2 }, bot: { atlas: 1, beacon: 1 }, service: { "bot:beacon": 1, "bot:delta": 1 } })),
    },
    "node.metrics:cloud": {
      status: "ready",
      error: null,
      series: pulseSeries(
        "cloud",
        pulseSample(
          { task: { "bot:atlas": 1, "bot:beacon": 1, "bot:comet": 1 } },
          { cpu_percent: 86, cpu_cores: 4, cpu_used_cores: 3.4, mem_used_bytes: 9 * GIB, mem_total_bytes: 16 * GIB, disk_free_bytes: 6 * GIB, disk_total_bytes: 98 * GIB, node_version: "0.20.3 (fedcba654321)" },
        ),
        70,
      ),
    },
    "runtimes.list:studio": pulseRuntimes([
      runtime("claude-1", "claude", { quota: quota(0.62, "seven_day"), model_limits: [{ model: "Fable", utilization: 1, resets_at: Date.now() / 1000 + 86400, held: true }], in_use: 4 }),
      runtime("codex-1", "codex", { quota: quota(0.94, "five_hour"), in_use: 2 }),
      runtime("gemini-1", "gemini", { state: "needs_login", healthy: false, last_failure: { class: "auth", message: "Sign-in expired", at: Date.now() / 1000 - 5400 } }),
    ]),
    // Another machine, its own logins: two of the same names.
    "runtimes.list:cloud": pulseRuntimes([
      runtime("claude-1", "claude", { quota: quota(0.18, "seven_day"), in_use: 3 }),
      runtime("gemini-1", "gemini", { quota: quota(0.41, "five_hour") }),
    ]),
    "services.list": {
      status: "ready",
      error: null,
      services: [
        service("preview-site", "beacon", { state: "running", started_at: iso(1560), dispatcher: "studio" }),
        service("mail-gateway", "delta", { state: "running", started_at: iso(300), dispatcher: "studio" }),
        service("feed-import", "comet", { state: "backoff", restarts: 6, error: "exit 1: connection refused", last_exit: "exit 1" }, { node: "cloud" }),
        service("daily-digest", "atlas", { state: "scheduled", last_exit: "exit 0", finished_at: iso(120), next_run_at: iso(-1300) }, { kind: "cron", schedule: "0 8 * * * UTC" }),
        service("old-crawler", "comet", { state: "stopped" }, { enabled: false }),
      ],
    },
    "routines.list": {
      status: "ready",
      error: null,
      routines: [
        routine(7, "inbox-sweep", "*/30 * * * *", 12),
        routine(8, "nightly-deps", "0 3 * * *", 420, { owner: "bot:atlas" }),
        routine(9, "weekly-review", "0 17 * * 5", 3000, { enabled: false, latest_task: null }),
      ],
    },
    "stats.cost": { status: "ready", data: pulseCost(), error: null },
    "stats.history": { status: "ready", data: pulseHistory(done), error: null },
    "stats.attention": { status: "ready", data: pulseAttention(), error: null },
    ...over,
  };
  return (spec: ViewSpec): unknown => {
    const key = spec.kind === "node.metrics" ? `node.metrics:${spec.node}` : spec.kind === "tasks.list" && spec.state === "done" ? "tasks.done" : spec.kind;
    // A node's runtimes, else `over`'s for every node; the server's default node is the first.
    const own = spec.kind === "runtimes.list" ? `runtimes.list:${spec.node ?? "studio"}` : "";
    const view = own ? (over[own] ?? over["runtimes.list"] ?? views[own]) : views[key];
    return view ? { kind: spec.kind, ...view } : undefined;
  };
}

const ready = { status: "ready", error: null };
/** A new instance: a server with nothing on it yet. */
export const PULSE_EMPTY: Record<string, unknown> = {
  "tasks.list": { ...ready, tasks: [], total: 0 },
  "tasks.done": { ...ready, tasks: [], total: 0 },
  "bots.list": { ...ready, bots: [] },
  "nodes.list": { ...ready, nodes: [] },
  "runtimes.list": { ...ready, view: { runtimes: [], harnesses: [], not_installed: [], clis: {} } },
  "services.list": { ...ready, services: [] },
  "routines.list": { ...ready, routines: [] },
  "stats.cost": { ...ready, data: { total: { cost: 0, runs: 0 }, series: { buckets: [] } } },
  "stats.history": { ...ready, data: { events: [], runs: [] } },
  "stats.attention": { ...ready, data: pulseAttention(true) },
};
