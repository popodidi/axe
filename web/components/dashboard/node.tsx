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
  netSeries,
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
  openAverage,
  partialNote,
  stackMax,
  stepText,
  trafficSeries,
  type TunnelStats,
} from "../../lib/node-tunnels";
import { label as tunnelLabel, openTunnels } from "../../lib/tunnels";
import { useTunnels, useTunnelStats } from "./tunnels";
import { onNode, runtimeRows, type NodeRow, type RuntimesView } from "../../lib/runtimes";
import { byOwnFirst, nodeStatus, nodeTitle, type NodeView } from "../../lib/nodes";
import { QuotaCell, useNodes, useOwnNode } from "./runtimes";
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

function useNodeSeries(base: string, range: NodeRange, node: string | null) {
  const [state, setState] = useState<{ range: NodeRange; node: string | null; data?: NodeSeries; error?: string } | null>(
    null,
  );
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<NodeSeries>(base + nodePath(range, node), { signal: c.signal })
        .then((data) => setState({ range, node, data }))
        .catch((e) => {
          if (!c.signal.aborted) setState((s) => ({ range, node, data: s?.data, error: String(e) }));
        });
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, range, node]);
  return state;
}

function useRuntimes(base: string, node: string | null) {
  const [state, setState] = useState<{ data?: RuntimesView; error?: string } | null>(null);
  useEffect(() => {
    const c = new AbortController();
    const load = () =>
      getJson<RuntimesView>(`${base}${onNode("/api/runtimes", node)}`, { signal: c.signal })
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
  }, [base, node]);
  return state;
}

/**
 * The node's runtimes, read only: state and the one meter each line shows
 * (share of the week, or the week's spend for a runtime billed per use).
 * Runtimes are set up and changed in the Runtimes view (or Telegram /runtimes).
 */
function Runtimes({ base, node }: { base: string; node: string | null }) {
  const state = useRuntimes(base, node);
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
              <Th>Quota</Th>
              <Th numeric>Running</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.name}>
                <Td primary>{r.name}</Td>
                <Td>{r.tool}</Td>
                <Td>{r.attention ? <strong>{r.state}</strong> : r.state}</Td>
                <Td className={styles.quota}>
                  <QuotaCell bar={r.bar} name={r.name} />
                </Td>
                <Td numeric>{r.running}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}

/**
 * The node picker's options (task 3724): every enrolled node by its title
 * and state, the server's own node first; a node the URL names that is not
 * enrolled stays listed so the choice still reads.
 */
function pickerOptions(nodes: NodeRow[], own: string | null, shown: string | null) {
  const list = byOwnFirst(nodes, own).map((n) => ({ value: n.name, label: `${nodeTitle(n)} · ${nodeStatus(n as NodeView).word}` }));
  return shown && !nodes.some((n) => n.name === shown) ? [{ value: shown, label: shown }, ...list] : list;
}

/** Open tunnels in the running chart and table: after the run kinds, in slot 4. */
const TUNNELS = { label: "Tunnels", slot: 4 };

/**
 * The running chart's series: each run kind's average, then open tunnels'
 * average (`openAverage`, matched by step time) when the server has tunnels
 * on. Kinds never overlap: a tunnel is a connection, counted apart from the
 * service or run that opened it, so the stack is a partition.
 */
function runningSeries(s: NodeSeries, ts: TunnelStats | undefined) {
  const series: { label: string; slot: number; values: (number | null)[] }[] = RUN_KINDS.map((k) => ({
    label: k.label,
    slot: k.slot,
    values: s.points.map((p) => p[`${k.key}_avg`]),
  }));
  if (ts) {
    const open = openAverage(ts);
    series.push({ ...TUNNELS, values: s.points.map((p) => open.get(p.t) ?? null) });
  }
  return series;
}

/** The largest value or peak of unstacked series, for the axis. */
const seriesMax = (series: { values: (number | null)[]; peaks?: (number | null)[] }[]): number =>
  Math.max(0, ...series.flatMap((x) => [...x.values, ...(x.peaks ?? [])]).filter((v): v is number => v !== null));

