import { localDate } from "./local-time";
import type { DateRange, TrendPoint } from "./stats";

/** One row of a breakdown from `GET /api/stats/cost`. */
export type CostRow = {
  display_name?: string;
  key: string;
  runs: number;
  known_runs: number;
  unknown_runs: number;
  /** A model row only: runs that also used this model but count under a
   * costlier one (Haiku sub-calls of a Claude run); absent when none. */
  sub_runs?: number;
  /** Runs with known usage that spent tokens on a model with no price, left
   * out of `cost` (`usage::unpriced`); absent when none. */
  unpriced_runs?: number;
  cost: number;
  input: number;
  output: number;
  thinking: number;
  cache_read: number;
  cache_write: number;
};

/** A cost and how many runs or tasks it covers. */
export type Ratio = { cost: number; n: number };

/** One period of the time series; times are epoch seconds. */
export type CostBucket = Omit<CostRow, "key"> & {
  start: number;
  end: number;
  /** Estimated cost per key; unknown runs add nothing here. */
  splits: Record<string, Record<string, number>>;
  /**
   * Known runs by `model` and `agent` (runtime); a run counts once, at its whole
   * cost, under the model that cost the most in it.
   */
  per_run: Record<string, Record<string, Ratio>>;
  /**
   * Tasks last moved to done in the period, with the known cost of all their
   * runs. `tasks` counts tasks with a known run; unknown runs are left out of
   * `cost` and counted in `unknown_runs`; a task whose runs are all unknown
   * counts only in `unknown_tasks`.
   */
  per_task: {
    tasks: number;
    cost: number;
    unknown_runs: number;
    unknown_tasks: number;
    splits: Record<string, Record<string, Ratio>>;
  };
};
export type CostSeries = {
  step_days: number;
  /** When the earliest run with usage ended; older periods have no data. */
  first_known: number | null;
  buckets: CostBucket[];
};

export type CostStats = {
  since: number;
  until: number;
  total: Omit<CostRow, "key">;
  token_types: { key: string; tokens: number }[];
  breakdowns: Record<string, CostRow[]>;
  coverage: {
    runs: number;
    known: number;
    unknown: number;
    /** Known runs on a model with no price; absent on older servers. */
    unpriced?: number;
    unknown_reasons: Record<string, number>;
    by_agent: CostRow[];
  };
  finished: { tasks: number; cost: number; cost_per_task: number | null };
  /** Present when requested with `step_days` on a server that supports it. */
  series?: CostSeries;
  /** Present when requested with `options`: each filter's values in the period. */
  filter_options?: Record<string, string[]>;
  /**
   * Per breakdown, whether its rows sum to the total. `label` does not: a task
   * counts under each of its labels. Absent on older servers.
   */
  additive?: Record<string, boolean>;
};

const CONTEXT_ORDER = [
  "under 50k",
  "50k-100k",
  "100k-200k",
  "200k-500k",
  "500k and over",
  "unknown",
];

export type CostGroup = { key: string; title: string; order?: "time" | "context" };

/** Why a non-additive breakdown's rows overlap, shown wherever it is drawn. */
export const NON_ADDITIVE_NOTE =
  "Not additive: a task counts under each of its labels and a bot with several labels under multi-label, so rows overlap. Use Owner for totals.";

/** Whether `key`'s rows sum to the total (servers before `additive`: label does not). */
export const isAdditive = (stats: Pick<CostStats, "additive">, key: string) =>
  stats.additive?.[key] ?? key !== "label";
export const costSections: { title: string; groups: CostGroup[] }[] = [
  {
    title: "Who",
    groups: [
      // Each run once: a bot's own runs plus runs of the tasks it owns.
      { key: "owner", title: "Bot, with the tasks it owns" },
      { key: "label", title: "Label" },
      { key: "source", title: "Bot, routine or one-off task" },
      { key: "bot", title: "Bot" },
      { key: "routine", title: "Routine" },
    ],
  },
  {
    title: "What",
    groups: [
      { key: "workload", title: "Workload" },
      { key: "wake", title: "Bot wake reason" },
    ],
  },
  {
    title: "How",
    groups: [
      { key: "agent", title: "Runtime" },
      { key: "model", title: "Model" },
      { key: "mode", title: "Fresh or resumed" },
    ],
  },
  {
    title: "Why",
    groups: [
      { key: "cache", title: "Cache at run start" },
      { key: "context", title: "Context size at run end", order: "context" },
    ],
  },
  { title: "Outcome", groups: [{ key: "outcome", title: "Task outcome" }] },
  {
    title: "Time",
    groups: [
      { key: "day", title: "Day (local time)", order: "time" },
      { key: "week", title: "Week starting Monday (local time)", order: "time" },
    ],
  },
];

