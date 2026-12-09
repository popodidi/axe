"use client";
import { useEffect, useState } from "react";
import {
  age,
  coreCount,
  cores,
  count,
  cpuCores,
  cpuTop,
  currentCores,
  diskTopGib,
  diskUsedBytes,
  diskUsedPercent,
  gib,
  load,
  nodePath,
  nodeRange,
  nodeRangeOptions,
  niceMax,
  pct,
  RUN_KINDS,
  runNames,
  runTotal,
  stale,
  type NodeRange,
  type NodeSeries,
} from "../../lib/node";
import { getJson } from "../../lib/store";
import {
  byteAxis,
  bytesPerSecond,
  openNow,
  openTop,
  partialNote,
  perSecond,
  rateSeries,
  requestAxis,
  stackMax,
  stepText,
  tunnelStatsPath,
  type Axis,
  type Metric,
  type TunnelStats,
} from "../../lib/node-tunnels";
import { isOff } from "../../lib/tunnels";
import { runtimeRows, type RuntimesView } from "../../lib/runtimes";
import { timeZone } from "../../lib/local-time";
import { Alert, EmptyState, Panel, PanelHead, Select, Skeleton, Table, Td, Th, cx } from "../ui";
import { TimeChart } from "./node-chart";
import stats from "./stats.module.css";
import styles from "./node.module.css";

const GIB = 2 ** 30;
/** How often the view refetches; the node samples every `sample_seconds`. */
const REFRESH_MS = 15000;

function Kpi({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className={stats.kpi}>
      <div className={stats.kpiLabel}>{label}</div>
      <div className={stats.kpiValue}>{value}</div>
      <div className={stats.kpiDetail}>{detail}</div>
    </div>
  );
}

