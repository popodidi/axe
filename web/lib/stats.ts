import { addDays, daysBetween, parseLocalDate, startOfDay } from "./local-time";
import { type Event, type Run, type TaskRow, matchesTask } from "./model";
import { isNeutralLabel } from "./series";
/** The run fields Stats reads; `/api/stats/history` returns only these. */
export type StatsRun = Pick<
  Run,
  "id" | "task_id" | "agent" | "started_at" | "ended_at"
>;
/**
 * `routines[id]` is true for a native Routine occurrence (scheduled or manual
 * trigger, whatever the parent routine's current state), false for any other
 * task. A missing entry means the type is unknown.
 */
export type History = {
  runs: StatsRun[];
  events: Record<number, Event[]>;
  routines: Record<number, boolean>;
  at: number;
};
export type TaskType = "normal" | "routine" | "unknown";
export const typeLabels: Record<TaskType, string> = {
  normal: "Normal",
  routine: "Routine",
  unknown: "Unknown type",
};
export const taskTypes: TaskType[] = ["normal", "routine", "unknown"];
/** The Task type filter's chosen types (a multi-select, owner #8781), in
 * `taskTypes` order; empty for all tasks (none or every type chosen). */
export type TypeScope = TaskType[];
export function typeScope(p: URLSearchParams): TypeScope {
  const chosen = (p.get("type") || "").split(",");
  const types = taskTypes.filter((t) => chosen.includes(t));
  return types.length === taskTypes.length ? [] : types;
}
/** The scope's types in lower case for running text ("normal + routine");
 * empty for all tasks. */
export const scopeNoun = (scope: TypeScope) =>
  scope.map((t) => typeLabels[t].toLowerCase()).join(" + ");
/** The scope as a group name: "All tasks", "Normal tasks", "Normal + Routine
 * tasks". */
export const scopeLabel = (scope: TypeScope) =>
  scope.length ? `${scope.map((t) => typeLabels[t]).join(" + ")} tasks` : "All tasks";
export const typeOf = (h: History, id: number): TaskType =>
  id in h.routines ? (h.routines[id] ? "routine" : "normal") : "unknown";
/** A task's Owner group: its owner, or "No owner". Each task is in exactly
 * one, so the groups add up to the total (owner #8781). Every task has an
 * owner since task 3143, so "No owner" only shows for data from before it. */
export const ownerGroup = (t: Pick<TaskRow, "owner">) => t.owner || "No owner";
export const stamp = (s: string | null) => (s ? Date.parse(s) : NaN);
export type DateRange = { start: number; end: number; error?: string };
/** The quick ranges every Period selector offers (`days=<n>`). */
export const QUICK_DAYS = ["7", "14", "30", "90"];
export const quickRangeOptions = QUICK_DAYS.map((d) => ({
  value: d,
  label: `Last ${d} days`,
}));
/** A quick range from the URL, or the 7-day default. */
export const quickDays = (p: URLSearchParams) =>
  QUICK_DAYS.includes(p.get("days") || "") ? p.get("days")! : "7";
/** A custom range is in the URL (`days=custom`, `start`, `end`). */
export const isCustomRange = (p: URLSearchParams) =>
  p.has("start") || p.has("end") || p.get("days") === "custom";
/**
 * Local calendar dates (the viewer's time zone), start inclusive and end
 * exclusive, each at local midnight. Custom end date is inclusive.
 */
export function dateRange(p: URLSearchParams, now: number): DateRange {
  const today = startOfDay(now);
  if (isCustomRange(p)) {
    const start = parseLocalDate(p.get("start") || ""),
      last = parseLocalDate(p.get("end") || "");
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(last) ||
      start > last ||
      last > today
    )
      return {
        start: NaN,
        end: NaN,
        error:
          "Choose valid dates, start on or before end, and end no later than today.",
      };
    return { start, end: addDays(last, 1) };
  }
  const days = Number(quickDays(p));
  return { start: addDays(today, 1 - days), end: addDays(today, 1) };
}
/** Candidates include old tasks: creation date is not completion date. */
export function completionCandidates(
  tasks: TaskRow[],
  p: URLSearchParams,
  range: DateRange,
) {
  return tasks.filter(
    (t) =>
      matchesTask(t, p) &&
      t.state === "done" &&
      stamp(t.created_at) < range.end,
  );
}
/** Latest actual done transition, NaN when missing or invalid. */
export function completion(task: TaskRow, events: Event[] | undefined, at: number) {
  const states = events
    ?.slice()
    .sort((a, b) => a.id - b.id)
    .filter((e) => e.kind === "state" && e.from_value !== e.to_value);
  const last = states?.at(-1);
  const end = last?.to_value === "done" ? stamp(last.at) : NaN;
  const start = stamp(task.created_at);
  return Number.isFinite(start) && end >= start && end <= at ? end : NaN;
}
/** `GET /api/stats/history`: every task's actual state transitions, run starts and runs. */
type StatsHistory = {
  events: (Pick<Event, "id" | "at" | "kind" | "from_value" | "to_value"> & {
    task_id: number;
  })[];
  routines: number[];
  runs: StatsRun[];
};
/**
 * One request whatever the task or run count (`GET /api/stats/history`), never
 * a read per task. Every `tasks` and `open` entry gets its events and its type
 * from that response.
 */