/** Filters with their API name and URL key, each a multi-select (values
 * comma-joined; the API keeps runs matching any, owner #8801). Bot is the
 * API's `owner` ([`owner_bot`]: a bot's own runs plus runs of the tasks it
 * owns, the split that adds up); a bot's own runs alone are Source = bot
 * (owner #8801 merged the old Owner and Bot filters). `bot` and `routine`
 * already open details in other views, so the Cost page keeps its own keys
 * for those. `label` is the label filter every view shares. */
export const costFilters = [
  { name: "label", param: "label", label: "Label" },
  { name: "owner", param: "cost_bot", label: "Bot" },
  { name: "source", param: "source", label: "Source" },
  { name: "routine", param: "cost_routine", label: "Routine" },
  { name: "agent", param: "agent", label: "Runtime" },
  { name: "model", param: "model", label: "Model" },
  { name: "workload", param: "workload", label: "Workload" },
] as const;

export const DEFAULT_BREAKDOWN = "owner";

/** Every table's dimension. */
export const costBreakdowns = costSections.flatMap((s) => s.groups);

/** The over-time chart's Stack by choices: the dimensions whose groups add up
 * to the total (owner #8789; the server's `usage::NON_ADDITIVE`). Label stays
 * a table with its note. */
export const stackBreakdowns = costBreakdowns.filter((g) => g.key !== "label");

export const breakdownOf = (params: URLSearchParams) => {
  const chosen = params.get("breakdown");
  return stackBreakdowns.some((g) => g.key === chosen) && chosen
    ? chosen
    : DEFAULT_BREAKDOWN;
};

export const breakdownTitle = (key: string) => {
  const title = costBreakdowns.find((g) => g.key === key)?.title ?? key;
  return `Cost by ${title[0].toLowerCase()}${title.slice(1)}`;
};

/** The URL's filters and breakdown, as the query the one aggregate request adds. */
export function costScope(params: URLSearchParams) {
  const out = new URLSearchParams();
  for (const f of costFilters) {
    const value = params.get(f.param);
    if (value) out.set(f.name, value);
  }
  const breakdown = breakdownOf(params);
  if (breakdown !== DEFAULT_BREAKDOWN) out.set("breakdown", breakdown);
  out.set("options", "1");
  return out;
}

const seconds = (ms: number) =>
  new Date(ms).toISOString().slice(0, 19) + "Z";

/**
 * The Cost view's only request: one aggregate, whatever the run count. `tz`
 * (the viewer's IANA zone) makes the server bucket the series and the day and
 * week breakdowns by local calendar days; without it they are UTC.
 */
export const costPath = (
  range: DateRange,
  stepDays?: number,
  scope?: URLSearchParams,
  tz?: string,
) =>
  `/api/stats/cost?since=${encodeURIComponent(seconds(range.start))}` +
  `&until=${encodeURIComponent(seconds(range.end))}` +
  (stepDays ? `&step_days=${stepDays}` : "") +
  (tz ? `&tz=${encodeURIComponent(tz)}` : "") +
  (scope ? `&${scope}` : "");

export function orderRows(rows: CostRow[], order?: CostGroup["order"]) {
  const out = [...rows];
  if (order === "time") return out.sort((a, b) => b.key.localeCompare(a.key));
  if (order === "context")
    return out.sort(
      (a, b) => CONTEXT_ORDER.indexOf(a.key) - CONTEXT_ORDER.indexOf(b.key),
    );
  return out.sort((a, b) => b.cost - a.cost || a.key.localeCompare(b.key));
}

/** A breakdown row's label: a model with cost only from runs counted under
 * another model is marked as sub-calls, not read as a model with no runs. */
export const rowLabel = (r: CostRow) =>
  r.runs === 0 && (r.sub_runs ?? 0) > 0 ? `${r.key} (sub-calls)` : r.display_name ?? r.key;

