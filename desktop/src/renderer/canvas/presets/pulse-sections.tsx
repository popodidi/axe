/** The `axe.pulse` overview's sections under the live graph: nodes and runtimes, stats, tasks, services and routines. */
import {
  age,
  cronWords,
  type Finished,
  GROUP_NOTE,
  type LinkModifiers,
  nodeLoad,
  nodeName,
  type NodeRuntimes,
  nodeTitle,
  openDeps,
  ownerKey,
  placeOf,
  plural,
  runtimeStatus,
  serviceNode,
  serviceOwner,
  since,
  type TaskGroups,
} from "@axe-os/client-core";
import { withoutHints } from "@axe-os/client-core/node-manage";
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import type { NodeSeries, NodeSummary, RoutineSummary, RuntimeReport, ServiceSummary, TaskSummary } from "@axe-os/api-types";
import { serviceFailing, serviceState, type NodeMetricsSnapshot, type RoutinesListSnapshot, type ServicesListSnapshot } from "@axe-os/data-hub";
import { TaskDot } from "@axe-os/ui";
import { useFindFold } from "../../find/folds";
import { loadOf, type PulseData } from "./pulse-data";
import { count, Empty, Heatmap, hourLabel, hourTotals, Meter, MoreList, shortDay, StackedDays, usd } from "./pulse-parts";
import { DAYS, doneByDay, heatOf, spendByDay, stackDays, sum, type Lens } from "@axe-os/client-core/pulse-stats";
import { requestRuntimes } from "../../settings-request";
import styles from "./pulse-preset.module.css";

type OpenTask = (taskId: number, e: LinkModifiers) => void;

type NodePoint = NodeSeries["points"][number];

const joined = (parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" · ");

/** `0.5.4 (5437bf3602b8)` as its version and a short commit. */
function build(v: string | null | undefined): { version: string; sha: string } {
  const m = /^(\S+)\s*\(([0-9a-f]+)\)/.exec(v ?? "");
  return m ? { version: m[1]!, sha: m[2]!.slice(0, 7) } : { version: v ?? "", sha: "" };
}

// ---- Nodes and runtimes ----------------------------------------------------