export async function loadHistory(
  tasks: TaskRow[],
  base: string,
  signal: AbortSignal,
  { open = [] }: { open?: TaskRow[] } = {},
): Promise<History> {
  async function get<T>(path: string): Promise<T> {
    const r = await fetch(base + path, { signal });
    if (!r.ok) throw Error(`${path}: HTTP ${r.status}`);
    return r.json();
  }
  const stats = await get<StatsHistory>("/api/stats/history");
  const byTask: Record<number, Event[]> = {};
  for (const { task_id, ...e } of stats.events)
    (byTask[task_id] ??= []).push({ ...e, actor: "", body: null });
  const routine = new Set(stats.routines);
  const events: Record<number, Event[]> = {};
  const routines: Record<number, boolean> = {};
  for (const t of tasks) events[t.id] = byTask[t.id] ?? [];
  for (const t of [...tasks, ...open]) routines[t.id] = routine.has(t.id);
  return { runs: stats.runs, events, routines, at: Date.now() };
}
export type Metric = "runCount" | "escalations" | "elapsed" | "runtime";
export const metrics: { key: Metric; label: string; unit: string }[] = [
  { key: "runCount", label: "Runs per task", unit: "runs" },
  { key: "escalations", label: "Escalations per task", unit: "escalations" },
  { key: "elapsed", label: "Wall-clock elapsed time", unit: "duration" },
  { key: "runtime", label: "Active agent runtime", unit: "duration" },
];
export type TaskMetric = {
  task: TaskRow;
  type: TaskType;
  agents: string;
  completedAt: number;
} & Record<Metric, number | null>;
export function summary(values: (number | null)[]) {
  const known = values
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  const n = known.length;
  return {
    n,
    unknown: values.length - n,
    median: n
      ? (known[Math.floor((n - 1) / 2)] + known[Math.floor(n / 2)]) / 2
      : null,
    p90: n ? known[Math.ceil(n * 0.9) - 1] : null,
    max: n ? known[n - 1] : null,
  };
}
export function histogram(values: (number | null)[], metric: Metric) {
  const count = metric === "runCount" || metric === "escalations";
  const edges = count
    ? [0, 1, 2, 3, 4, 5, 10]
    : [0, 1, 60000, 300000, 900000, 3600000, 14400000, 86400000, 604800000];
  const labels = count
    ? ["0", "1", "2", "3", "4", "5–9", "10+"]
    : [
        "0",
        "<1 min",
        "1–<5 min",
        "5–<15 min",
        "15–<60 min",
        "1–<4 h",
        "4–<24 h",
        "1–<7 d",
        "7 d+",
      ];
  return edges.map((edge, i) => ({
    label: labels[i],
    count: values.filter(
      (v) => v !== null && v >= edge && v < (edges[i + 1] ?? Infinity),
    ).length,
  }));
}
/** Groups `rows` by `key`; a key returning several values puts the row in
 * each of their groups (labels), so those groups overlap. */
