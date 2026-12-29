/**
 * The `axe.pulse` overview's daily and hourly numbers (pure): spend, finished
 * tasks, attention and runs over the last 14 local days, decoded defensively
 * from the stats views.
 */
import type { StatsData, TaskSummary } from "@axe-os/api-types";
import { ownerKey } from "@axe-os/client-core";

export const DAYS = 14;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown) => (isObj(v) ? v : {});
const list = (v: unknown) => (Array.isArray(v) ? v : []).filter(isObj);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v : "");
export const sum = (l: readonly number[]) => l.reduce((a, b) => a + b, 0);

/** Local midnights of the last 14 days, today last. */
export function lastDays(now: number): Date[] {
  const today = new Date(now);
  return Array.from({ length: DAYS }, (_, i) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - (DAYS - 1 - i)));
}
export const dayKey = (at: number | Date) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// ---- Spend -----------------------------------------------------------------

export type CostDay = { day: Date; cost: number; runs: number; models: Record<string, number>; owners: Record<string, number> };
export type Cost = { days: CostDay[]; total: number; runs: number };

const costs = (v: unknown) => Object.fromEntries(Object.entries(obj(v)).map(([k, x]) => [k, num(x)]));

export function digestCost(data: StatsData): Cost {
  const total = obj(data.total);
  const days = list(obj(data.series).buckets).slice(-DAYS);
  return {
    days: days.map((b) => ({
      // Buckets are 24 h long: past a clock change one starts an hour off its midnight.
      day: new Date((num(b.start) + 7200) * 1000),
      cost: num(b.cost),
      runs: num(b.runs),
      models: costs(obj(b.splits).model),
      owners: costs(obj(b.splits).owner),
    })),
    total: num(total.cost),
    runs: num(total.runs),
  };
}

