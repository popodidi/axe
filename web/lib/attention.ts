import { localDate } from "./local-time";
import type { DateRange } from "./stats";

// The Attention view (`GET /api/stats/attention`, crates/axe-core/src/attention.rs):
// one unit is one thing the owner did (a Telegram message, voice note, button
// press or reaction to any bot; a native axe chat message, audio voice note or
// button press from the authenticated owner; or an approval given outside chat);
// asks are what bots asked of the owner, split by the owner's rating.

export type AttentionTally = {
  interactions: number;
  /** Interactions per kind (`attentionKinds`). */
  kinds: Record<string, number>;
  asks: number;
  /** Asks per rating group (`ratingGroups`). */
  ratings: Record<string, number>;
};
export type AttentionBucket = AttentionTally & {
  /** Epoch seconds, [start, end). */
  start: number;
  end: number;
  /** Interactions per bot. */
  bots: Record<string, number>;
};
export type AttentionStats = {
  since: number;
  until: number;
  total: AttentionTally;
  bots: Record<string, AttentionTally>;
  /** Needed share of rated asks; null with none rated. */
  needed_share: number | null;
  series?: { step_days: number; buckets: AttentionBucket[] };
  goals: { name: string; labels: string[]; spent: number; week: number }[];
  bot_options: string[];
  /** Present when asked with `heatmap_days`. */
  heatmap?: AttentionHeatmap;
};
/** Counts per local day and hour of day, the last days up to now. */
export type AttentionHeatmap = {
  /** Local dates (`YYYY-MM-DD`), oldest first, ending today. */
  days: string[];
  /** Per day, the owner's interactions per local hour 0-23. */
  owner: number[][];
  /** Per day, task and bot runs started per local hour 0-23. */
  runs: number[][];
};
/** The heatmaps cover the last two weeks, whatever the period. */
export const HEATMAP_DAYS = 14;

export const attentionKinds = [
  { key: "message", label: "Messages" },
  { key: "voice", label: "Voice notes" },
  { key: "press", label: "Button presses" },
  { key: "reaction", label: "Reactions" },
  { key: "approval", label: "Approvals" },
];
export const ratingGroups = [
  { key: "needed", label: "Needed" },
  { key: "avoidable", label: "Avoidable" },
  { key: "unrated", label: "Unrated" },
];
/** The URL parameter of the bot filter (Cost owns `cost_bot`). */
export const BOT_PARAM = "abot";

const seconds = (ms: number) => new Date(ms).toISOString().slice(0, 19) + "Z";

/** The view's only request: the owner-wide aggregate, bucketed in `tz`. */
export const attentionPath = (
  range: DateRange,
  stepDays: number,
  tz?: string,
  bot?: string | null,
) =>
  `/api/stats/attention?since=${encodeURIComponent(seconds(range.start))}` +
  `&until=${encodeURIComponent(seconds(range.end))}` +
  `&step_days=${stepDays}` +
  (tz ? `&tz=${encodeURIComponent(tz)}` : "") +
  (bot ? `&bot=${encodeURIComponent(bot)}` : "") +
  `&heatmap_days=${HEATMAP_DAYS}`;

export type Bars = {
  groups: string[];
  buckets: { label: string; counts: number[]; gap: string | null }[];
};

/** Keeps every series color distinct; the remainder folds into "other". */
const MAX_GROUPS = 5;

const bucketLabel = (b: AttentionBucket) => localDate(b.start * 1000).slice(5);
/** The period that holds `now` is still filling up. */
const inProgress = (b: AttentionBucket, now: number) =>
  b.start * 1000 <= now && now < b.end * 1000 ? "In progress" : null;

/** Interactions per period stacked by bot, the busiest bots first. */
export function botBars(stats: AttentionStats, now: number): Bars {
  const buckets = stats.series?.buckets ?? [];
  const keys = Object.entries(stats.bots)
    .filter(([, t]) => t.interactions > 0)
    .sort((a, b) => b[1].interactions - a[1].interactions || a[0].localeCompare(b[0]))
    .map(([k]) => k);
  const fold = keys.length > MAX_GROUPS;
  const named = fold ? keys.slice(0, MAX_GROUPS - 1) : keys;
  return {
    groups: fold ? [...named, "other"] : named,
    buckets: buckets.map((b) => {
      const counts = named.map((k) => b.bots[k] ?? 0);
      if (fold)
        counts.push(
          Object.entries(b.bots)
            .filter(([k]) => !named.includes(k))
            .reduce((n, [, v]) => n + v, 0),
        );
      return { label: bucketLabel(b), counts, gap: inProgress(b, now) };
    }),
  };
}

/** Per period, one series per entry of `groups` read from `field`. */
function fieldBars(
  stats: AttentionStats,
  now: number,
  groups: { key: string; label: string }[],
  field: "kinds" | "ratings",
): Bars {
  const total = stats.total[field];
  // Kinds that never occurred stay out of the legend; ratings always show.
  const shown =
    field === "kinds" ? groups.filter((g) => (total[g.key] ?? 0) > 0) : groups;
  return {
    groups: shown.map((g) => g.label),
    buckets: (stats.series?.buckets ?? []).map((b) => ({
      label: bucketLabel(b),
      counts: shown.map((g) => b[field][g.key] ?? 0),
      gap: inProgress(b, now),
    })),
  };
}

export const kindBars = (stats: AttentionStats, now: number) =>
  fieldBars(stats, now, attentionKinds, "kinds");
export const ratingBars = (stats: AttentionStats, now: number) =>
  fieldBars(stats, now, ratingGroups, "ratings");

/** Bots by interactions, then asks, then name. */
export const botRows = (stats: AttentionStats) =>
  Object.entries(stats.bots)
    .map(([key, t]) => ({ key, ...t }))
    .sort(
      (a, b) =>
        b.interactions - a.interactions || b.asks - a.asks || a.key.localeCompare(b.key),
    );

// Shared: `toLocaleString` builds a formatter per call, per heatmap cell (task 3087).
const countFormat = new Intl.NumberFormat("en-US");
export const count = (n: number) => countFormat.format(n);
export const percent = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : "–";

/** The lowest and highest non-zero cell; null when every cell is zero. */
export function heatRange(grid: number[][]) {
  const counts = grid.flat().filter((n) => n > 0);
  return counts.length ? { min: Math.min(...counts), max: Math.max(...counts) } : null;
}

/** A cell's fill opacity: none for zero, then linear from faint (min) to full (max). */
export function heatOpacity(n: number, range: { min: number; max: number } | null) {
  if (n <= 0 || !range) return 0;
  if (range.max === range.min) return 1;
  return 0.2 + (0.8 * (n - range.min)) / (range.max - range.min);
}

const pad2 = (n: number) => String(n).padStart(2, "0");
/** The local hour `h` as a span, e.g. `14:00–15:00`. */
export const hourSpan = (h: number) => `${pad2(h)}:00–${pad2((h + 1) % 24)}:00`;