export function breakdown(
  rows: TaskMetric[],
  key: (r: TaskMetric) => string | string[],
) {
  const keys = (r: TaskMetric) => [key(r)].flat();
  const labels = [...new Set(rows.flatMap(keys))].sort();
  return labels.map((label) => {
    const members = rows.filter((r) => keys(r).includes(label));
    return {
      label,
      tasks: members.length,
      metrics: Object.fromEntries(
        metrics.map((m) => [m.key, summary(members.map((r) => r[m.key]))]),
      ) as Record<Metric, ReturnType<typeof summary>>,
      histograms: Object.fromEntries(
        metrics.map((m) => [
          m.key,
          histogram(
            members.map((r) => r[m.key]),
            m.key,
          ),
        ]),
      ) as Record<Metric, ReturnType<typeof histogram>>,
    };
  });
}
export type Breakdown = ReturnType<typeof breakdown>[number];
/** Per local day completion counts for each group index, from `start` for `days`. */
export function dailyCompletions(
  rows: TaskMetric[],
  start: number,
  days: number,
  groups: number,
  groupOf: (r: TaskMetric) => number,
) {
  const buckets = Array.from({ length: days }, (_, i) => ({
    start: addDays(start, i),
    counts: Array<number>(groups).fill(0),
  }));
  for (const r of rows) {
    if (r.completedAt < start) continue;
    const day = daysBetween(start, r.completedAt);
    if (day < days) buckets[day].counts[groupOf(r)]++;
  }
  return buckets;
}
/** Ranges up to this many days trend daily; longer ranges trend weekly. */
export const DAILY_TREND_MAX_DAYS = 31;
export type TrendBucket = { start: number; end: number };
/**
 * Trend buckets over [start, end), both local midnights: one per local day up
 * to DAILY_TREND_MAX_DAYS days, otherwise seven-day weeks counted from the
 * range start (the last week ends at the range end and may be shorter).
 */
export function trendBuckets(start: number, end: number) {
  const days = Math.max(0, daysBetween(start, end));
  const size = days > DAILY_TREND_MAX_DAYS ? 7 : 1;
  const buckets: TrendBucket[] = [];
  for (let b = start; b < end; b = addDays(b, size))
    buckets.push({ start: b, end: Math.min(addDays(b, size), end) });
  return { weekly: size > 1, buckets };
}
export type TrendPoint = TrendBucket & {
  /** Known samples; unknown metrics are excluded and counted separately. */
  n: number;
  unknown: number;
  /** Null when n is 0: a gap, never zero. */
  mean: number | null;
  /** Population SD (divides by n), so a single sample has SD 0. */
  sd: number | null;
  /** Mean - SD clipped at 0, and mean + SD. */
  low: number | null;
  high: number | null;
};
/**
 * Mean and population SD of each metric per completion bucket and group:
 * `[metric][group][bucket]`. Rows completed outside the buckets are ignored.
 */
export function trends(
  rows: TaskMetric[],
  buckets: TrendBucket[],
  groups: number,
  groupOf: (r: TaskMetric) => number,
) {
  const at = (t: number) =>
    buckets.findIndex((b) => t >= b.start && t < b.end);
  const members = Array.from({ length: groups }, () =>
    buckets.map(() => [] as TaskMetric[]),
  );
  for (const r of rows) {
    const i = at(r.completedAt);
    if (i >= 0) members[groupOf(r)][i].push(r);
  }
  return Object.fromEntries(
    metrics.map((m) => [
      m.key,
      members.map((series) =>
        series.map((cell, i): TrendPoint => {
          const known = cell
            .map((r) => r[m.key])
            .filter((v): v is number => v !== null);
          const n = known.length;
          const mean = n ? known.reduce((a, b) => a + b, 0) / n : null;
          const sd =
            mean === null
              ? null
              : Math.sqrt(
                  known.reduce((a, v) => a + (v - mean) ** 2, 0) / n,
                );
          return {
            ...buckets[i],
            n,
            unknown: cell.length - n,
            mean,
            sd,
            low: mean === null ? null : Math.max(0, mean - sd!),
            high: mean === null ? null : mean + sd!,
          };
        }),
      ),
    ]),
  ) as Record<Metric, TrendPoint[][]>;
}
/**
 * Keeps at most `hues` hued series: when there are more, the largest `hues`
 * groups by task count (ties by original order) stay, neutral groups ("No
 * owner") always stay, and the rest fold into one "Other". Returns the kept
 * labels and each original group's series index.
 */
