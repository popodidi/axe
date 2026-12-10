"use client";
import { useEffect, useMemo, useState } from "react";
import {
  attentionPath,
  BOT_PARAM,
  botBars,
  botRows,
  count,
  HEATMAP_DAYS,
  kindBars,
  percent,
  ratingBars,
  type AttentionHeatmap,
  type AttentionStats,
  type Bars,
} from "../../lib/attention";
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
  Panel,
  PanelHead,
  Select,
  Skeleton,
  Table,
  Td,
  Th,
} from "../ui";
import { BarChart } from "./stats-charts";
import { Heatmap } from "./heatmap";
import heat from "./heatmap.module.css";
import styles from "./stats.module.css";
import own from "./cost.module.css";

// Owner attention across the whole install (lib/attention.ts): the sibling of
// Cost, with the same period control and layout. Read-only.

function Kpi({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className={styles.kpi}>
      <div className={styles.kpiLabel}>{label}</div>
      <div className={styles.kpiValue}>{value}</div>
      <div className={styles.kpiDetail}>{detail}</div>
    </div>
  );
}

function Stacked({ title, subtitle, bars }: { title: string; subtitle: string; bars: Bars }) {
  return (
    <Panel>
      <BarChart
        title={title}
        subtitle={subtitle}
        groups={bars.groups}
        buckets={bars.buckets}
        labelEvery={bars.buckets.length > 10 ? 5 : 1}
        format={count}
      />
    </Panel>
  );
}

