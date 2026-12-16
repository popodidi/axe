// The Node view's model: ranges, formatting and chart geometry over
// `GET /api/node/metrics` (crates/axe-core/src/node_metrics.rs).
import type { NodePoint, NodeRuns, NodeSample, NodeSeries } from "./api";
import { addDays, localDateTime, startOfDay } from "./local-time";

export type { NodePoint, NodeRuns, NodeSample, NodeSeries };

/** The server's ranges (`node_metrics::RANGES`); 1h and 6h are raw samples, longer ranges rollups. */
export const NODE_RANGES = ["1h", "6h", "24h", "7d", "14d", "30d"] as const;
export type NodeRange = (typeof NODE_RANGES)[number];
export const nodeRangeOptions: { value: NodeRange; label: string }[] = [
  { value: "1h", label: "Last hour" },
  { value: "6h", label: "Last 6 hours" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "14d", label: "Last 14 days" },
  { value: "30d", label: "Last 30 days" },
];
export const nodeRange = (p: URLSearchParams): NodeRange =>
  (NODE_RANGES as readonly string[]).includes(p.get("range") || "")
    ? (p.get("range") as NodeRange)
    : "6h";
/** One node's series (`?node=`, task 3644); without, the primary node's. */
export const nodePath = (range: NodeRange, node?: string | null) =>
  `/api/node/metrics?range=${range}${node ? `&node=${encodeURIComponent(node)}` : ""}`;

/**
 * Run kinds in stacking order, bottom first, with their label and series
 * slot (`stats-charts.module.css` s0-s3: teal, blue, purple, amber). The
 * order teal, purple, amber, blue keeps every adjacent pair apart under
 * color-vision deficiency in both themes (dataviz validate_palette.js).
 */
export const RUN_KINDS = [
  { key: "task", label: "Task runs", slot: 0 },
  { key: "bot", label: "Bot runs", slot: 2 },
  { key: "service", label: "Services", slot: 3 },
  { key: "scheduled", label: "Scheduled runs", slot: 1 },
] as const;
export type RunKind = (typeof RUN_KINDS)[number]["key"];

const GIB = 2 ** 30;
export const gib = (bytes: number | null | undefined) =>
  bytes === null || bytes === undefined ? "–" : `${(bytes / GIB).toFixed(1)} GiB`;
export const pct = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : `${n.toFixed(n < 10 ? 1 : 0)}%`;
/** Cores with one decimal: `1.3 cores`, `1.0 core`. */
export const cores = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : `${n.toFixed(1)} ${n.toFixed(1) === "1.0" ? "core" : "cores"}`;
/** A whole or one-decimal core count for capacity: `8`, `2.5`. */
export const coreCount = (n: number) => String(Math.round(n * 10) / 10);

/**
 * Cores in use from a busy percent of `capacity` (the node's `cpu_cores`).
 * History is stored as that percent, so it is drawn against the current
 * capacity, like disk history against the current total.
 */
export function cpuCores(percent: number | null | undefined, capacity: number | null | undefined): number | null {
  if (percent === null || percent === undefined || !capacity) return null;
  return (percent / 100) * capacity;
}

/**
 * The CPU chart's axis top for `capacity` cores with headroom: even above
 * two cores, so the midline tick is a whole core count (10 cores: 12, 6).
 */
export function cpuTop(capacity: number): number {
  const v = capacity * 1.05;
  return v <= 2 ? niceMax(v) : 2 * Math.ceil(v / 2);
}

/** The current sample's cores in use: reported, else its percent of capacity. */
export function currentCores(s: NodeSample): number | null {
  return s.cpu_used_cores ?? cpuCores(s.cpu_percent, s.cpu_cores ?? null);
}

export const load = (n: number | null | undefined) =>
  n === null || n === undefined ? "–" : n.toFixed(2);
export const count = (n: number) =>
  Number.isInteger(n) ? String(n) : n.toFixed(1);

/**
 * Disk used as a percent of `total`: `total - free`, like `/node`'s "disk N%"
 * (owner_views.rs). Rollups keep only the bucket's least free space
 * (`disk_free_min`), so history is drawn against the current total.
 */
export function diskUsedPercent(free: number | null | undefined, total: number | null | undefined): number | null {
  if (free === null || free === undefined || !total) return null;
  return (100 * Math.max(0, total - free)) / total;
}

/** Disk used in bytes, `total - free`, against the current total like {@link diskUsedPercent}. */
export function diskUsedBytes(free: number | null | undefined, total: number | null | undefined): number | null {
  if (free === null || free === undefined || !total) return null;
  return Math.max(0, total - free);
}

/**
 * The disk chart's axis top in whole GiB for a `total` of bytes with
 * headroom: a multiple of two tenths of the next nice value, so the midline
 * tick is a whole GiB count (500 GiB: 600, 300) without doubling the axis.
 */
export function diskTopGib(total: number): number {
  const v = (total * 1.05) / GIB;
  const step = (2 * niceMax(v)) / 10;
  return Math.max(2, step * Math.ceil(v / step));
}

export const runTotal = (by: Record<string, number> | undefined) =>
  Object.values(by ?? {}).reduce((a, b) => a + b, 0);