/** The server, the node binary and the CLI on the node host (`node_metrics.rs`). */
function versions(s: NodeSeries): [string, string | null][] {
  return [
    ["Axe Core server", s.server_version],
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
  // The picked node (`?node=`, task 3724; the Nodes view's Metrics tab
  // links here), else the server's own node, the one the metrics API
  // answers for without one (its answer's `node`).
  const nodes = useNodes(base);
  const own = useOwnNode(base);
  const node = params.get("node") || null;
  const state = useNodeSeries(base, range, node);
  // While a new range or node loads, the previous charts stay at reduced opacity.
  const s = state?.data;
  const loading = state?.range !== range || state?.node !== node;
  const shown = node ?? s?.node ?? own;
  const several = nodes.length > 1;
  const cur = s?.current ?? null;
  const memTotal = cur?.mem_total_bytes ?? null;
  // Null from a node older than cores: the CPU tile and chart fall back to percent.
  const cpuCap = cur?.cpu_cores ?? null;
  const diskTotal = cur?.disk_total_bytes ?? null;
  const diskFree = cur?.disk_free_bytes ?? null;
  // Tunnels: open ones join the running chart and table, their bytes sit by
  // the network chart; all left out when the server has tunnels off.
  const tunnelStats = useTunnelStats(base, range);
  const tunnelList = useTunnels(base);
  const tunnelsOn = !tunnelStats?.off && !tunnelList.off;
  const ts = tunnelsOn && tunnelStats?.range === range ? tunnelStats.data : undefined;
  const openNow = tunnelsOn && tunnelList.rows ? openTunnels(tunnelList.rows) : null;
  const running = s
    ? runningSeries(s, ts)
    : [];
  const banded = !!s && !(s.source === "raw" && s.step_seconds <= s.sample_seconds);
  const net = s ? netSeries(s, banded) : null;
  const netAxis = net ? byteAxis(seriesMax(net)) : null;
  const traffic = ts ? trafficSeries(ts) : null;
  const trafficAxis = traffic ? byteAxis(stackMax(traffic)) : null;
  const trafficNote = ts ? partialNote(ts) : null;
  const rx = cur?.net_rx_bytes_per_second ?? null;
  const tx = cur?.net_tx_bytes_per_second ?? null;
  return (
    <div className={stats.desk}>
      <Panel aria-label="Node scope" className={stats.header}>
        <div className={stats.titleRow}>
          <div>
            <h1 id="list-heading" tabIndex={-1} className={stats.title}>
              Node
            </h1>
            <p className={stats.lede}>
              Host load and what runs on {several ? "the picked node" : "the axe node"}. Times are local ({timeZone()}).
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
          {nodes.length > 0 && (
            <Select
              label="Node"
              ariaLabel="Node"
              value={shown ?? ""}
              onChange={(v) => onRange({ node: v })}
              options={pickerOptions(nodes, own, shown)}
            />
          )}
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
            {rx !== null || tx !== null ? (
              <Kpi
                label="Network"
                value={`${bytesPerSecond(rx ?? 0)} in`}
                detail={`${bytesPerSecond(tx ?? 0)} out · default route`}
              />
            ) : null}
            <Kpi
              label="Running now"
              value={String(
                RUN_KINDS.reduce((n, k) => n + runTotal(cur.runs[k.key]), 0) + (openNow?.length ?? 0),
              )}
              detail={[
                ...RUN_KINDS.map((k) => `${runTotal(cur.runs[k.key])} ${k.label.toLowerCase()}`),
                ...(openNow ? [`${openNow.length} ${TUNNELS.label.toLowerCase()}`] : []),
              ].join(" · ")}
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
            {net && netAxis ? (
              <Panel>
                <TimeChart
                  title="Network"
                  subtitle={`${source(s)}; whole host, default route`}
                  points={s.points}
                  step={s.step_seconds}
                  from={s.from}
                  to={s.to}
                  series={net}
                  yMax={netAxis.top}
                  format={netAxis.format}
                  tick={netAxis.tick}
                  yLabel={netAxis.label}
                />
              </Panel>
            ) : null}
            {ts && traffic && trafficAxis ? (
              <Panel>
                <TimeChart
                  title="Tunnel traffic"
                  subtitle={`Bytes through tunnels${several ? " on every node" : ""}, averaged per ${stepText(ts.step_seconds)}; ingress and egress stacked${trafficNote ? `. ${trafficNote}` : ""}`}
                  points={ts.points}
                  step={ts.step_seconds}
                  from={ts.from}
                  to={ts.to}
                  bars
                  series={traffic}
                  yMax={trafficAxis.top}
                  format={trafficAxis.format}
                  tick={trafficAxis.tick}
                  yLabel={trafficAxis.label}
                />
              </Panel>
            ) : null}
            <Panel className={styles.wide}>
              <TimeChart
                title="Running by kind"
                subtitle={`${source(s).replace(/; band to the peak$/, "")}; stacked averages`}
                points={s.points}
                step={s.step_seconds}
                from={s.from}
                to={s.to}
                stacked
                series={running}
                format={count}
                tick={(n) => String(Math.round(n * 10) / 10)}
                yLabel="Running"
              />
            </Panel>
          </div>
          <Panel aria-label="Running now by kind">
            <PanelHead label="Running now by kind" meta={`sampled ${age(s.now - cur.at)} ago`} />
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
                {openNow && (
                  <tr>
                    <Td primary>{TUNNELS.label}</Td>
                    <Td numeric>{openNow.length}</Td>
                    <Td>{openNow.map(tunnelLabel).join(", ") || "–"}</Td>
                  </tr>
                )}
              </tbody>
            </Table>
          </Panel>
        </div>
      )}
      <Runtimes base={base} node={node} />
    </div>
  );
}