const rate = (b: number | null) => (b === null ? "–" : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB/s` : `${Math.round(b / 1024)} KB/s`);
/** `3d 4h`, `2h 5m`, `12m`. */
function span(seconds: number): string {
  if (!(seconds > 0)) return "now";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
}

/** The server's build and whether every node runs it. */
export function ServerLine({ data }: { data: PulseData }) {
  const series = data.nodeList.flatMap((n) => data.metrics[n.name]?.series ?? []);
  const server = series.find((s) => s.server_version)?.server_version;
  if (!server) return null;
  const b = build(server);
  const same = series.filter((s) => s.current?.node_version === server).length;
  const oldest = Math.max(0, ...series.flatMap((s) => (s.current ? [s.now - s.current.at] : [])));
  const views = [data.active, data.costSnap, data.nodes, data.bots, data.services, data.routines, ...data.nodeList.map((n) => data.metrics[n.name])];
  const failing = views.filter((s) => s?.status === "error").length + [data.history, data.attention].filter((r) => r.failed).length + data.runtimes.filter((g) => g.state === "failed").length;
  return (
    <span className={styles.server}>
      <span>
        <span className={styles.dot} data-tone={failing ? "warn" : "ok"} />
        axe-server <b>{b.version}</b>
        {b.sha && <code> {b.sha}</code>}
      </span>
      <span>{same === series.length ? "all nodes on this build" : `${same} of ${plural(series.length, "node")} on this build`}</span>
      {oldest >= 60 && <span>oldest node sample {age(oldest)} ago</span>}
      {failing > 0 && <span>{plural(failing, "view")} failing</span>}
    </span>
  );
}

export const NodeCard = memo(function NodeCard({ node, snap, server }: { node: NodeSummary; snap: NodeMetricsSnapshot | undefined; server: string | undefined }) {
  const s = snap?.series?.current ?? null;
  const b = build(s?.node_version);
  const differs = !!server && !!s?.node_version && s.node_version !== server;
  const title = s?.node_version ? `${s.node_version}${differs ? `, server runs ${server}` : server ? ", same build as the server" : ""}` : undefined;
  return (
    <article className={styles.card} aria-label={nodeTitle(node)} data-testid={`pulse-node-${node.name}`}>
      <header className={styles.cardHead}>
        <span className={styles.dot} data-tone={node.connected ? "ok" : "failed"} aria-hidden="true" />
        <span className={styles.nodeTitle}>{nodeTitle(node)}</span>
        <span className={styles.version} data-differs={differs || undefined} title={title}>
          {b.version}
          {b.sha && <code>{b.sha}</code>}
        </span>
      </header>
      {!s ? (
        <Empty>
          {!node.connected ? "Offline, no recent sample" : snap?.status === "error" ? "Metrics unavailable" : snap?.status === "ready" ? "No sample yet" : "Loading…"}
        </Empty>
      ) : (
        <>
          {nodeLoad(s).map((m) => (
            <Meter
              key={m.label}
              label={m.label}
              name={`${m.label} in use`}
              pct={m.pct}
              detail={m.label === "CPU" ? joined([m.detail || (s.cpu_cores ? `${Math.round(s.cpu_cores * 10) / 10} cores` : "No reading"), m.detail && s.load1 !== null && `load ${s.load1.toFixed(2)}`]) : m.detail}
            />
          ))}
          <LastHour points={snap?.series?.points ?? []} />
          <div className={styles.network}>
            <span>Network</span>
            <span>
              {s.net_rx_bytes_per_second != null ? (
                <>
                  <b>↓ {rate(s.net_rx_bytes_per_second)}</b>
                  <b>↑ {rate(s.net_tx_bytes_per_second)}</b>
                </>
              ) : (
                "Not reported"
              )}
            </span>
          </div>
        </>
      )}
    </article>
  );
});

/** CPU and memory over the last hour, as percents. */
function LastHour({ points }: { points: readonly NodePoint[] }) {
  const seen = points.filter((p) => p.n > 0);
  if (seen.length < 2) return <div className={styles.spark} />;
  const from = seen[0]!.t;
  const width = Math.max(1, seen[seen.length - 1]!.t - from);
  const path = (of: (p: NodePoint) => number | null) =>
    seen
      .flatMap((p) => {
        const v = of(p);
        return v === null ? [] : [`${(((p.t - from) / width) * 100).toFixed(2)} ${(100 - Math.min(100, v)).toFixed(2)}`];
      })
      .map((xy, i) => (i ? "L" : "M") + xy)
      .join(" ");
  const cpu = path((p) => p.cpu_avg);
  const mem = path((p) => (p.mem_used_avg !== null && p.mem_total ? (100 * p.mem_used_avg) / p.mem_total : null));
  return (
    <>
      <div className={styles.spark}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {cpu && <path className={styles.sparkArea} d={`${cpu} L100 100 L0 100 Z`} />}
          {cpu && <path className={styles.sparkCpu} d={cpu} />}
          {mem && <path className={styles.sparkMem} d={mem} />}
        </svg>
      </div>
      <div className={styles.sparkKeys}>
        <span>
          <b />
          CPU
        </span>
        <span>
          <b data-memory="" />
          Memory
        </span>
        <span>last hour</span>
      </div>
    </>
  );
}

const windowName = (w: string | null) => (w === "seven_day" ? "Weekly" : w === "five_hour" ? "5-hour" : w ? w.replace(/_/g, " ") : "Quota");
const RT_RANK = { failed: 0, warn: 1, ok: 2, idle: 3 };

export function RuntimesCard({ groups, now }: { groups: readonly NodeRuntimes[]; now: number }) {
  const rows = groups.map((g) => ({
    ...g,
    list: g.runtimes.map((r) => ({ r, status: runtimeStatus(r) })).sort((a, b) => RT_RANK[a.status.tone] - RT_RANK[b.status.tone] || a.r.name.localeCompare(b.r.name)),
  }));
  const all = rows.flatMap((g) => g.list);
  const grouped = groups.length > 1;
  const running = grouped ? sum(all.map((x) => x.r.in_use)) : 0;
  // One line for the card while no node has anything to tell apart.
  const every = (state: NodeRuntimes["state"]) => groups.every((g) => g.state === state);
  const note = every("loading") ? "Loading…" : every("failed") ? "Runtimes unavailable" : every("ready") && all.length === 0 ? "No runtimes yet" : "";
  return (
    <section className={styles.card} aria-label="Runtimes" data-testid="pulse-runtimes">
      <h3 className={styles.cardHead}>
        Runtimes
        {all.length > 0 && <span>{joined([`${all.filter((x) => x.status.tone === "ok").length} of ${all.length} ready`, running > 0 && `${running} running`])}</span>}
      </h3>
      {note ? (
        <Empty>{note}</Empty>
      ) : grouped ? (
        <div className={styles.runtimeGroups}>
          {rows.map((g) => {
            const title = g.node ? nodeTitle(g.node) : g.key;
            return (
              <section key={g.key} className={styles.runtimeGroup} aria-label={`Runtimes on ${title}`} data-testid={`pulse-runtimes-${g.key}`}>
                <h4 className={styles.runtimeNode}>
                  <span>{title}</span>
                  {g.list.length === 0 && <span>{GROUP_NOTE[g.state]}</span>}
                </h4>
                {g.list.length > 0 && <RuntimeRows group={g} list={g.list} on={title} now={now} />}
              </section>
            );
          })}
        </div>
      ) : (
        <RuntimeRows group={rows[0]!} list={rows[0]!.list} on="" now={now} />
      )}
    </section>
  );
}

/** One node's runtimes; `on` names the node where several are shown. */
function RuntimeRows({ group, list, on, now }: { group: NodeRuntimes; list: readonly { r: RuntimeReport; status: ReturnType<typeof runtimeStatus> }[]; on: string; now: number }) {
  return (
    <div className={styles.runtimes}>
      {list.map(({ r, status }) => {
        const failure = r.last_failure?.message;
        return (
          <div key={r.name} className={styles.runtime} title={failure ? (on ? `${r.display_name ?? r.name} on ${on}: ${failure}` : failure) : undefined}>
            <div className={styles.runtimeHead}>
              <span className={styles.dot} data-tone={status.tone} aria-hidden="true" />
              <button type="button" data-command="runtime.view" data-control="pulse-runtime" className={styles.runtimeName} onClick={() => requestRuntimes({ k: "detail", name: r.name, node: group.key })}>
                {r.display_name ?? r.name}
              </button>
              <span className={styles.runtimeHarness}>{group.harnesses[r.harness] || r.harness}</span>
              <span className={styles.runtimeState} data-tone={status.tone}>
                {status.word}
              </span>
            </div>
            <RuntimeUse r={r} name={on ? `${r.display_name ?? r.name} on ${on}` : r.display_name ?? r.name} now={now / 1000} />
          </div>
        );
      })}
    </div>
  );
}

/** A runtime's quota window, else its last failure or live runs. */
function RuntimeUse({ r, name, now }: { r: RuntimeReport; name: string; now: number }) {
  return (
    <>
      <AccountUse r={r} name={name} now={now} />
      {r.model_limits?.map((l) => {
        const reset = l.resets_at;
        const when = reset && l.held && reset > now
          ? `out until ${clock(reset * 1000)}`
          : reset ? `resets in ${span(reset - now)}` : "";
        const detail = joined([l.model, when]);
        return l.utilization == null
          ? <div key={l.model} className={styles.runtimeNote}>{detail}</div>
          : <Meter key={l.model} name={`${name} ${l.model} quota used`} pct={l.utilization * 100} detail={detail} />;
      })}
    </>
  );
}

function AccountUse({ r, name, now }: { r: RuntimeReport; name: string; now: number }) {
  const q = r.quota?.utilization != null ? r.quota : null;
  const reset = q?.resets_at ?? r.until;
  const resets = reset ? `resets in ${span(reset - now)}` : "";
  const running = r.in_use > 0 && `${r.in_use} running`;
  if (q) {
    const used = q.status === "rejected" ? 100 : Math.min(100, q.utilization! * 100);
    return <Meter name={`${name} quota used`} pct={used} detail={joined([windowName(q.window), q.group, resets, running])} />;
  }
  const failure = r.state !== "ok" && r.last_failure ? `${r.last_failure.message || r.last_failure.class} · ${age(now - r.last_failure.at)} ago` : "";
  const text = failure || joined([resets, running]);
  return text ? <div className={styles.runtimeNote}>{text}</div> : null;
}

// ---- Stats -----------------------------------------------------------------

function Kpi({ label, value, detail }: { label: string; value: string | null; detail: string }) {
  return (
    <div className={styles.card}>
      <dt className={styles.kpiLabel}>{label}</dt>
      <dd className={styles.kpiValue}>{value ?? "–"}</dd>
      <dd className={styles.kpiDetail}>{detail}</dd>
    </div>
  );
}

export function StatsSection({ data, bot, lens, onLens, queue }: { data: PulseData; bot: string; lens: Lens; onLens: (l: Lens) => void; queue: { queued: number; blocked: number; escalated: number } }) {
  const { cost: costRead, history: historyRead, attention: attentionRead, owners, named } = data;
  const cost = costRead.value;
  const history = historyRead.value;
  const attention = attentionRead.value;
  const spend = useMemo(() => cost && stackDays(spendByDay(cost, bot), !!bot), [cost, bot]);
  const done = useMemo(() => history && stackDays(doneByDay(history, named ? owners : null, bot), !!bot || !named), [history, named, owners, bot]);
  const today = <T,>(l: readonly T[] | null | undefined) => (l && l.length > 0 ? l[l.length - 1]! : null);

  const spent = spend ? sum(spend.totals) : 0;
  const botRuns = attention?.runs?.map(sum) ?? null;
  const runsToday = bot ? today(botRuns) : cost ? (today(cost.days)?.runs ?? 0) : null;
  const asks = today(attention?.asks);
  const failed = (r: { failed: boolean }) => (r.failed ? "unavailable" : "");
  return (
    <>
      <dl className={styles.kpis} data-testid="pulse-kpis">
        <Kpi
          label="Spend today"
          value={cost && usd(today(spend?.totals) ?? 0)}
          detail={cost ? joined([`${usd(spent)} in 14 days`, bot && `${cost.total ? Math.round((100 * spent) / cost.total) : 0}% of all`]) : failed(costRead)}
        />
        <Kpi
          label="Runs today"
          value={runsToday === null ? null : count(runsToday)}
          detail={bot ? (botRuns ? `${count(sum(botRuns))} in 14 days` : attention ? "not split by bot" : failed(attentionRead)) : cost ? `${count(cost.runs)} in 14 days` : failed(costRead)}
        />
        <Kpi label="Completed today" value={done && count(today(done.totals) ?? 0)} detail={done ? `${count(done.total)} in 14 days` : failed(historyRead)} />
        <Kpi
          label="Your attention today"
          value={attention?.perDay ? count(today(attention.perDay) ?? 0) : null}
          detail={attention?.perDay ? joined(["interactions", asks !== null && plural(asks, "ask")]) : failed(attentionRead)}
        />
        <Kpi label="Queue" value={data.active ? count(queue.queued) : null} detail={data.active ? `${queue.blocked} blocked · ${queue.escalated} escalated` : ""} />
      </dl>
      <HeatCard data={data} bot={bot} lens={lens} onLens={onLens} />
      <div className={styles.pair}>
        <DaysCard
          title="Spend per day"
          total={cost ? `${usd(spent)} · 14 days` : ""}
          empty={!cost ? (costRead.failed ? "Spend unavailable" : "Loading…") : cost.days.length === 0 ? "No spend yet" : ""}
        >
          {cost && spend && <StackedDays label="Spend" days={cost.days.map((d) => d.day)} stack={spend} format={usd} shares={!bot} />}
        </DaysCard>
        <DaysCard
          title="Completed per day"
          total={done ? `${count(done.total)} · ${(done.total / DAYS).toFixed(0)} a day` : ""}
          empty={done ? "" : historyRead.failed ? "History unavailable" : "Loading…"}
        >
          {history && done && <StackedDays label="Completed" days={history.days} stack={done} format={count} shares={!bot && named} />}
        </DaysCard>
      </div>
    </>
  );
}

function DaysCard({ title, total, empty, children }: { title: string; total: string; empty: string; children: ReactNode }) {
  return (
    <section className={styles.card} aria-label={title}>
      <h3>
        {title} <span>{total}</span>
      </h3>
      {empty ? <Empty>{empty}</Empty> : children}
    </section>
  );
}

const LENSES: { id: Lens; label: string }[] = [
  { id: "you", label: "You" },
  { id: "runs", label: "Runs" },
];

function HeatCard({ data, bot, lens, onLens }: { data: PulseData; bot: string; lens: Lens; onLens: (l: Lens) => void }) {
  const { attention, history, owners } = data;
  const day = new Date(data.now).toDateString();
  const heat = useMemo(() => heatOf(lens, attention.value, history.value, owners, bot, Date.parse(day)), [lens, attention.value, history.value, owners, bot, day]);
  const { grid, perDay, days, unit } = heat;
  const total = perDay ? sum(perDay) : 0;
  const top = (l: readonly number[]) => l.indexOf(Math.max(...l));
  const settled = lens === "you" ? attention.value !== null : grid !== null;
  const failed = lens === "you" ? attention.failed : attention.failed && history.failed;
  const summary = settled
    ? joined([
        ` ${unit}s in 14 days`,
        `${count(Math.round(total / DAYS))} a day`,
        grid && total > 0 && `busiest hour ${hourLabel(top(hourTotals(grid)))}`,
        perDay && total > 0 && days[top(perDay)] && `busiest day ${shortDay(days[top(perDay)]!)}`,
        unit === "task run" && "task runs",
      ])
    : failed
      ? lens === "you"
        ? "Attention unavailable"
        : "Runs unavailable"
      : "Loading…";
  return (
    <section className={styles.card} aria-label={lens === "you" ? "Your attention by hour" : "Runs started by hour"} data-testid="pulse-heat">
      <div className={styles.heatHead}>
        <h3>{lens === "you" ? "Your attention by hour" : "Runs started by hour"}</h3>
        <div className={styles.lens} role="radiogroup" aria-label="Show">
          {LENSES.map((l) => (
            <button data-command="pane.settings" key={l.id} type="button" role="radio" aria-checked={lens === l.id} onClick={() => onLens(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
      </div>
      <div className={styles.heatSummary}>
        {settled && <b>{count(total)}</b>}
        {summary}
      </div>
      <Heatmap
        heat={heat}
        color={lens === "you" ? "var(--chart-fill)" : "var(--series-1)"}
        note={lens === "you" && attention.value && !grid ? "This server does not report attention by hour" : ""}
      />
    </section>
  );
}

// ---- Tasks -----------------------------------------------------------------

export function TasksCard({ groups, done, now, shown, onOpen }: { groups: TaskGroups; done: readonly Finished[]; now: number; shown: number | null; onOpen: OpenTask }) {
  const waiting = useMemo(
    () => [...groups.blocked].sort((a, b) => Number(!openDeps(a.deps?.blocked_by).length) - Number(!openDeps(b.deps?.blocked_by).length)),
    [groups.blocked],
  );
  const sections: { label: string; cap: number; rows: { task: TaskSummary; at: string | number }[] }[] = [
    { label: "In progress", cap: 8, rows: groups.running.map((task) => ({ task, at: task.updated_at })) },
    { label: "Queued", cap: 6, rows: groups.queued.map((task) => ({ task, at: task.updated_at })) },
    { label: "Blocked", cap: 6, rows: waiting.map((task) => ({ task, at: task.updated_at })) },
    { label: "Escalated", cap: 3, rows: groups.escalated.map((task) => ({ task, at: task.updated_at })) },
    { label: "Done in the last 3 hours", cap: 6, rows: done.map((d) => ({ task: d.task, at: d.at })) },
  ];
  const shownSections = sections.filter((s) => s.rows.length > 0);
  if (shownSections.length === 0) return <Empty>No active tasks</Empty>;
  return shownSections.map((s) => (
    <section key={s.label} className={styles.group} aria-label={s.label}>
      <h4 className={styles.groupHead}>
        {s.label}
        <span>{s.rows.length}</span>
      </h4>
      <MoreList items={s.rows} cap={s.cap} words={({ task }) => task.title}>
        {({ task, at }) => <TaskRow key={task.id} task={task} age={since(at, now)} shown={shown === task.id} onOpen={onOpen} />}
      </MoreList>
    </section>
  ));
}

const TaskRow = memo(function TaskRow({ task, age: when, shown, onOpen }: { task: TaskSummary; age: string; shown: boolean; onOpen: OpenTask }) {
  const waitsOn = openDeps(task.deps?.blocked_by);
  const deps = waitsOn.length > 0 ? waitsOn : openDeps(task.deps?.blocks);
  const [first, ...rest] = deps;
  const tip = (d: (typeof deps)[number]) => `#${d.id} ${d.title} (${String(d.status || d.state).replace(/_/g, " ")})`;
  const waits = task.state === "pending" && task.status === "blocked";
  return (
    <div className={styles.row} data-selected={shown || undefined}>
      <TaskDot state={task.state} className={waits ? styles.waitDot : styles.taskDot} />
      <span className={styles.id}>#{task.id}</span>
      <button data-command="link.open" type="button" className={styles.rowOpen} data-link={`task:${task.id}`} title={task.title} aria-current={shown ? "true" : undefined} onClick={(e) => onOpen(task.id, e)}>
        {task.title}
      </button>
      {first && (
        <span className={styles.deps}>
          <span>{waitsOn.length > 0 ? "Waits on" : "Unblocks"}</span>
          <button data-command="link.open" type="button" data-link={`task:${first.id}`} title={tip(first)} onClick={(e) => onOpen(first.id, e)}>
            #{first.id}
          </button>
          {rest.length > 0 && <span title={rest.map(tip).join("\n")}>+{rest.length}</span>}
        </span>
      )}
      <span className={styles.who}>{ownerKey(task.owner)}</span>
      <span className={styles.age}>{when}</span>
    </div>
  );
});

