/**
 * From lines of the local log to batches, as `send/batches.rs` in axe-core
 * does: the same lines, range and secret always give the same batch with the
 * same id, so making one again after a crash never counts anything twice.
 */
import { createHash } from "node:crypto";
import { listed, type Batch, type Event, type LogLine, type Sender } from "./batch";

export const HOUR = 3600;
export const DAY = 86_400;
const EVENTS = 5000;
const CRASHES = 20;

/** What the ids of a batch are made from (`State`). */
export type Ids = { install_id: string; secret: string; first_check: number | null; checked_at: number | null; basic_from: number };
export type Lost = { batches: number; events: number };

/** The Monday-based week `day` is in, both since 1970. */
export const week = (day: number) => Math.floor((day + 3) / 7);
const month = (day: number) => new Date(day * DAY * 1000).toISOString().slice(0, 7);
const n = (l: LogLine, field: string) => (typeof l[field] === "number" ? l[field] : 0);

const derived = (secret: string, parts: (string | number)[]) => createHash("sha256").update([secret, ...parts].join("\0")).digest();
export const batchId = (secret: string, kind: string, from: number, to: number, part: number) => derived(secret, ["batch", kind, from, to, part]).subarray(0, 16);

/** An action is a call of the channel `hub-action` too: one slow or failed call is one line. */
const twice = (l: LogLine) => l.event === "ipc_single" && l.channel === "hub-action";

/** Usage of the hours `from..to` (since 1970). */
export function usage(ids: Ids, sender: Sender, from: number, to: number, lost: Lost, lines: LogLine[]): Batch[] {
  const level = { basic: false, hour: from, installId: Buffer.from(ids.install_id, "hex") } as const;
  const events = lines.flatMap((l): Event[] => {
    const at = n(l, "at");
    if (at < from * HOUR || at >= to * HOUR || twice(l) || typeof l.event !== "string" || !listed(level, l.event)) return [];
    const session = derived(ids.secret, ["session", Math.floor(at / DAY), n(l, "run")]).subarray(0, 8);
    return [{ name: l.event, at, session, line: l }];
  });
  const out: Batch[] = [];
  for (let i = 0; i < events.length; i += EVENTS)
    out.push({ id: batchId(ids.secret, "usage", from, to, i / EVENTS), level, sender, lost: i === 0 ? lost : { batches: 0, events: 0 }, events: events.slice(i, i + EVENTS) });
  return out;
}

/** The lines Basic may need. */
export const basicLine = (event: string) => event === "crash_single" || event === "critical_single" || event === "process";

/** The Basic batch about `to` (Unix seconds): the day's version check if it is `due`, and what happened since `from`. Null when there is nothing to say. */
export function basic(ids: Ids, sender: Sender, from: number, to: number, due: boolean, on: { usage: boolean; reports: boolean }, lost: Lost, lines: LogLine[]): Batch | null {
  const day = Math.floor(to / DAY);
  const events: Event[] = [];
  const add = (name: string, line: LogLine) => events.push({ name, at: day * DAY, line });
  if (due) {
    const since = Math.max(ids.checked_at ?? from, ids.basic_from);
    const runs = (crashed: boolean) => new Set(lines.filter((l) => l.event === "process" && n(l, "run") >= since && (!crashed || l.after_crash === true)).map((l) => l.run)).size;
    const last = ids.checked_at === null ? null : Math.floor(ids.checked_at / DAY);
    const age = day - Math.floor((ids.first_check ?? to) / DAY);
    add("version_check", {
      first_ever: last === null,
      first_this_week: last === null || week(last) !== week(day),
      first_this_month: last === null || month(last) !== month(day),
      install_age: age < 7 ? "under_1_week" : age < 28 ? "under_4_weeks" : age <= 90 ? "under_3_months" : "over_3_months",
      starts: runs(false),
      crashes: runs(true),
      usage_on: on.usage,
      auto_reports_on: on.reports,
    });
  }
  const fresh = lines.filter((l) => n(l, "at") >= from && n(l, "at") < to);
  for (const l of fresh.filter((x) => x.event === "usage_question")) add("usage_question", l);
  for (const l of fresh.filter((x) => x.event === "crash_single").slice(-CRASHES)) add("crash", { ...l, uptime_seconds: Math.max(0, n(l, "at") - n(l, "run")) });
  const problems = new Map<string, { problem: unknown; to_version: number; count: number }>();
  for (const l of fresh.filter((x) => x.event === "critical_single")) {
    const key = `${String(l.problem)} ${n(l, "to_version")}`;
    const p = problems.get(key) ?? { problem: l.problem, to_version: n(l, "to_version"), count: 0 };
    problems.set(key, { ...p, count: p.count + 1 });
  }
  for (const [, p] of [...problems].sort(([a], [b]) => (a < b ? -1 : 1))) add("critical_error", p);
  return events.length ? { id: batchId(ids.secret, "basic", from, to, 0), level: { basic: true, day }, sender, lost, events } : null;
}