export const usd = (n: number) =>
  n > 0 && n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;

/** A row's estimated cost: "unpriced" when its only spend is on a model with
 * no price, never "$0.00"; with some priced spend, the amount and a "+". */
export function rowCost(r: Pick<CostRow, "cost" | "unpriced_runs">) {
  if (!(r.unpriced_runs ?? 0)) return usd(r.cost);
  return r.cost > 0 ? `${usd(r.cost)}+` : "unpriced";
}

export function tokenCount(n: number) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export const share = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : "0%";

const reasonLabels: Record<string, string> = {
  no_result: "no result event (killed, crashed, or an agent that reports none)",
  no_model_usage: "result without per-model usage",
  log_missing: "log no longer exists",
  log_reused: "log overwritten by a later run",
  unreadable: "log unreadable",
  not_recorded: "not recorded yet",
  counter_reset: "session counter went backwards",
};
export const reasonLabel = (reason: string) => reasonLabels[reason] ?? reason;

/** Why a period's figure is incomplete, or null when it is complete. */
export function periodGap(b: CostBucket, firstKnown: number | null) {
  if (b.unknown_runs > 0)
    return b.known_runs > 0
      ? `${b.unknown_runs} of ${b.runs} runs unknown, figure is a lower bound`
      : `all ${b.runs} runs unknown, no figure`;
  if (b.known_runs === 0 && (firstKnown === null || b.end <= firstKnown))
    return "before usage data begins, no figure";
  return null;
}

export const bucketTokens = (b: CostRow | CostBucket) =>
  b.input + b.output + b.cache_read + b.cache_write;

/** A plotted total: the period's known sum, or a gap when nothing is known. */
export function totalSeries(
  series: CostSeries,
  value: (b: CostBucket) => number,
): TrendPoint[] {
  return series.buckets.map((b) => {
    const v = b.known_runs > 0 ? value(b) : null;
    return {
      start: b.start * 1000,
      end: b.end * 1000,
      n: b.known_runs,
      unknown: b.unknown_runs,
      mean: v,
      sd: v === null ? null : 0,
      low: v,
      high: v,
    };
  });
}

const barLabel = (b: CostBucket) => localDate(b.start * 1000).slice(5);

/** Keeps every series color distinct; the remainder folds into "other". */
const MAX_SPLIT_GROUPS = 5;

export type StackedBars = {
  groups: string[];
  buckets: { label: string; counts: number[]; gap: string | null }[];
};

type RuntimeLabels = Pick<CostRow, "key" | "display_name">[];

// Apply names after grouping by ID. Legends use unique strings as keys,
// including the synthetic All and other groups.
function groupLabels(keys: string[], split: string, runtimes?: RuntimeLabels) {
  if (split !== "agent" || !runtimes) return keys;
  const labels = keys.map((key) => runtimes.find((r) => r.key === key)?.display_name ?? key);
  return labels.map((name, i) =>
    name === "All" || name === "other" || labels.indexOf(name) !== labels.lastIndexOf(name)
      ? `${name} [${keys[i]}]`
      : name,
  );
}

/** Stacked cost per period by one dimension, largest groups first. */
export function splitBars(series: CostSeries, split: string, runtimes?: RuntimeLabels): StackedBars {
  const sum = new Map<string, number>();
  for (const b of series.buckets)
    for (const [k, v] of Object.entries(b.splits[split] ?? {}))
      sum.set(k, (sum.get(k) ?? 0) + v);
  const keys = [...sum.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);
  const fold = keys.length > MAX_SPLIT_GROUPS;
  // A real group called "other" (outcome has one) joins the fold, not a twin series.
  const named = fold
    ? keys.filter((k) => k !== "other").slice(0, MAX_SPLIT_GROUPS)
    : keys;
  return {
    groups: [...groupLabels(named, split, runtimes), ...(fold ? ["other"] : [])],
    buckets: series.buckets.map((b) => {
      const row = b.splits[split] ?? {};
      const counts = named.map((k) => row[k] ?? 0);
      if (fold)
        counts.push(
          Object.entries(row)
            .filter(([k]) => !named.includes(k))
            .reduce((n, [, v]) => n + v, 0),
        );
      return { label: barLabel(b), counts, gap: periodGap(b, series.first_known) };
    }),
  };
}