// ---- Services and routines -------------------------------------------------

type AutoRow = {
  key: string;
  name: string;
  owner: string;
  tone: "ok" | "failed" | "idle" | "off";
  every: string;
  last: string;
  /** Null: the row has one time only. */
  next: string | null;
  details: [string, ReactNode][];
};

const until = (at: number, now: number) => {
  const s = (at - now) / 1000;
  return !(at > 0) ? "" : s <= 0 ? "due now" : s < 60 ? "in <1m" : `in ${age(s)}`;
};
const clock = (at: number) => (at > 0 ? new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
const time = (iso: string | undefined) => Date.parse(iso ?? "");

function serviceRow(s: ServiceSummary, nodes: readonly NodeSummary[], nodesReady: boolean, now: number): AutoRow & { rank: number } {
  const { status } = s;
  const cron = s.kind === "cron";
  const state = serviceState(s);
  const running = state === "running";
  const failing = s.enabled && !running && serviceFailing(s);
  const off = !s.enabled || state === "stopped";
  const ended = since(status.finished_at, now);
  const last = off
    ? "off"
    : state === "crash-looping"
      ? "crash loop"
      : running
        ? cron
          ? "running now"
          : `up ${since(status.started_at, now)}`
        : cron && ended
          ? `${failing ? "failed" : "ran"} ${ended}${ended === "now" ? "" : " ago"}`
          : state;
  const next = time(status.next_run_at || status.next_start_at);
  const node = serviceNode(s);
  return {
    key: s.name,
    name: s.name,
    owner: serviceOwner(s),
    tone: off ? "off" : failing ? "failed" : running ? "ok" : "idle",
    rank: failing ? 0 : running ? 1 : off ? 3 : 2,
    every: cron ? cronWords(s.schedule ?? "") : "always on",
    last,
    next: off || (running && !cron) ? "" : until(next, now),
    details: [
      ["Schedule", s.schedule],
      ["Node", node && nodeName(nodes, placeOf(nodes, nodesReady, node) ?? node)],
      ["State", state],
      ["Waits", s.waiting && withoutHints(s.waiting)],
      ["Started", clock(time(status.started_at))],
      ["Finished", clock(time(status.finished_at))],
      ["Last exit", status.last_exit],
      ["Next run", off ? "" : clock(next)],
      ["Restarts", status.restarts > 0 && String(status.restarts)],
      ["Error", status.error],
    ],
  };
}

export function ServicesCard({ snap, bot, nodes, nodesReady, now }: { snap: ServicesListSnapshot | null; bot: string; nodes: readonly NodeSummary[]; nodesReady: boolean; now: number }) {
  const rows = (snap?.services ?? [])
    .filter((s) => !bot || serviceOwner(s) === bot)
    .map((s) => serviceRow(s, nodes, nodesReady, now))
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  const of = (tone: AutoRow["tone"]) => rows.filter((r) => r.tone === tone).length;
  return (
    <AutoCard
      title="Services"
      load={loadOf(snap, rows.length > 0)}
      summary={joined([bot, `${of("ok")} running`, `${rows.length - of("off")} on`, of("failed") > 0 && `${of("failed")} failing`])}
      rows={rows}
      cap={10}
    />
  );
}

function routineRow(r: RoutineSummary, now: number, onOpen: OpenTask): AutoRow & { at: number } {
  const next = r.next_at * 1000;
  return {
    key: String(r.id),
    name: r.name,
    owner: ownerKey(r.owner),
    tone: r.enabled ? "ok" : "off",
    at: next || Infinity,
    every: cronWords(r.cron),
    last: r.enabled ? until(next, now) : "paused",
    next: null,
    details: [
      ["Creates task", r.title],
      ["Schedule", `${r.cron} ${r.timezone}`],
      ["Next run", r.enabled && clock(next)],
      [
        "Last task",
        r.latest_task ? (
          <button data-command="link.open" type="button" data-link={`task:${r.latest_task}`} onClick={(e) => onOpen(r.latest_task!, e)}>
            #{r.latest_task}
          </button>
        ) : (
          "none yet"
        ),
      ],
      ["Model", joined([r.agent, r.model])],
      ["Repos", (r.repos ?? []).join(", ")],
    ],
  };
}

export function RoutinesCard({ snap, bot, now, onOpen }: { snap: RoutinesListSnapshot | null; bot: string; now: number; onOpen: OpenTask }) {
  const rows = (snap?.routines ?? [])
    .filter((r) => !r.archived && (!bot || ownerKey(r.owner) === bot))
    .map((r) => routineRow(r, now, onOpen))
    .sort((a, b) => Number(a.tone === "off") - Number(b.tone === "off") || a.at - b.at || a.name.localeCompare(b.name));
  const paused = rows.filter((r) => r.tone === "off").length;
  return (
    <AutoCard
      title="Routines"
      load={loadOf(snap, rows.length > 0)}
      summary={joined([bot, `${rows.length - paused} on`, paused > 0 && `${paused} paused`])}
      rows={rows}
      cap={8}
    />
  );
}

function AutoCard({ title, load, summary, rows, cap }: { title: string; load: "loading" | "ready" | "failed"; summary: string; rows: AutoRow[]; cap: number }) {
  return (
    <section className={styles.card} aria-label={title} data-testid={`pulse-${title.toLowerCase()}`}>
      <h3>
        {title} <span>{load === "ready" && rows.length > 0 ? summary : ""}</span>
      </h3>
      {load === "loading" ? (
        <Empty>Loading…</Empty>
      ) : load === "failed" ? (
        <Empty>{title} unavailable</Empty>
      ) : rows.length === 0 ? (
        <Empty>None</Empty>
      ) : (
        <MoreList items={rows} cap={cap} words={(r) => r.name}>
          {(r) => <AutoLine key={r.key} row={r} />}
        </MoreList>
      )}
    </section>
  );
}

/** One service or routine; a click opens its details below it. */
function AutoLine({ row }: { row: AutoRow }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useFindFold(button, open ? null : () => row.details.flatMap(([k, v]) => (v ? [k, v] : [])).join("\n"), () => setOpen(true));
  return (
    <>
      <button data-command="pane.press" ref={button} type="button" className={styles.row} data-auto="" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={styles.dot} data-tone={row.tone} aria-hidden="true" />
        <span className={styles.autoName} data-off={row.tone === "off" || undefined} title={row.name}>
          {row.name}
        </span>
        <span className={styles.every}>{row.every}</span>
        <span className={styles.when} data-failed={row.tone === "failed" || undefined}>
          {row.last}
        </span>
        {row.next !== null && <span className={styles.when}>{row.next}</span>}
        <span className={styles.who}>{row.owner}</span>
      </button>
      {open && (
        <dl className={styles.details}>
          {row.details.map(
            ([k, v]) =>
              v && (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ),
          )}
        </dl>
      )}
    </>
  );
}
