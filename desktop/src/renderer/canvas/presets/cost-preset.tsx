/**
 * Bundled `axe.cost` preset (`canvas.widget.v1`, Tier 1, read-only in v1).
 *
 * Spend over a time range (24h, 7d, 30d) from the data hub's `stats.cost`
 * (`GET /api/stats/cost`): the estimated total with runs and finished tasks,
 * a daily bar series (7d and 30d) with a tooltip per day, and one breakdown
 * (model, runtime or bot) as proportional bars. No actions and no CLI hints.
 */
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Skeleton } from "@axe-os/ui";
import type { StatsCostSnapshot } from "@axe-os/data-hub";
import { usePageFind } from "../../find/find";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspaceStore } from "../../workspace-store";
import styles from "./cost-preset.module.css";

export type CostRange = "24h" | "7d" | "30d";
export type CostBreakdown = "model" | "runtime" | "bot";

const RANGES: { id: CostRange; label: string; title: string }[] = [
  { id: "24h", label: "24h", title: "Last 24 hours" },
  { id: "7d", label: "7d", title: "Last 7 days" },
  { id: "30d", label: "30d", title: "Last 30 days" },
];

/** Breakdown choice → the server's breakdown key (`owner` counts each run once: a bot's runs plus its tasks'). */
const BREAKDOWNS: { id: CostBreakdown; label: string; key: string }[] = [
  { id: "model", label: "Model", key: "model" },
  { id: "runtime", label: "Runtime", key: "agent" },
  { id: "bot", label: "Bot", key: "owner" },
];

/** Rows shown before the rest fold into "Other". */
const TOP_ROWS = 6;

type Totals = { cost: number; runs: number; known_runs?: number; unknown_runs?: number };
type CostRow = Totals & { key: string; display_name?: string };
type Bucket = Totals & { start: number; end: number };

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

/** The top rows by cost, the rest summed into "Other". */
export function topRows(rows: readonly CostRow[], n = TOP_ROWS): CostRow[] {
  const sorted = [...rows].filter((r) => r.cost > 0 || r.runs > 0).sort((a, b) => b.cost - a.cost || b.runs - a.runs);
  if (sorted.length <= n) return sorted;
  const rest = sorted.slice(n - 1);
  return [
    ...sorted.slice(0, n - 1),
    { key: `Other (${rest.length})`, cost: rest.reduce((s, r) => s + r.cost, 0), runs: rest.reduce((s, r) => s + r.runs, 0) },
  ];
}

