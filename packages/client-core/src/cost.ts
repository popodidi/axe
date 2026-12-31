/** What `GET /api/stats/cost` says, read defensively, and money in words. */
type Totals = { cost: number; runs: number; known_runs?: number; unknown_runs?: number };
export type CostRow = Totals & { key: string; display_name?: string };
export type Bucket = Totals & { start: number; end: number };

/** The parts of `/api/stats/cost` this view reads, decoded defensively. */
export type CostView = {
  total: Totals;
  finished: { tasks: number; cost: number; cost_per_task: number | null } | null;
  breakdowns: Record<string, CostRow[]>;
  buckets: Bucket[];
  unknownRuns: number;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function decodeCost(data: Record<string, unknown> | null): CostView | null {
  if (!data || typeof data.total !== "object" || data.total === null) return null;
  const t = data.total as Record<string, unknown>;
  const rows = (v: unknown): CostRow[] =>
    Array.isArray(v)
      ? v
          .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && typeof r.key === "string")
          .map((r) => ({
            key: String(r.key),
            ...(typeof r.display_name === "string" ? { display_name: r.display_name } : {}),
            cost: num(r.cost),
            runs: num(r.runs),
          }))
      : [];
  const breakdowns: Record<string, CostRow[]> = {};
  if (typeof data.breakdowns === "object" && data.breakdowns !== null) {
    for (const [k, v] of Object.entries(data.breakdowns)) breakdowns[k] = rows(v);
  }
  const f = data.finished as Record<string, unknown> | undefined;
  const series = data.series as { buckets?: unknown } | undefined;
  const buckets: Bucket[] = Array.isArray(series?.buckets)
    ? (series.buckets as Record<string, unknown>[]).map((b) => ({
        start: num(b.start),
        end: num(b.end),
        cost: num(b.cost),
        runs: num(b.runs),
      }))
    : [];
  return {
    total: { cost: num(t.cost), runs: num(t.runs), known_runs: num(t.known_runs), unknown_runs: num(t.unknown_runs) },
    finished:
      f && typeof f === "object"
        ? { tasks: num(f.tasks), cost: num(f.cost), cost_per_task: typeof f.cost_per_task === "number" ? f.cost_per_task : null }
        : null,
    breakdowns,
    buckets,
    unknownRuns: num(t.unknown_runs),
  };
}

export const usd = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 1000 ? 0 : 2, minimumFractionDigits: n >= 1000 ? 0 : 2 });

/** What `bot` and its tasks cost in that view; null: not known. */
export function botCost(data: Record<string, unknown> | null, bot: string): number | null {
  const v = decodeCost(data);
  return v && (v.breakdowns.bot?.find((r) => r.key === bot || r.key === `bot:${bot}`)?.cost ?? 0);
}