function useNodeSeries(base: string, range: NodeRange) {
  const [state, setState] = useState<{ range: NodeRange; data?: NodeSeries; error?: string } | null>(
    null,
  );
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<NodeSeries>(base + nodePath(range), { signal: c.signal })
        .then((data) => setState({ range, data }))
        .catch((e) => {
          if (!c.signal.aborted) setState((s) => ({ range, data: s?.data, error: String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, range]);
  return state;
}

function useRuntimes(base: string) {
  const [state, setState] = useState<{ data?: RuntimesView; error?: string } | null>(null);
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<RuntimesView>(`${base}/api/runtimes`, { signal: c.signal })
        .then((data) => setState({ data }))
        .catch((e) => {
          if (!c.signal.aborted) setState((s) => ({ data: s?.data, error: String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base]);
  return state;
}

/**
 * The node's runtimes, read only: state and the one meter each line shows
 * (share of the week, or the week's spend for a runtime billed per use).
 * Runtimes are set up and changed in the Runtimes view (or Telegram /runtimes).
 */
function Runtimes({ base }: { base: string }) {
  const state = useRuntimes(base);
  const v = state?.data;
  const rows = v ? runtimeRows(v) : [];
  const meta = v?.stale
    ? v.report_age_seconds === null || v.report_age_seconds === undefined
      ? "no report yet"
      : `reported ${age(v.report_age_seconds)} ago`
    : "live";
  return (
    <Panel aria-label="Runtimes">
      <PanelHead label="Runtimes" meta={meta} />
      {state?.error && !v ? (
        <Alert>Could not load runtimes: {state.error}</Alert>
      ) : !v ? (
        <Skeleton label="Loading runtimes…" lines={2} />
      ) : rows.length === 0 ? (
        <EmptyState>No runtime reported.</EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Runtime</Th>
              <Th>Tool</Th>
              <Th>State</Th>
              <Th>This week</Th>
              <Th numeric>Running</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <Td primary>{r.name}</Td>
                <Td>{r.tool}</Td>
                <Td>{r.attention ? <strong>{r.state}</strong> : r.state}</Td>
                <Td>{r.meter}</Td>
                <Td numeric>{r.running}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}

/** `GET /api/node/tunnels` for `range`; `off` when the server has tunnels turned off (404). */
function useTunnelStats(base: string, range: NodeRange) {
  const [state, setState] = useState<{ range: NodeRange; data?: TunnelStats; off?: boolean; error?: string } | null>(
    null,
  );
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<TunnelStats>(base + tunnelStatsPath(range), { signal: c.signal })
        .then((data) => setState({ range, data }))
        .catch((e) => {
          if (c.signal.aborted) return;
          if (isOff(e)) setState({ range, off: true });
          else setState((s) => ({ range, data: s?.data, error: String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, range]);
  return state;
}

/** Each tunnel chart's metric, title, readout format and axis for its largest value. */
const TUNNEL_RATES: { metric: Metric; title: string; what: string; format: (n: number) => string; axis: (max: number) => Axis }[] = [
  { metric: "requests", title: "Requests per second", what: "requests", format: (n) => `${perSecond(n)}/s`, axis: requestAxis },
  { metric: "bytes_in", title: "Ingress", what: "bytes from browsers to apps", format: bytesPerSecond, axis: byteAxis },
  { metric: "bytes_out", title: "Egress", what: "bytes from apps to browsers", format: bytesPerSecond, axis: byteAxis },
];

/**
 * Tunnel use over the page's range: open tunnels, requests per second and
 * bytes each way, stacked by the busiest tunnels. Nothing when the server
 * has tunnels off; the tunnel list itself is the Tunnels view.
 */
function Tunnels({ base, range }: { base: string; range: NodeRange }) {
  const state = useTunnelStats(base, range);
  if (state?.off) return null;
  const s = state?.data;
  const loading = state?.range !== range;
  const note = s ? partialNote(s) : null;
  return (
    <section aria-label="Tunnels" className={styles.section}>
      <div>
        <h2 className={stats.sectionTitle}>Tunnels</h2>
        <p className={stats.sectionLede}>
          {s
            ? `${openNow(s)} open now. Requests count when they start; a WebSocket counts once, with its bytes, when it closes.`
            : "Tunnel use over this range."}
        </p>
        {note && <p className={stats.sectionLede}>{note}</p>}
      </div>
      {state?.error && !s ? (
        <Alert>Could not load tunnel stats: {state.error}</Alert>
      ) : !s ? (
        <Skeleton label="Loading tunnel stats…" lines={3} />
      ) : (
        <div className={cx(styles.charts, styles.pairs, loading && styles.loading)} aria-busy={loading}>
          {state?.error && <Alert>Could not refresh: {state.error}</Alert>}
          <Panel>
            <TimeChart
              title="Open tunnels"
              subtitle={`Most open at once per ${stepText(s.step_seconds)}`}
              points={s.points}
              step={s.step_seconds}
              from={s.from}
              to={s.to}
              series={[{ label: "Open tunnels", slot: 0, values: s.points.map((p) => p.open) }]}
              yMax={openTop(Math.max(0, ...s.points.map((p) => p.open)))}
              format={count}
              tick={(n) => String(Math.round(n))}
              yLabel="Tunnels"
            />
          </Panel>
          {TUNNEL_RATES.map((r) => {
            const series = rateSeries(s, r.metric);
            const axis = r.axis(stackMax(series));
            return (
              <Panel key={r.metric}>
                <TimeChart
                  title={r.title}
                  subtitle={`${r.what[0].toUpperCase()}${r.what.slice(1)}, averaged per ${stepText(s.step_seconds)}${series.length > 1 ? "; stacked by tunnel" : ""}`}
                  points={s.points}
                  step={s.step_seconds}
                  from={s.from}
                  to={s.to}
                  stacked={series.length > 1}
                  series={series}
                  yMax={axis.top}
                  format={r.format}
                  tick={axis.tick}
                  yLabel={axis.label}
                />
              </Panel>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** The server, the node binary and the CLI on the node host (`node_metrics.rs`). */
function versions(s: NodeSeries): [string, string | null][] {
  return [
    ["axe server", s.server_version],
    ["node", s.current?.node_version ?? null],
    ["CLI", s.current?.cli_version ?? null],
  ];
}

/** What the points are, for chart subtitles. */
function source(s: NodeSeries): string {
  const step = s.step_seconds;
  const per = step < 60 ? `${step} s` : step < 3600 ? `${step / 60} min` : `${step / 3600} h`;
  return s.source === "raw"
    ? step <= s.sample_seconds
      ? `Raw ${s.sample_seconds} s samples`
      : `Raw samples, averaged per ${per}; band to the peak`
    : `5-minute rollups, averaged per ${per}; band to the peak`;
}

/** The disk chart's subtitle: each point is its span's least free space, so the peak used. */
function diskSource(s: NodeSeries, total: number): string {
  const step = s.step_seconds;
  const per = step < 60 ? `${step} s` : step < 3600 ? `${step / 60} min` : `${step / 3600} h`;
  const of = `of the current ${gib(total)}`;
  return s.source === "raw"
    ? step <= s.sample_seconds
      ? `Raw ${s.sample_seconds} s samples, ${of}`
      : `Raw samples, peak per ${per}, ${of}`
    : `5-minute rollups, peak per ${per}, ${of}`;
}

/**
 * The CPU chart's series and axis: cores against the node's capacity, or
 * busy percent from a node older than cores (`capacity` null).
 */
function cpuChart(s: NodeSeries, capacity: number | null) {
  const banded = !(s.source === "raw" && s.step_seconds <= s.sample_seconds);
  if (!capacity)
    return {
      yMax: 100,
      series: [
        {
          label: "CPU",
          slot: 0,
          values: s.points.map((p) => p.cpu_avg),
          peaks: banded ? s.points.map((p) => p.cpu_max) : undefined,
        },
      ],
      format: pct,
      tick: (n: number) => `${n}%`,
      yLabel: "Busy %",
    };
  return {
    reference: { value: capacity, label: `capacity ${coreCount(capacity)}` },
    yMax: cpuTop(capacity),
    series: [
      {
        label: "CPU",
        slot: 0,
        values: s.points.map((p) => cpuCores(p.cpu_avg, capacity)),
        peaks: banded ? s.points.map((p) => cpuCores(p.cpu_max, capacity)) : undefined,
      },
    ],
    format: cores,
    tick: coreCount,
    yLabel: "Cores",
  };
}

export function Node({
  base,
  params,
  onRange,
}: {
  base: string;
  params: URLSearchParams;
  onRange: (patch: Record<string, string | null>) => void;
}) {
  const range = nodeRange(params);
  const state = useNodeSeries(base, range);
  // While a new range loads, the previous charts stay at reduced opacity.
  const s = state?.data;
  const loading = state?.range !== range;
  const cur = s?.current ?? null;
  const memTotal = cur?.mem_total_bytes ?? null;
  // Null from a node older than cores: the CPU tile and chart fall back to percent.
  const cpuCap = cur?.cpu_cores ?? null;
  const diskTotal = cur?.disk_total_bytes ?? null;
  const diskFree = cur?.disk_free_bytes ?? null;
  return (
    <div className={stats.desk}>
      <Panel aria-label="Node scope" className={stats.header}>
        <div className={stats.titleRow}>
          <div>
            <h1 id="list-heading" tabIndex={-1} className={stats.title}>
              Node
            </h1>
            <p className={stats.lede}>
              Host load and running runs of the axe node. Times are local ({timeZone()}).
            </p>
            {s && (
              <p className={styles.versions} aria-label="Versions">
                {versions(s).map(([label, v]) => (
                  <span key={label}>
                    {label} <code>{v ?? "?"}</code>
                  </span>
                ))}
              </p>
            )}
          </div>
        </div>
        <div className={stats.filters}>
          <Select
            label="Range"
            ariaLabel="Time range"
            value={range}
            onChange={(v) => onRange({ range: v })}
            options={nodeRangeOptions}
          />
        </div>
      </Panel>
      {state?.error && !s ? (
        <Alert>Could not load node metrics: {state.error}</Alert>
      ) : !s ? (
        <Skeleton label="Loading node metrics…" lines={4} />
      ) : !cur ? (
        <EmptyState>
          No node samples yet. The node reports every [node_metrics] sample_seconds (15 s by default) once it runs this
          version.
        </EmptyState>
      ) : (
        <div className={cx(styles.body, loading && styles.loading)} aria-busy={loading}>
          {state?.error && <Alert>Could not refresh: {state.error}</Alert>}
          {stale(s) && (
            <Alert>
              The last sample is {age(s.now - cur.at)} old: the node may be down or unable to reach the server.
            </Alert>
          )}
          <section className={stats.kpis} aria-label="Current values">
            <Kpi
              label="CPU"
              value={cpuCap ? cores(currentCores(cur)) : pct(cur.cpu_percent)}
              detail={`${cpuCap ? `of ${coreCount(cpuCap)} · ` : ""}load ${load(cur.load1)} · ${load(cur.load5)} · ${load(cur.load15)}`}
            />
            <Kpi
              label="Memory used"
              value={gib(cur.mem_used_bytes)}
              detail={
                memTotal ? `of ${gib(memTotal)}` : "total unknown"
              }
            />
            <Kpi
              label="Disk used"
              value={gib(diskUsedBytes(diskFree, diskTotal))}
              detail={
                diskTotal && diskFree !== null
                  ? `of ${gib(diskTotal)} · ${pct(diskUsedPercent(diskFree, diskTotal))} · ${cur.disk_path || "run volume"}`
                  : `total unknown · ${cur.disk_path || "run volume"}`
              }
            />
            <Kpi
              label="Running runs"
              value={String(RUN_KINDS.reduce((n, k) => n + runTotal(cur.runs[k.key]), 0))}
              detail={RUN_KINDS.map((k) => `${runTotal(cur.runs[k.key])} ${k.label.toLowerCase()}`).join(" · ")}
            />
            <Kpi label="Last sample" value={`${age(s.now - cur.at)} ago`} detail={`every ${s.sample_seconds} s`} />
          </section>
          <div className={styles.charts}>
            <Panel>
              <TimeChart
                title="CPU"
                subtitle={source(s)}
                points={s.points}
                step={s.step_seconds}
                from={s.from}
                to={s.to}
                {...cpuChart(s, cpuCap)}
              />
            </Panel>
            <Panel>
              <TimeChart
                title="Memory used"
                subtitle={source(s)}
                points={s.points}
                step={s.step_seconds}
                from={s.from}
                to={s.to}
                reference={memTotal ? { value: memTotal, label: `total ${gib(memTotal)}` } : undefined}
                // Whole GiB ticks: the axis is sized in GiB, not bytes.
                yMax={memTotal ? niceMax((memTotal * 1.05) / GIB) * GIB : undefined}
                series={[
                  {
                    label: "Memory used",
                    slot: 0,
                    values: s.points.map((p) => p.mem_used_avg),
                    peaks: s.source === "raw" && s.step_seconds <= s.sample_seconds ? undefined : s.points.map((p) => p.mem_used_max),
                  },
                ]}
                format={gib}
                tick={(n) => `${Math.round(n / GIB)}`}
                yLabel="GiB"
              />
            </Panel>
            {diskTotal ? (
              <Panel>
                <TimeChart
                  title="Disk used"
                  subtitle={diskSource(s, diskTotal)}
                  points={s.points}
                  step={s.step_seconds}
                  from={s.from}
                  to={s.to}
                  reference={{ value: diskTotal, label: `total ${gib(diskTotal)}` }}
                  // Whole GiB ticks, like memory; percent stays in the readout.
                  yMax={diskTopGib(diskTotal) * GIB}
                  series={[
                    {
                      label: "Disk used",
                      slot: 1,
                      values: s.points.map((p) => diskUsedBytes(p.disk_free_min, diskTotal)),
                    },
                  ]}
                  format={(n) => `${gib(n)} (${pct((100 * n) / diskTotal)})`}
                  tick={(n) => `${Math.round(n / GIB)}`}
                  yLabel="GiB"
                />
              </Panel>
            ) : null}
            <Panel className={styles.wide}>
              <TimeChart
                title="Running runs by kind"
                subtitle={`${source(s).replace(/; band to the peak$/, "")}; stacked averages`}
                points={s.points}
                step={s.step_seconds}
                from={s.from}
                to={s.to}
                stacked
                series={RUN_KINDS.map((k) => ({
                  label: k.label,
                  slot: k.slot,
                  values: s.points.map((p) => p[`${k.key}_avg`]),
                }))}
                format={count}
                tick={(n) => String(Math.round(n * 10) / 10)}
                yLabel="Runs"
              />
            </Panel>
          </div>
          <Panel aria-label="Running now">
            <PanelHead label="Running now" meta={`sampled ${age(s.now - cur.at)} ago`} />
            <Table>
              <thead>
                <tr>
                  <Th>Kind</Th>
                  <Th numeric>Running</Th>
                  <Th>By name</Th>
                </tr>
              </thead>
              <tbody>
                {RUN_KINDS.map((k) => (
                  <tr key={k.key}>
                    <Td primary>{k.label}</Td>
                    <Td numeric>{runTotal(cur.runs[k.key])}</Td>
                    <Td>
                      {runNames(cur.runs[k.key])
                        .map(([name, n]) => (n > 1 ? `${name} ${n}` : name))
                        .join(", ") || "–"}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Panel>
        </div>
      )}
      <Tunnels base={base} range={range} />
      <Runtimes base={base} />
    </div>
  );
}
