"use client";
import { useEffect, useMemo, useState } from "react";
import {
  breakdownOf,
  breakdownTitle,
  bucketTokens,
  stackBreakdowns,
  costFilters,
  costPath,
  costScope,
  costSections,
  DEFAULT_BREAKDOWN,
  isAdditive,
  NON_ADDITIVE_NOTE,
  orderRows,
  periodGap,
  ratioLines,
  reasonLabel,
  rowCost,
  rowLabel,
  share,
  splitBars,
  tokenBars,
  tokenCount,
  tokenTick,
  totalSeries,
  usd,
  usdTick,
  type CostGroup,
  type CostRow,
  type CostSeries,
  type CostStats,
  type StackedBars,
} from "../../lib/cost";
import {
  dateRange,
  isCustomRange,
  quickDays,
  quickRangeOptions,
  trendBuckets,
} from "../../lib/stats";
import { localDate, timeZone } from "../../lib/local-time";
import {
  Alert,
  EmptyState,
  Filter,
  splitValue,
  Panel,
  PanelHead,
  Select,
  Skeleton,
  Table,
  Td,
  Th,
} from "../ui";
import { BarChart, TrendChart } from "./stats-charts";
import styles from "./stats.module.css";
import own from "./cost.module.css";

function Kpi({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className={styles.kpi}>
      <div className={styles.kpiLabel}>{label}</div>
      <div className={styles.kpiValue}>{value}</div>
      <div className={styles.kpiDetail}>{detail}</div>
    </div>
  );
}

