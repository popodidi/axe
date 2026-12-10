// Tunnel use on the Node charts' time grid, from `GET /api/node/tunnels`
// (crates/axe-core/src/tunnel.rs `stats`): open tunnels in the Node view's
// running chart, ingress and egress next to its network chart, requests in
// the Tunnels view. Requests and bytes are per-step counts; the charts draw
// them per second.
import type { TunnelStats, TunnelStatsPoint, TunnelStatsTunnel } from "./api";
import { localDateTime } from "./local-time";
import { niceMax, type NodeRange } from "./node";

export type { TunnelStats, TunnelStatsPoint, TunnelStatsTunnel };

export const tunnelStatsPath = (range: NodeRange) => `/api/node/tunnels?range=${range}`;

/** A chart series in `node-chart.tsx` `TimeSeries` form. */
export type RateSeries = { label: string; slot: number; values: number[] };

/**
 * Series slots for the busiest tunnels then "Other", bottom first: the
 * Node view's run-kind order (teal, purple, amber, blue), which keeps
 * adjacent layers apart under color-vision deficiency.
 */
const SLOTS = [0, 2, 3, 1];

export type Metric = "requests" | "bytes_in" | "bytes_out";

/**
 * One metric per second, stacked by tunnel: the busiest tunnels by name
 * (the server's `tunnels`, at most three), then "Other" for the rest when
 * any is left. With no traffic in the range, one "All tunnels" series.
 */
export function rateSeries(s: TunnelStats, metric: Metric): RateSeries[] {
  const step = Math.max(1, s.step_seconds);
  const per = (v: number) => v / step;
  if (!s.tunnels.length)
    return [{ label: "All tunnels", slot: SLOTS[0], values: s.points.map((p) => per(p[metric])) }];
  const out: RateSeries[] = s.tunnels.map((t, i) => ({
    label: t.name || t.id,
    slot: SLOTS[i % SLOTS.length],
    values: t[metric].map(per),
  }));
  const rest = s.points.map((p, i) => p[metric] - s.tunnels.reduce((a, t) => a + (t[metric][i] ?? 0), 0));
  if (rest.some((v) => v > 0))
    out.push({ label: "Other", slot: SLOTS[SLOTS.length - 1], values: rest.map((v) => per(Math.max(0, v))) });
  return out;
}

/**
 * Average tunnels open in each step, by step time: its tunnel-seconds over
 * the seconds of the step that have passed (the last step is still going).
 * The Node view stacks it with the run kinds' averages.
 */
export function openAverage(s: TunnelStats): Map<number, number> {
  const step = Math.max(1, s.step_seconds);
  return new Map(
    s.points.map((p) => [p.t, p.open_seconds / Math.max(1, Math.min(step, s.now - p.t))]),
  );
}

/**
 * Tunnel bytes per second both ways, stacked: ingress (browsers to apps)
 * and egress (apps to browsers) together are all the bytes the tunnels
 * carried.
 */
export function trafficSeries(s: TunnelStats): RateSeries[] {
  const step = Math.max(1, s.step_seconds);
  return [
    { label: "Ingress", slot: SLOTS[0], values: s.points.map((p) => p.bytes_in / step) },
    { label: "Egress", slot: SLOTS[1], values: s.points.map((p) => p.bytes_out / step) },
  ];
}

/** Per second, at most two significant digits below 10: `0.031/s`, `4.2/s`, `120/s`. */
export function perSecond(n: number): string {
  if (!(n > 0)) return "0";
  if (n >= 100) return String(Math.round(n));
  if (n >= 10) return n.toFixed(1).replace(/\.0$/, "");
  return String(Number(n.toPrecision(2)));
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB"];

/** Bytes per second in binary units: `0 B/s`, `512 B/s`, `1.5 KiB/s`, `20 MiB/s`. */
export function bytesPerSecond(n: number): string {
  if (!(n > 0)) return "0 B/s";
  let v = n;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const shown = v >= 100 ? String(Math.round(v)) : v >= 10 ? v.toFixed(1).replace(/\.0$/, "") : String(Number(v.toPrecision(2)));
  return `${shown} ${BYTE_UNITS[i]}/s`;
}

/**
 * A rate chart's axis over values per second: its top, its unit label, its
 * ticks (plain numbers in the unit) and the readout format.
 */
export type Axis = { top: number; label: string; tick: (n: number) => string; format: (n: number) => string };

/**
 * A byte chart's axis for a largest value of `max` bytes per second: one
 * unit for the whole axis, a nice top in that unit, and ticks as plain
 * numbers (`250`, `1.5`) so they fit the narrow axis; the unit goes in the
 * axis label (`KiB/s`).
 */
export function byteAxis(max: number): Axis {
  let i = 0;
  while (max / 1024 ** i >= 1024 && i < BYTE_UNITS.length - 1) i++;
  const div = 1024 ** i;
  return {
    top: niceMax(max / div) * div,
    label: `${BYTE_UNITS[i]}/s`,
    tick: (n) => String(Number((n / div).toPrecision(3))),
    format: bytesPerSecond,
  };
}

/** Request rate units, by how many seconds each covers. */
const PER = [
  { unit: "s", secs: 1 },
  { unit: "min", secs: 60 },
  { unit: "h", secs: 3600 },
];

/**
 * The requests chart's axis for a largest value of `max` per second: per
 * second, or per minute or hour when the busiest step stays under 0.1 a
 * second or minute, so the ticks stay short (`0.5`, not `0.005`).
 */
export function requestAxis(max: number): Axis {
  const p = PER.find((u) => max * u.secs >= 0.1) ?? PER[PER.length - 1];
  return {
    top: niceMax(max * p.secs) / p.secs,
    label: `Req/${p.unit}`,
    tick: (n) => perSecond(n * p.secs),
    format: (n) => `${perSecond(n * p.secs)}/${p.unit}`,
  };
}

/** The largest stacked total of `series` at any point. */
export const stackMax = (series: { values: number[] }[]): number =>
  Math.max(0, ...(series[0]?.values ?? []).map((_, i) => series.reduce((a, x) => a + (x.values[i] ?? 0), 0)));

/** The step in words: `15 s`, `30 min`, `2 h`. */
export function stepText(step: number): string {
  return step < 60 ? `${step} s` : step < 3600 ? `${step / 60} min` : `${step / 3600} h`;
}

/**
 * The note on the requests and traffic charts when they are partial: a
 * tunnel keeps only its latest `requests_kept` access lines.
 */
export function partialNote(s: TunnelStats): string | null {
  if (s.complete_since === null || s.complete_since === undefined) return null;
  return `Requests and bytes before ${localDateTime(s.complete_since * 1000)} are partial: each tunnel keeps its latest ${s.requests_kept} requests.`;
}