export const usd = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 1000 ? 0 : 2, minimumFractionDigits: n >= 1000 ? 0 : 2 });
const count = (n: number) => n.toLocaleString("en-US");
const day = (epochSec: number) => new Date(epochSec * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** A share as a whole percent; a small but non-zero share reads "<1%", not "0%". */
export const sharePct = (share: number) => (share > 0 && share < 0.005 ? "<1%" : `${Math.round(share * 100)}%`);

function rangeOf(v: unknown): CostRange {
  return v === "24h" || v === "30d" ? v : "7d";
}

function breakdownOf(v: unknown): CostBreakdown {
  return v === "runtime" || v === "bot" ? v : "model";
}

export function CostPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  usePageFind();
  const workspace = useWorkspaceStore();
  const range = rangeOf(pane.config.range);
  const breakdown = breakdownOf(pane.config.breakdown);
  const [snap, setSnap] = useState<StatsCostSnapshot | null>(null);

  useEffect(
    () =>
      host.hub.subscribe(
        { kind: "stats.cost", since: range, ...(range === "24h" ? {} : { stepDays: 1 }) },
        (s) => setSnap(s),
      ),
    [host, range],
  );

  const view = useMemo(() => decodeCost(snap?.data ?? null), [snap?.data]);
  const rangeTitle = RANGES.find((r) => r.id === range)?.title ?? "Last 7 days";

  useEffect(() => {
    if (!snap || snap.status === "idle" || (snap.status === "loading" && !snap.data)) {
      host.setReadiness("loading");
      host.setTitle(rangeTitle);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? "Failed to load cost");
      host.setTitle(rangeTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle(rangeTitle);
    }
  }, [host, snap, rangeTitle]);

  const configure = (config: Record<string, unknown>) => {
    const patch = { mode: "patch" as const, config };
    if (host.configurePane) host.configurePane(patch);
    else workspace.getState().configurePane(pane.paneId, patch);
  };

  const bdKey = BREAKDOWNS.find((b) => b.id === breakdown)?.key ?? "model";
  const rows = useMemo(() => topRows(view?.breakdowns[bdKey] ?? []), [view, bdKey]);
  const loading = !snap || snap.status === "idle" || (snap.status === "loading" && !snap.data);

  return (
    <div className={styles.root} data-testid={`cost-preset-${pane.paneId}`}>
      <div className={styles.controls}>
        <Segmented data-command="pane.settings" label="Range" options={RANGES} value={range} onChange={(id) => configure({ range: id })} />
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label="Loading cost…" lines={4} />
        </div>
      ) : snap.status === "error" || !view ? (
        <div className={styles.stateBox}>
          <Alert>Unable to load cost: {snap.error ?? "no data"}</Alert>
          <Button data-command="pane.press" size="sm" onClick={() => host.hub.touch("stats", { force: true })}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          <section className={styles.hero} aria-label="Total" data-testid={`cost-total-${pane.paneId}`}>
            <div className={styles.heroMain}>
              <span className={styles.heroLabel}>Estimated spend</span>
              <span className={styles.heroValue}>{usd(view.total.cost)}</span>
            </div>
            <dl className={styles.facts}>
              <div className={styles.fact}>
                <dt>Runs</dt>
                <dd>{count(view.total.runs)}</dd>
              </div>
              {view.finished && (
                <div className={styles.fact}>
                  <dt>Tasks done</dt>
                  <dd>{count(view.finished.tasks)}</dd>
                </div>
              )}
              {view.finished?.cost_per_task != null && (
                <div className={styles.fact}>
                  <dt>Per task</dt>
                  <dd>{usd(view.finished.cost_per_task)}</dd>
                </div>
              )}
            </dl>
            {view.unknownRuns > 0 && (
              <p className={styles.note}>
                {count(view.unknownRuns)} {view.unknownRuns === 1 ? "run has" : "runs have"} no recorded usage and add nothing here.
              </p>
            )}
          </section>

          {view.buckets.length > 1 && <Series buckets={view.buckets} paneId={pane.paneId} />}

          <section className={styles.group} aria-label="Breakdown">
            <div className={styles.groupHead}>
              <h3 className={styles.groupTitle}>By {BREAKDOWNS.find((b) => b.id === breakdown)?.label.toLowerCase()}</h3>
              <Segmented data-command="pane.settings" label="Breakdown" options={BREAKDOWNS} value={breakdown} onChange={(id) => configure({ breakdown: id })} />
            </div>
            {rows.length === 0 ? (
              <p className={styles.empty}>No runs in this period.</p>
            ) : (
              <ul className={styles.bars} data-testid={`cost-breakdown-${pane.paneId}`}>
                {rows.map((r) => {
                  const share = view.total.cost > 0 ? r.cost / view.total.cost : 0;
                  const max = rows[0]?.cost || 1;
                  return (
                    <li key={r.key} className={styles.bar} title={`${r.display_name ?? r.key}: ${usd(r.cost)} · ${count(r.runs)} runs`}>
                      <span className={styles.barKey} data-named={r.display_name ? "" : undefined}>{r.display_name ?? r.key}</span>
                      <svg className={styles.barTrack} viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
                        <rect className={styles.barFill} x="0" y="0" height="4" width={r.cost > 0 ? Math.max(1.5, (r.cost / max) * 100) : 0} />
                      </svg>
                      <span className={styles.barValue}>{usd(r.cost)}</span>
                      <span className={styles.barShare}>{sharePct(share)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function Series({ buckets, paneId }: { buckets: Bucket[]; paneId: string }) {
  const max = Math.max(...buckets.map((b) => b.cost), 0) || 1;
  const w = 10;
  const gap = 3;
  const width = buckets.length * w - gap;
  return (
    <section className={styles.group} aria-label="Daily spend" data-testid={`cost-series-${paneId}`}>
      <div className={styles.groupHead}>
        <h3 className={styles.groupTitle}>Daily</h3>
        <span className={styles.peak}>Peak {usd(max)}</span>
      </div>
      <svg className={styles.series} viewBox={`0 0 ${width} 100`} preserveAspectRatio="none" role="img" aria-label="Spend per day">
        {buckets.map((b, i) => {
          const h = Math.max(1, (b.cost / max) * 100);
          return (
            <rect key={b.start} className={styles.seriesBar} x={i * w} y={100 - h} width={w - gap} height={h}>
              <title>{`${day(b.start)}: ${usd(b.cost)} · ${count(b.runs)} runs`}</title>
            </rect>
          );
        })}
      </svg>
      <div className={styles.axis} aria-hidden="true">
        <span>{day(buckets[0]!.start)}</span>
        <span>{day(buckets[buckets.length - 1]!.start)}</span>
      </div>
    </section>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className={styles.segmented} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button data-command="pane.settings"
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          className={styles.segment}
          data-active={value === o.id || undefined}
          onClick={() => onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