/** Names of one run kind, largest first: `harvis 2, tiktape 1`. */
export function runNames(by: Record<string, number> | undefined): [string, number][] {
  return Object.entries(by ?? {})
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** A sample older than three intervals (and a minute) is stale: the node may be down. */
export function stale(s: NodeSeries): boolean {
  if (!s.current) return true;
  return s.now - s.current.at > Math.max(60, 3 * s.sample_seconds);
}

/** Seconds as a short age: 12s, 4m, 3h, 2d. */
export function age(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/**
 * Index runs of points without an outage between them: a hole wider than
 * 2.5 steps (the node was down) splits lines and areas, never drawn as zero.
 * One empty bucket is not an outage: the node's interval drifts a little
 * past `sample_seconds`, so raw 15 s buckets now and then miss a sample.
 */
export function segments(points: { t: number }[], step: number): number[][] {
  const out: number[][] = [];
  points.forEach((p, i) => {
    const last = out.at(-1);
    if (last && p.t - points[last.at(-1)!].t <= step * 2.5) last.push(i);
    else out.push([i]);
  });
  return out;
}

/** Per point, the cumulative top of each run kind (avg), bottom kind first. */
export function stackRuns(points: NodePoint[]): number[][] {
  return points.map((p) => {
    let y = 0;
    return RUN_KINDS.map((k) => (y += p[`${k.key}_avg`]));
  });
}

/**
 * Nice ticks (epoch seconds) for a time axis of `span` seconds, on round
 * local clock times: whole local hours within a day, local midnights beyond.
 */
export function timeTicks(from: number, to: number): number[] {
  const span = to - from;
  const steps = [600, 1800, 3600, 3 * 3600, 4 * 3600, 6 * 3600, 86400, 2 * 86400, 5 * 86400, 7 * 86400];
  const step = steps.find((s) => span / s <= 7) ?? steps.at(-1)!;
  const out: number[] = [];
  if (step >= 86400) {
    const days = step / 86400;
    let t = startOfDay(from * 1000);
    if (t < from * 1000) t = addDays(t, 1);
    for (; t < to * 1000; t = addDays(t, days)) out.push(t / 1000);
    return out;
  }
  // The zone's offset at `from`, so ticks fall on local hours and half hours.
  const off = -new Date(from * 1000).getTimezoneOffset() * 60;
  for (let t = Math.ceil((from + off) / step) * step - off; t < to; t += step) out.push(t);
  return out;
}

/** Local clock time within a day, the local date beyond. */
export function timeLabel(t: number, span: number): string {
  const at = localDateTime(t * 1000);
  return span <= 86400 * 1.5 ? at.slice(11, 16) : at.slice(5, 10);
}

/** Local date and time of a point, for readouts. */
export const stamp = (t: number) => localDateTime(t * 1000);

/** A y-axis maximum at or above `n`: 1, 2 or 5 times a power of ten. */
export function niceMax(n: number): number {
  if (!(n > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(n));
  return ([1, 2, 5, 10].find((m) => m * p >= n) ?? 10) * p;
}

/**
 * The network chart's series: bytes per second received and sent on the
 * node host's default-route interfaces (`node_metrics.rs`), with a band to
 * each point's peak sample when `banded`. Null when nothing in the range or
 * the newest sample has a reading (a node older than network sampling).
 * Received and sent share the slots of tunnel ingress and egress.
 */
export function netSeries(s: NodeSeries, banded: boolean) {
  const known =
    s.points.some((p) => p.net_rx_avg !== null || p.net_tx_avg !== null) ||
    (s.current?.net_rx_bytes_per_second ?? null) !== null;
  if (!known) return null;
  return [
    {
      label: "Received",
      slot: 0,
      values: s.points.map((p) => p.net_rx_avg),
      peaks: banded ? s.points.map((p) => p.net_rx_max) : undefined,
    },
    {
      label: "Sent",
      slot: 2,
      values: s.points.map((p) => p.net_tx_avg),
      peaks: banded ? s.points.map((p) => p.net_tx_max) : undefined,
    },
  ];
}

/**
 * A sparkline's SVG paths in a `w` x `h` box: `line` through each value
 * scaled to `max` (0 at the bottom), broken at nulls, and `area` closing
 * each run of values down to the bottom. Empty strings with no value.
 */
export function sparkPaths(values: (number | null | undefined)[], max: number, w = 100, h = 24): { line: string; area: string } {
  const n = values.length;
  if (!n || !(max > 0)) return { line: "", area: "" };
  const x = (i: number) => (n === 1 ? w : (i / (n - 1)) * w);
  const y = (v: number) => h - Math.min(1, Math.max(0, v / max)) * h;
  const f = (v: number) => Math.round(v * 100) / 100;
  let line = "";
  let area = "";
  let run: [number, number][] = [];
  const flush = () => {
    if (!run.length) return;
    // A lone point draws as a short flat step so it shows.
    const pts = run.length === 1 ? [[Math.max(0, run[0][0] - w / Math.max(1, n - 1) / 2), run[0][1]], run[0]] : run;
    line += pts.map(([px, py], i) => `${i ? "L" : "M"}${f(px)} ${f(py)}`).join("");
    area += `M${f(pts[0][0])} ${h}` + pts.map(([px, py]) => `L${f(px)} ${f(py)}`).join("") + `L${f(pts[pts.length - 1][0])} ${h}Z`;
    run = [];
  };
  values.forEach((v, i) => {
    if (v === null || v === undefined || !Number.isFinite(v)) flush();
    else run.push([x(i), y(v)]);
  });
  flush();
  return { line, area };
}