function ByBot({ stats }: { stats: AttentionStats }) {
  return (
    <Panel aria-label="By bot">
      <PanelHead label="By bot" meta="Whole period" />
      <Table>
        <thead>
          <tr>
            <Th>Bot</Th>
            <Th numeric>Interactions</Th>
            <Th numeric>Share</Th>
            <Th numeric>Asks</Th>
            <Th numeric>Needed</Th>
            <Th numeric>Avoidable</Th>
          </tr>
        </thead>
        <tbody>
          {botRows(stats).map((r) => (
            <tr key={r.key}>
              <Td primary>{r.key}</Td>
              <Td numeric>{count(r.interactions)}</Td>
              <Td numeric>{percent(r.interactions, stats.total.interactions)}</Td>
              <Td numeric>{count(r.asks)}</Td>
              <Td numeric>{count(r.ratings.needed ?? 0)}</Td>
              <Td numeric>{count(r.ratings.avoidable ?? 0)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}

function Budgets({ goals }: { goals: AttentionStats["goals"] }) {
  return (
    <Panel aria-label="Goal attention budgets">
      <PanelHead
        label="Goal attention budgets"
        meta="Last 7 days: escalations and approvals on each goal's tasks"
      />
      <Table>
        <thead>
          <tr>
            <Th>Goal</Th>
            <Th>Labels</Th>
            <Th numeric>Spent</Th>
            <Th numeric>Weekly budget</Th>
          </tr>
        </thead>
        <tbody>
          {goals.map((g) => (
            <tr key={g.name}>
              <Td primary>{g.name}</Td>
              <Td>{g.labels.join(", ") || "-"}</Td>
              <Td numeric>{count(g.spent)}</Td>
              <Td numeric>{count(g.week)}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}

// Stable props, so the memoized heatmaps skip the dashboard's every-second render.
const INTERACTIONS: [string, string] = ["interaction", "interactions"];
const RUNS: [string, string] = ["run", "runs"];

/** When activity happens: the last two weeks by local hour, whatever the period. */
function ByHour({ heatmap }: { heatmap: AttentionHeatmap }) {
  const subtitle = `Last ${HEATMAP_DAYS} days, hours in ${timeZone()}`;
  return (
    <section aria-label="By hour of day" className={own.section}>
      <h2 className={own.sectionTitle}>By hour of day</h2>
      <div className={heat.pair}>
        <Panel>
          <Heatmap
            title="Owner activity by hour of day"
            subtitle={subtitle}
            days={heatmap.days}
            grid={heatmap.owner}
            unit={INTERACTIONS}
            slot={0}
          />
        </Panel>
        <Panel>
          <Heatmap
            title="Runs by start hour"
            subtitle={`${subtitle}; task and bot runs`}
            days={heatmap.days}
            grid={heatmap.runs}
            unit={RUNS}
            slot={1}
          />
        </Panel>
      </div>
    </section>
  );
}

export function Attention({
  base,
  params,
  onRange,
}: {
  base: string;
  params: URLSearchParams;
  onRange: (patch: Record<string, string | null>) => void;
}) {
  // The same period URL format as Cost and Stats.
  const custom = isCustomRange(params);
  const rangeQuery = new URLSearchParams(
    ["days", "start", "end"].filter((k) => params.has(k)).map((k) => [k, params.get(k)!]),
  ).toString();
  const [now] = useState(() => Date.now());
  const range = useMemo(
    () => dateRange(new URLSearchParams(rangeQuery), now),
    [rangeQuery, now],
  );
  const today = localDate(now);
  const bot = params.get(BOT_PARAM) || "";
  const weekly = range.error ? false : trendBuckets(range.start, range.end).weekly;
  const path = range.error
    ? ""
    : attentionPath(range, weekly ? 7 : 1, timeZone(), bot || null);
  const [state, setState] = useState<{
    path: string;
    stats?: AttentionStats;
    error?: string;
    /** Survive a reload, so the bot filter stays usable while it runs. */
    bots?: string[];
  } | null>(null);
  useEffect(() => {
    if (!path) return;
    const abort = new AbortController();
    fetch(base + path, { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) throw Error(`HTTP ${r.status}`);
        const stats = (await r.json()) as AttentionStats;
        setState((s) => ({
          path,
          stats,
          // A bot-filtered reply only knows that bot; keep the full list.
          bots: bot ? (s?.bots ?? stats.bot_options) : stats.bot_options,
        }));
      })
      .catch((e: Error) => {
        if (!abort.signal.aborted) setState((s) => ({ path, error: e.message, bots: s?.bots }));
      });
    return () => abort.abort();
  }, [base, path, bot]);
  const current = state?.path === path ? state : null;
  const stats = current?.stats;
  const per = weekly ? "week" : "day";
  const days = range.error ? 1 : Math.max(1, (Math.min(range.end, now) - range.start) / 86_400_000);
  const rated = stats ? (stats.total.ratings.needed ?? 0) + (stats.total.ratings.avoidable ?? 0) : 0;
  const bots = new Set(state?.bots);
  if (bot) bots.add(bot);
  return (
    <div className={styles.desk}>
      <Panel aria-label="Attention scope" className={styles.header}>
        <div className={styles.titleRow}>
          <div>
            <h1 id="list-heading" tabIndex={-1} className={styles.title}>
              Attention
            </h1>
            <p className={styles.lede}>
              How much of your attention axe took across every bot and task: each message, voice
              note, button press and reaction you sent, and each approval. Asks are what bots asked
              of you; your ratings split them into needed and avoidable.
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
                      start: range.error ? today : localDate(range.start),
                      end: range.error ? today : localDate(range.end - 1),
                    }
                  : { days: v, start: null, end: null },
              )
            }
            options={[...quickRangeOptions, { value: "custom", label: "Custom dates" }]}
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
          <Filter
            label="Bot"
            aria-label="Filter by bot"
            value={bot}
            onChange={(v) => onRange({ [BOT_PARAM]: v || null })}
            options={[
              { value: "", label: "All" },
              ...[...bots].sort().map((v) => ({ value: v, label: v })),
            ]}
          />
        </div>
      </Panel>
      {range.error ? (
        <Alert>{range.error}</Alert>
      ) : current?.error ? (
        <Alert>Could not load attention data: {current.error}</Alert>
      ) : !stats ? (
        <Skeleton label="Loading attention…" lines={4} />
      ) : stats.total.interactions === 0 && stats.total.asks === 0 ? (
        <>
          <EmptyState>
            {bot ? "No interactions or asks with this bot in this period." : "No interactions or asks in this period."}
          </EmptyState>
          {stats.heatmap && <ByHour heatmap={stats.heatmap} />}
        </>
      ) : (
        <>
          <section className={styles.kpis} aria-label="Key figures">
            <Kpi
              label="Your interactions"
              value={count(stats.total.interactions)}
              detail={`${count(Math.round(stats.total.interactions / days))} per day`}
            />
            <Kpi label="Asks raised" value={count(stats.total.asks)} detail="Escalations and cards" />
            <Kpi
              label="Needed, of rated asks"
              value={stats.needed_share === null ? "Unrated" : percent(stats.needed_share, 1)}
              detail={`${count(rated)} of ${count(stats.total.asks)} asks rated`}
            />
            <Kpi
              label="Interactions per ask"
              value={
                stats.total.asks > 0
                  ? (stats.total.interactions / stats.total.asks).toFixed(1)
                  : "–"
              }
              detail="Conversation around each ask"
            />
          </section>
          <section aria-label="Over time" className={own.section}>
            <h2 className={own.sectionTitle}>Over time</h2>
            <div className={own.grid}>
              <Stacked
                title="Your interactions by bot"
                subtitle={`Messages, voice notes, presses, reactions and approvals, per local ${per}`}
                bars={botBars(stats, now)}
              />
              <Stacked
                title="Your interactions by kind"
                subtitle={`Per local ${per}; a shaded period is still in progress`}
                bars={kindBars(stats, now)}
              />
              <Stacked
                title="Asks by rating"
                subtitle={`Escalations and cards raised, per local ${per}`}
                bars={ratingBars(stats, now)}
              />
            </div>
          </section>
          {stats.heatmap && <ByHour heatmap={stats.heatmap} />}
          <section aria-label="Who" className={own.section}>
            <h2 className={own.sectionTitle}>Who</h2>
            <div className={own.grid}>
              <ByBot stats={stats} />
              {stats.goals.length > 0 && <Budgets goals={stats.goals} />}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