export function collapseGroups(
  groups: { label: string; tasks: number }[],
  hues = 5,
) {
  if (groups.filter((g) => !isNeutralLabel(g.label)).length <= hues)
    return { labels: groups.map((g) => g.label), index: groups.map((_, i) => i) };
  let hued = 0;
  const kept = groups
    .map((g, i) => ({ ...g, i }))
    .sort((a, b) => b.tasks - a.tasks || a.i - b.i)
    .filter((g) => isNeutralLabel(g.label) || hued++ < hues);
  const index = groups.map(() => kept.length);
  kept.forEach((g, k) => (index[g.i] = k));
  return {
    labels: [
      ...kept.map((g) => g.label),
      `Other (${groups.length - kept.length} groups)`,
    ],
    index,
  };
}
/**
 * The runtime bucket of a task done with no run. A claimed Routine occurrence
 * (`task.runs` > 0) that never started a run was closed by its pre-check
 * (`pre_check.rs`: exit 0 is done with no agent run); anything else was marked
 * done (`axe task done`) without being run.
 */
export function noRunLabel(task: TaskRow, type: TaskType) {
  return type === "routine" && task.runs > 0
    ? "No run: pre-check"
    : "No run: marked done";
}
export function calculateStats(
  tasks: TaskRow[],
  history: History,
  p: URLSearchParams,
) {
  const range = dateRange(p, history.at);
  const scope = typeScope(p);
  const counts = () => ({ normal: 0, routine: 0, unknown: 0 });
  const unknownCompletionTypes = counts();
  const allRows: TaskMetric[] = [];
  for (const task of completionCandidates(tasks, p, range)) {
    const ordered = history.events[task.id]
      ?.slice()
      .sort((a, b) => a.id - b.id);
    // Ignore repeated done snapshots; completion must be an actual transition.
    const end = completion(task, ordered, history.at);
    const start = stamp(task.created_at);
    const type = typeOf(history, task.id);
    if (!Number.isFinite(end)) {
      unknownCompletionTypes[type]++;
      continue;
    }
    if (end < range.start || end >= range.end) continue;
    const runs = history.runs.filter((r) => r.task_id === task.id);
    const complete =
      (ordered?.filter((e) => e.kind === "run_start").length ?? 0) <=
        runs.length;
    const valid = runs.every(
      (r) =>
        Number.isFinite(stamp(r.started_at)) &&
        stamp(r.started_at) >= start &&
        r.ended_at !== null &&
        stamp(r.ended_at) >= stamp(r.started_at) &&
        stamp(r.ended_at) <= history.at,
    );
    const agents = [
      ...new Set(runs.map((r) => r.agent || "Unknown runtime")),
    ].sort();
    allRows.push({
      task,
      type,
      completedAt: end,
      elapsed: end - start,
      runCount: complete ? runs.length : null,
      runtime:
        complete && valid
          ? runs.reduce(
              (n, r) => n + stamp(r.ended_at) - stamp(r.started_at),
              0,
            )
          : null,
      escalations: ordered!.filter(
        (e) =>
          e.kind === "state" &&
          e.to_value === "escalated" &&
          e.from_value !== "escalated",
      ).length,
      agents: !complete
        ? "Unknown / partial"
        : agents.length > 1
          ? `Mixed: ${agents.join(" + ")}`
          : agents[0] || noRunLabel(task, type),
    });
  }
  const types = counts();
  for (const r of allRows) types[r.type]++;
  const openTypes = counts();
  for (const t of tasks)
    if (matchesTask(t, p) && t.state !== "done")
      openTypes[typeOf(history, t.id)]++;
  const total = (c: Record<TaskType, number>) =>
    c.normal + c.routine + c.unknown;
  const pick = (c: Record<TaskType, number>) =>
    scope.length ? scope.reduce((n, t) => n + c[t], 0) : total(c);
  // A typed scope excludes tasks whose type could not be read, unless it
  // chose Unknown type.
  const rows =
    scope.length ? allRows.filter((r) => scope.includes(r.type)) : allRows;
  return {
    ...range,
    scope,
    rows,
    types,
    openTypes,
    unknownCompletionTypes,
    unknownCompletion: pick(unknownCompletionTypes),
    open: pick(openTypes),
    excludedUnknownType:
      !scope.length || scope.includes("unknown")
        ? 0
        : types.unknown + openTypes.unknown + unknownCompletionTypes.unknown,
    taskTypes: breakdown(rows, (r) => typeLabels[r.type]),
    owners: breakdown(rows, (r) => ownerGroup(r.task)),
    agents: breakdown(rows, (r) => r.agents),
    total: breakdown(rows, () => scopeLabel(scope)),
  };
}