function Breakdown({ group, stats }: { group: CostGroup; stats: CostStats }) {
  const rows = orderRows(stats.breakdowns[group.key] ?? [], group.order);
  const additive = isAdditive(stats, group.key);
  return (
    <Panel aria-label={group.title}>
      <PanelHead
        label={group.title}
        meta={additive ? undefined : NON_ADDITIVE_NOTE}
      />
      <Table>
        <thead>
          <tr>
            <Th>Group</Th>
            <Th numeric>Est. cost</Th>
            <Th numeric>Share</Th>
            <Th numeric>Unknown</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <Td primary className={r.display_name ? own.runtimeName : undefined}>{rowLabel(r)}</Td>
              <Td numeric>{rowCost(r)}</Td>
              <Td numeric>{share(r.cost, stats.total.cost)}</Td>
              <Td numeric>{r.unknown_runs}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}

function TokenTypes({ stats }: { stats: CostStats }) {
  const all = stats.token_types.reduce((n, t) => n + t.tokens, 0);
  return (
    <Panel aria-label="Token type">
      <PanelHead label="Token type" meta="Tokens only; cost is not split by type" />
      <Table>
        <thead>
          <tr>
            <Th>Type</Th>
            <Th numeric>Tokens</Th>
            <Th numeric>Share</Th>
          </tr>
        </thead>
        <tbody>
          {stats.token_types.map((t) => (
            <tr key={t.key}>
              <Td primary>{t.key}</Td>
              <Td numeric>{tokenCount(t.tokens)}</Td>
              <Td numeric>{share(t.tokens, all)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}

function Stacked({
  title,
  subtitle,
  bars,
  format,
  tick,
}: {
  title: string;
  subtitle: string;
  bars: StackedBars;
  format: (n: number) => string;
  tick: (n: number) => string;
}) {
  return (
    <Panel>
      <BarChart
        title={title}
        subtitle={subtitle}
        groups={bars.groups}
        buckets={bars.buckets}
        labelEvery={bars.buckets.length > 10 ? 5 : 1}
        format={format}
        tick={tick}
        showTotals={false}
      />
    </Panel>
  );
}

function OverTime({
  series,
  runtimes,
  breakdown,
  additive,
  onBreakdown,
}: {
  series: CostSeries;
  runtimes?: CostRow[];
  breakdown: string;
  /** Whether `breakdown`'s stacks sum to the total. */
  additive: boolean;
  onBreakdown: (key: string) => void;
}) {
  const weekly = series.step_days > 1;
  const per = weekly ? "week" : "day";
  const gaps = series.buckets.map((b) => periodGap(b, series.first_known));
  const estimate = `Estimated at API prices, per local run-end ${per}`;
  const trend = {
    weekly,
    gaps,
    total: true,
    xLabel: "run end",
    groups: ["Total"],
    note: "n counts runs with known usage. Shaded periods are incomplete: unknown runs are left out, never counted as zero.",
  };
  return (
    <section aria-label="Over time" className={own.section}>
      <div className={own.sectionHead}>
        <h2 className={own.sectionTitle}>Over time</h2>
        <Filter
          label="Stack by"
          aria-label="Stack cost chart by"
          value={breakdown}
          onChange={onBreakdown}
          options={stackBreakdowns.map((g) => ({
            value: g.key,
            label: g.title,
          }))}
        />
      </div>
      <div className={own.grid}>
        <Panel>
          <TrendChart
            {...trend}
            title="Estimated cost"
            subtitle={estimate}
            series={[totalSeries(series, (b) => b.cost)]}
            yLabel="Est. cost (USD)"
            format={usd}
            tick={usdTick}
          />
        </Panel>
        <Panel>
          <TrendChart
            {...trend}
            title="Total tokens"
            subtitle={`Input, output, cache read and write, per local run-end ${per}`}
            series={[totalSeries(series, bucketTokens)]}
            yLabel="Tokens"
            format={tokenCount}
            tick={tokenTick}
          />
        </Panel>
        {[breakdown, "source", "model"]
          .filter((key, i, all) => all.indexOf(key) === i)
          .map((key) => (
            <Stacked
              key={key}
              title={breakdownTitle(key)}
              subtitle={
                key === breakdown && !additive
                  ? `${estimate}. ${NON_ADDITIVE_NOTE}`
                  : estimate
              }
              bars={splitBars(series, key, runtimes)}
              format={usd}
              tick={usdTick}
            />
          ))}
        <Stacked
          title="Tokens by type"
          subtitle={`Output includes thinking, per local run-end ${per}`}
          bars={tokenBars(series)}
          format={tokenCount}
          tick={tokenTick}
        />
      </div>
    </section>
  );
}

const RUN_NOTE =
  "Cost per run = estimated cost of the runs that ended that period with known usage ÷ those runs. " +
  "A run counts once, at its whole cost, under the model that cost the most in it. " +
  "n counts those runs (All); unknown runs are left out and counted separately (shaded periods).";
const TASK_NOTE =
  "Cost per task = estimated cost of all runs of the tasks finished that period (last moved to done), " +
  "whenever the runs ended ÷ those tasks. Runs with unknown cost are left out of the ratio and counted " +
  "separately (shaded periods); a task with no known run is not in n. A task counts under the model " +
  "or runtime that cost the most across its runs.";

function PerUnit({ series, runtimes }: { series: CostSeries; runtimes?: CostRow[] }) {
  const weekly = series.step_days > 1;
  const per = weekly ? "week" : "day";
  const charts = [
    { of: "run", split: "model", title: "Cost per run by model", x: "run end", note: RUN_NOTE },
    { of: "run", split: "agent", title: "Cost per run by runtime", x: "run end", note: RUN_NOTE },
    { of: "task", split: "model", title: "Cost per task by model", x: "task done", note: TASK_NOTE },
    { of: "task", split: "agent", title: "Cost per task by runtime", x: "task done", note: TASK_NOTE },
  ] as const;
  return (
    <section aria-label="Per run and per task" className={own.section}>
      <h2 className={own.sectionTitle}>Per run and per task</h2>
      <div className={own.grid}>
        {charts.map((c) => {
          const lines = ratioLines(series, c.of, c.split, runtimes);
          return (
            <Panel key={c.title}>
              <TrendChart
                title={c.title}
                subtitle={`Estimated at API prices, per local ${c.x} ${per}`}
                groups={lines.groups}
                series={lines.series}
                gaps={lines.gaps}
                countGroup={0}
                weekly={weekly}
                total
                xLabel={c.x}
                yLabel={c.of === "run" ? "USD per run" : "USD per task"}
                format={usd}
                tick={usdTick}
                note={c.note}
              />
            </Panel>
          );
        })}
      </div>
    </section>
  );
}

export function Cost({
  base,
  params,
  onRange,
}: {
  base: string;
  params: URLSearchParams;
  onRange: (patch: Record<string, string | null>) => void;
}) {
  // A quick range (`days`) or custom local dates (`days=custom&start&end`),
  // the same URL format as Stats.
  const custom = isCustomRange(params);
  const rangeQuery = new URLSearchParams(
    ["days", "start", "end"]
      .filter((k) => params.has(k))
      .map((k) => [k, params.get(k)!]),
  ).toString();
  const [now] = useState(() => Date.now());
  const range = useMemo(
    () => dateRange(new URLSearchParams(rangeQuery), now),
    [rangeQuery, now],
  );
  const today = localDate(now);
  const isoDate = localDate;
  const breakdown = breakdownOf(params);
  const active = costFilters.some((f) => params.get(f.param));
  // One request whatever the range or filters: the server aggregates and buckets.
  // No request for invalid custom dates (an alert explains them instead).
  const path = range.error
    ? ""
    : costPath(
        range,
        trendBuckets(range.start, range.end).weekly ? 7 : 1,
        costScope(params),
        timeZone(),
      );
  const [state, setState] = useState<{
    path: string;
    stats?: CostStats;
    error?: string;
    /** Survive a reload, so the filters stay usable while it runs. */
    options?: Record<string, string[]>;
  } | null>(null);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    fetch(base + path, { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw Error(`HTTP ${r.status}`);
        const stats = (await r.json()) as CostStats;
        setState({ path, stats, options: stats.filter_options });
      })
      .catch((e: Error) => {
        if (!abort.signal.aborted)
          setState((s) => ({ path, error: e.message, options: s?.options }));
      });
    return () => abort.abort();
  }, [base, path]);
  const current = state?.path === path ? state : null;
  const stats = current?.stats;
  const reasons = stats ? Object.entries(stats.coverage.unknown_reasons) : [];
  const tokens = stats
    ? stats.token_types.reduce((n, t) => n + t.tokens, 0)
    : 0;
  return (
    <div className={styles.desk}>
      <Panel aria-label="Cost scope" className={styles.header}>
        <div className={styles.titleRow}>
          <div>
            <h1 id="list-heading" tabIndex={-1} className={styles.title}>
              Cost
            </h1>
            <p className={styles.lede}>
              Token usage of the whole install: every task and bot run. Cost is an API-price
              estimate, not a bill.
            </p>
          </div>
        </div>
        <div className={styles.filters}>
          <Select
            label="Period"
            ariaLabel="Date range"
            value={custom ? "custom" : quickDays(params)}
            onChange={(v) =>
              onRange(
                v === "custom"
                  ? {
                      days: "custom",
                      start: range.error ? today : isoDate(range.start),
                      end: range.error ? today : isoDate(range.end - 1),
                    }
                  : { days: v, start: null, end: null },
              )
            }
            options={[
              ...quickRangeOptions,
              { value: "custom", label: "Custom dates" },
            ]}
          />
          {custom && (
            <>
              <label className={styles.dateField}>
                From
                <input
                  type="date"
                  aria-label="From date"
                  max={today}
                  value={params.get("start") || ""}
                  onChange={(e) => onRange({ start: e.target.value })}
                />
              </label>
              <label className={styles.dateField}>
                To (inclusive)
                <input
                  type="date"
                  aria-label="To date (inclusive)"
                  max={today}
                  value={params.get("end") || ""}
                  onChange={(e) => onRange({ end: e.target.value })}
                />
              </label>
            </>
          )}
          {costFilters.map((f) => {
            const value = params.get(f.param) || "";
            // Values from a shared URL stay selectable if the period lacks them.
            const values = new Set(state?.options?.[f.name]);
            for (const v of splitValue(value)) values.add(v);
            return (
              <Filter
                key={f.name}
                label={f.label}
                aria-label={`Filter by ${f.label.toLowerCase()}`}
                multiple
                value={value}
                onChange={(v) => onRange({ [f.param]: v || null })}
                options={[
                  { value: "", label: "All" },
                  ...[...values].sort().map((v) => ({
                    value: v,
                    label: f.name === "agent" ? stats?.breakdowns.agent?.find((r) => r.key === v)?.display_name ?? v : v,
                  })),
                ]}
              />
            );
          })}
        </div>
      </Panel>
      {range.error ? (
        <Alert>{range.error}</Alert>
      ) : current?.error ? (
        <Alert>Could not load cost data: {current.error}</Alert>
      ) : !stats ? (
        <Skeleton label="Loading cost…" lines={4} />
      ) : stats.coverage.runs === 0 ? (
        <EmptyState>
          {active
            ? "No finished runs match these filters."
            : "No finished runs in this period."}
        </EmptyState>
      ) : (
        <>
          <section className={styles.kpis} aria-label="Key figures">
            <Kpi
              label="Estimated cost"
              value={rowCost(stats.total)}
              detail={
                stats.coverage.unpriced
                  ? `API-price estimate of known runs; ${stats.coverage.unpriced} on a model with no price left out`
                  : "API-price estimate of known runs"
              }
            />
            <Kpi
              label="Runs with usage"
              value={`${stats.coverage.known} / ${stats.coverage.runs}`}
              detail={`${stats.coverage.unknown} unknown, counted as no data`}
            />
            <Kpi
              label="Cost per finished task"
              value={
                stats.finished.cost_per_task === null
                  ? "Unknown"
                  : usd(stats.finished.cost_per_task)
              }
              detail={`${stats.finished.tasks} done tasks with known runs`}
            />
            <Kpi
              label="Tokens"
              value={tokenCount(tokens)}
              detail="Input, output, cache read and write"
            />
          </section>
          {reasons.length > 0 && (
            <Panel aria-label="Unknown runs">
              <PanelHead
                label="Why some runs are unknown"
                meta="Excluded from cost, never counted as zero"
              />
              <ul className={own.reasons}>
                {reasons.map(([reason, n]) => (
                  <li key={reason}>
                    {n} · {reasonLabel(reason)}
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          {stats.series && (
            <OverTime
              series={stats.series}
              runtimes={stats.breakdowns.agent}
              breakdown={breakdown}
              additive={isAdditive(stats, breakdown)}
              onBreakdown={(key) =>
                onRange({
                  breakdown: key === DEFAULT_BREAKDOWN ? null : key,
                })
              }
            />
          )}
          {!!stats.series?.buckets.length && (
            <PerUnit series={stats.series} runtimes={stats.breakdowns.agent} />
          )}
          {costSections.map((section) => (
            <section
              key={section.title}
              aria-label={section.title}
              className={own.section}
            >
              <h2 className={own.sectionTitle}>{section.title}</h2>
              <div className={own.grid}>
                {section.groups.map((g) => (
                  <Breakdown key={g.key} group={g} stats={stats} />
                ))}
                {section.title === "Why" && <TokenTypes stats={stats} />}
              </div>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