/** A model id without its provider and vendor: `claude-opus-4-1` reads `opus 4.1`. */
export const modelName = (m: string) =>
  m
    .replace(/^.*\//, "")
    .replace(/^claude-/, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2");

/** Spend per day by model, or one bot's; what no model claims counts as Other. */
export function spendByDay(cost: Cost, bot: string): Record<string, number>[] {
  return cost.days.map((d) => {
    if (bot) return { [bot]: d.owners[bot] ?? 0 };
    const out: Record<string, number> = {};
    for (const [model, v] of Object.entries(d.models)) out[modelName(model)] = (out[modelName(model)] ?? 0) + v;
    const rest = d.cost - sum(Object.values(out));
    if (rest > 0.005) out[OTHER] = (out[OTHER] ?? 0) + rest;
    return out;
  });
}

// ---- Finished tasks and task runs ------------------------------------------

export type History = {
  days: Date[];
  /** Tasks whose latest move is to done: the day's index and the task. */
  done: { day: number; task: number }[];
  /** When each task was done, epoch ms. */
  doneAt: Map<number, number>;
  runs: { day: number; hour: number; task: number }[];
};

export function digestHistory(data: StatsData, now: number): History {
  const days = lastDays(now);
  const index = new Map(days.map((d, i) => [dayKey(d), i]));
  const last = new Map<number, Record<string, unknown>>();
  for (const e of list(data.events)) {
    if (e.kind !== "state" || e.from_value === e.to_value) continue;
    const prev = last.get(num(e.task_id));
    if (!prev || num(e.id) > num(prev.id)) last.set(num(e.task_id), e);
  }
  const out: History = { days, done: [], doneAt: new Map(), runs: [] };
  for (const [task, e] of last) {
    const at = Date.parse(str(e.at));
    if (e.to_value !== "done" || !Number.isFinite(at)) continue;
    out.doneAt.set(task, at);
    const day = index.get(dayKey(at));
    if (day !== undefined) out.done.push({ day, task });
  }
  for (const r of list(data.runs)) {
    const at = Date.parse(str(r.started_at));
    const day = index.get(dayKey(at));
    if (day !== undefined) out.runs.push({ day, hour: new Date(at).getHours(), task: num(r.task_id) });
  }
  return out;
}

/** Who owns each task, for the history's bare ids. */
export function taskOwners(...lists: (readonly Pick<TaskSummary, "id" | "owner">[])[]): Map<number, string> {
  return new Map(lists.flatMap((l) => l.map((t) => [t.id, ownerKey(t.owner)] as const)));
}

/** Tasks done per day by owner (all under "Completed" when no owner is known). */
export function doneByDay(history: History, owners: Map<number, string> | null, bot: string): Record<string, number>[] {
  const out: Record<string, number>[] = history.days.map(() => ({}));
  for (const { day, task } of history.done) {
    const key = owners ? (owners.get(task) ?? ownerKey(null)) : "Completed";
    if (bot && key !== bot) continue;
    out[day]![key] = (out[day]![key] ?? 0) + 1;
  }
  return out;
}

// ---- Stacked days ----------------------------------------------------------

export const OTHER = "Other";
const TOP = 4;
export type Stack = {
  keys: { name: string; total: number; color: string }[];
  /** Per day, one value per key. */
  days: number[][];
  totals: number[];
  total: number;
};

/** Daily maps as stacked columns: the four largest keys, the rest as Other. */
export function stackDays(perDay: readonly Record<string, number>[], single: boolean): Stack {
  const totals = new Map<string, number>();
  for (const m of perDay) for (const [k, v] of Object.entries(m)) if (v > 0) totals.set(k, (totals.get(k) ?? 0) + v);
  const ranked = [...totals].filter(([k]) => k !== OTHER).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rest = totals.get(OTHER) ?? 0;
  const keep = ranked.length + (rest > 0 ? 1 : 0) <= TOP + 1 ? ranked : ranked.slice(0, TOP);
  const other = rest + sum(ranked.slice(keep.length).map((r) => r[1]));
  const keys = keep.map(([name, total], i) => ({ name, total, color: single ? "var(--chart-fill)" : `var(--series-${i})` }));
  if (other > 0) keys.push({ name: OTHER, total: other, color: "var(--series-none)" });
  const index = new Map(keys.map((k, i) => [k.name, i]));
  const days = perDay.map((m) => {
    const col = keys.map(() => 0);
    for (const [k, v] of Object.entries(m)) if (v > 0) col[index.get(k) ?? keys.length - 1]! += v;
    return col;
  });
  return { keys, days, totals: days.map(sum), total: sum(keys.map((k) => k.total)) };
}

// ---- Attention and runs by hour --------------------------------------------

export type Attention = {
  bot: string;
  days: Date[];
  /** Interactions and asks per day; null when the server gave no series. */
  perDay: number[] | null;
  asks: number[] | null;
  /** Per day and hour; null on a server without the heatmap. */
  owner: number[][] | null;
  runs: number[][] | null;
};

export function digestAttention(data: StatsData, bot: string, now: number): Attention {
  const buckets = list(obj(data.series).buckets);
  const series = (key: string) => (buckets.length === DAYS ? buckets.map((b) => num(b[key])) : null);
  const heat = obj(data.heatmap);
  const keys = Array.isArray(heat.days) ? heat.days.map(str) : [];
  const grid = (v: unknown) =>
    keys.length > 0 && Array.isArray(v) && v.length === keys.length
      ? v.map((row: unknown) => Array.from({ length: 24 }, (_, h) => num(Array.isArray(row) ? row[h] : 0)))
      : null;
  const owner = grid(heat.owner);
  const days = owner
    ? keys.map((k) => {
        const [y, m, d] = k.split("-").map(Number);
        return new Date(y!, m! - 1, d!);
      })
    : lastDays(now);
  return { bot, days, perDay: owner?.map(sum) ?? series("interactions"), asks: series("asks"), owner, runs: grid(heat.runs) };
}

export type Lens = "you" | "runs";
/** A day and hour grid with its totals; `grid` is null when only days (or nothing) are known. */
export type Heat = { days: Date[]; grid: number[][] | null; perDay: number[] | null; unit: string };

/** What the heatmap shows: the owner's interactions, or runs started (task runs only, from the history, when the server has no hourly runs). */
export function heatOf(lens: Lens, attention: Attention | null, history: History | null, owners: Map<number, string>, bot: string, now: number): Heat {
  const days = attention?.days ?? history?.days ?? lastDays(now);
  if (lens === "you") return { days, grid: attention?.owner ?? null, perDay: attention?.perDay ?? null, unit: "interaction" };
  if (attention?.runs) return { days, grid: attention.runs, perDay: attention.runs.map(sum), unit: "run" };
  if (!history) return { days, grid: null, perDay: null, unit: "run" };
  const grid = history.days.map(() => Array<number>(24).fill(0));
  for (const r of history.runs) if (!bot || owners.get(r.task) === bot) grid[r.day]![r.hour]!++;
  return { days: history.days, grid, perDay: grid.map(sum), unit: "task run" };
}