const TOKEN_FIELDS = [
  ["cache read", "cache_read"],
  ["cache write", "cache_write"],
  ["input", "input"],
  ["output", "output"],
] as const;

/** Stacked tokens per period by type; output includes thinking. */
export function tokenBars(series: CostSeries): StackedBars {
  return {
    groups: TOKEN_FIELDS.map(([label]) => label),
    buckets: series.buckets.map((b) => ({
      label: barLabel(b),
      counts: TOKEN_FIELDS.map(([, f]) => b[f]),
      gap: periodGap(b, series.first_known),
    })),
  };
}

/** Whole-unit axis labels for narrow chart gutters. */
export const usdTick = (n: number) => `$${n < 10 && n % 1 ? n.toFixed(1) : Math.round(n)}`;

/** Token axis label without a trailing ".0", so it clears the axis title. */
export const tokenTick = (n: number) => tokenCount(n).replace(/\.0(?=[kMB]$)/, "");

/** Most lines a ratio chart draws besides "All"; the rest fold into "other". */
const MAX_RATIO_GROUPS = 4;

const ratioPoint = (b: CostBucket, r: Ratio, unknown: number): TrendPoint => {
  const v = r.n > 0 ? r.cost / r.n : null;
  return {
    start: b.start * 1000,
    end: b.end * 1000,
    n: r.n,
    unknown,
    mean: v,
    sd: v === null ? null : 0,
    low: v,
    high: v,
  };
};

export type RatioLines = {
  groups: string[];
  series: TrendPoint[][];
  gaps: (string | null)[];
};

/**
 * Cost per run or per finished task per period: "All", then the busiest keys of
 * `split` ("model" or "agent"), the rest as "other". A period with no known
 * runs or tasks is a gap, never zero.
 */
export function ratioLines(
  series: CostSeries,
  of: "run" | "task",
  split: string,
  runtimes?: RuntimeLabels,
): RatioLines {
  const all = (b: CostBucket): Ratio =>
    of === "run"
      ? { cost: b.cost, n: b.known_runs }
      : { cost: b.per_task.cost, n: b.per_task.tasks };
  const rows = (b: CostBucket) =>
    (of === "run" ? b.per_run[split] : b.per_task.splits[split]) ?? {};
  const unknown = (b: CostBucket) =>
    of === "run" ? b.unknown_runs : b.per_task.unknown_tasks;
  const volume = new Map<string, number>();
  for (const b of series.buckets)
    for (const [k, r] of Object.entries(rows(b)))
      volume.set(k, (volume.get(k) ?? 0) + r.n);
  const keys = [...volume.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);
  const fold = keys.length > MAX_RATIO_GROUPS;
  const named = fold
    ? keys.filter((k) => k !== "other").slice(0, MAX_RATIO_GROUPS)
    : keys;
  const lines: ((b: CostBucket) => Ratio)[] = [
    all,
    ...named.map((k) => (b: CostBucket) => rows(b)[k] ?? { cost: 0, n: 0 }),
  ];
  if (fold)
    lines.push((b) =>
      Object.entries(rows(b))
        .filter(([k]) => !named.includes(k))
        .reduce((t, [, r]) => ({ cost: t.cost + r.cost, n: t.n + r.n }), {
          cost: 0,
          n: 0,
        }),
    );
  return {
    groups: ["All", ...groupLabels(named, split, runtimes), ...(fold ? ["other"] : [])],
    series: lines.map((line, g) =>
      series.buckets.map((b) => ratioPoint(b, line(b), g === 0 ? unknown(b) : 0)),
    ),
    gaps: series.buckets.map((b) =>
      of === "run" ? periodGap(b, series.first_known) : taskGap(b),
    ),
  };
}

/** Why a period's cost per task is incomplete, or null when it is complete. */
export function taskGap(b: CostBucket) {
  const t = b.per_task;
  if (t.unknown_runs === 0) return null;
  const tasks = t.unknown_tasks
    ? `, ${t.unknown_tasks} finished ${t.unknown_tasks === 1 ? "task has" : "tasks have"} no known run`
    : "";
  return `${t.unknown_runs} unknown ${t.unknown_runs === 1 ? "run" : "runs"} left out${tasks}, figure is incomplete`;
}
