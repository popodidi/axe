/**
 * What the `axe.pulse` overview reads, all from the data hub's existing
 * views. The live lists stay subscribed. The heavy ones (task history, the
 * done list, attention) are read once, digested and let go, then read again
 * when they are old and something happens or the pane is shown, never on a
 * timer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotSummary, NodeSummary, TaskSummary } from "@axe-os/api-types";
import type {
  BotsListSnapshot,
  NodeMetricsSnapshot,
  NodesListSnapshot,
  RoutinesListSnapshot,
  ServicesListSnapshot,
  StatsAttentionSnapshot,
  StatsCostSnapshot,
  StatsHistorySnapshot,
  TasksListSnapshot,
  ViewSnapshotFor,
  ViewSpec,
} from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import type { NodeRuntimes } from "@axe-os/client-core";
import { useNodeRuntimes } from "./node-runtimes";
import { DoneTracker } from "./pulse-done";
import { DONE_MS, type Finished, type Samples } from "./pulse-model";
import { dayKey, DAYS, digestAttention, digestCost, digestHistory, lastDays, taskOwners, type Attention, type Cost, type History } from "./pulse-stats";

const REREAD_MS = 600_000;
/** Enough finished tasks to name the owners of the last two weeks. */
const DONE_ROWS = 3000;

/** A clock that ticks only while the pane shows. */
function useShownNow(host: CanvasBoxHost): number {
  const [visible, setVisible] = useState(() => host.visible);
  const [now, setNow] = useState(() => Date.now());
  useEffect(
    () =>
      host.onVisibilityChange((v) => {
        setVisible(v);
        if (v) setNow(Date.now());
      }),
    [host],
  );
  useEffect(() => {
    if (!visible) return;
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [visible]);
  return now;
}

/** Subscribes to one view while mounted. */
function useView<S extends ViewSpec>(host: CanvasBoxHost, spec: S): ViewSnapshotFor<S> | null {
  const [snap, setSnap] = useState<ViewSnapshotFor<S> | null>(null);
  const key = JSON.stringify(spec);
  useEffect(() => host.hub.subscribe(JSON.parse(key) as S, (s) => setSnap(s)), [host, key]);
  return snap;
}

/** One view's outcome: its digest (the last good one), and whether the newest read failed. */
export type Read<T> = { value: T | null; failed: boolean };

/** Reads a view once per `stamp` and keeps only its digest. */
function useRead<S extends ViewSpec & { kind: "stats.history" | "stats.attention" | "tasks.list" }, T>(
  host: CanvasBoxHost,
  spec: S,
  stamp: string | number,
  digest: (snap: ViewSnapshotFor<S>) => T | null,
): Read<T> {
  const [read, setRead] = useState<Read<T>>({ value: null, failed: false });
  const latest = useRef(digest);
  useEffect(() => {
    latest.current = digest;
  });
  const key = JSON.stringify(spec);
  useEffect(() => {
    let off: (() => void) | null = null;
    let settled = false;
    off = host.hub.subscribe(JSON.parse(key) as S, (snap) => {
      const { status } = snap as { status: string };
      if (settled || (status !== "ready" && status !== "error")) return;
      settled = true;
      const value = status === "ready" ? latest.current(snap) : null;
      setRead((prev) => (value === null ? { value: prev.value, failed: true } : { value, failed: false }));
      off?.();
    });
    // Answered from the cache, before `off` was known.
    if (settled) off();
    return () => {
      settled = true;
      off?.();
    };
  }, [host, key, stamp]);
  return read;
}

/** Each node's metrics over the last hour. */
function useNodeMetrics(host: CanvasBoxHost, nodes: readonly NodeSummary[]): Readonly<Record<string, NodeMetricsSnapshot>> {
  const [metrics, setMetrics] = useState<Record<string, NodeMetricsSnapshot>>({});
  const names = JSON.stringify(nodes.map((n) => n.name).sort());
  useEffect(() => {
    const offs = (JSON.parse(names) as string[]).map((node) =>
      host.hub.subscribe({ kind: "node.metrics", node, range: "1h" }, (s) => setMetrics((m) => ({ ...m, [node]: s }))),
    );
    return () => offs.forEach((off) => off());
  }, [host, names]);
  return metrics;
}

/** A list view that has something to show, failed, or is still loading. */
export type Load = "loading" | "ready" | "failed";
export function loadOf(snap: { status: string } | null, has: boolean): Load {
  if (snap?.status === "ready" || has) return "ready";
  return snap?.status === "error" ? "failed" : "loading";
}

const NO_NODES: NodeSummary[] = [];
const NO_BOTS: BotSummary[] = [];
const NO_TASKS: TaskSummary[] = [];

export type PulseData = {
  now: number;
  active: TasksListSnapshot | null;
  nodes: NodesListSnapshot | null;
  bots: BotsListSnapshot | null;
  /** Every node's runtimes, in the order of `nodeList`. */
  runtimes: readonly NodeRuntimes[];
  services: ServicesListSnapshot | null;
  routines: RoutinesListSnapshot | null;
  costSnap: StatsCostSnapshot | null;
  metrics: Readonly<Record<string, NodeMetricsSnapshot>>;
  taskList: readonly TaskSummary[];
  nodeList: readonly NodeSummary[];
  botList: readonly BotSummary[];
  samples: Samples;
  done: readonly Finished[];
  cost: Read<Cost>;
  history: Read<History>;
  attention: Read<Attention>;
  /** Who owns each known task; `named` once the done list answered. */
  owners: Map<number, string>;
  named: boolean;
};

export function usePulseData(host: CanvasBoxHost, bot: string): PulseData {
  const now = useShownNow(host);
  const today = dayKey(now);
  const first = useMemo(() => lastDays(new Date(`${today}T12:00:00`).getTime())[0]!, [today]);
  const since = first.toISOString().replace(/\.\d+Z$/, "Z");

  const nodes = useView(host, { kind: "nodes.list" });
  const bots = useView(host, { kind: "bots.list" });
  const services = useView(host, { kind: "services.list" });
  const routines = useView(host, { kind: "routines.list" });
  const costSnap = useView(host, { kind: "stats.cost", since, stepDays: 1 });
  const nodeList = nodes?.nodes ?? NO_NODES;
  const runtimes = useNodeRuntimes(host, nodes, nodeList);
  const metrics = useNodeMetrics(host, nodeList);

  const [readAt, setReadAt] = useState(() => Date.now());
  const rereadIfOld = useCallback(() => setReadAt((at) => (Date.now() - at >= REREAD_MS ? Date.now() : at)), []);
  useEffect(
    () =>
      host.onVisibilityChange((v) => {
        if (v) rereadIfOld();
      }),
    [host, rereadIfOld],
  );

  const [active, setActive] = useState<TasksListSnapshot | null>(null);
  const [finished, setFinished] = useState<Finished[]>([]);
  const tracker = useRef<DoneTracker | null>(null);
  useEffect(() => {
    const t = new DoneTracker(host.hub, setFinished, () => setReadAt(Date.now()));
    tracker.current = t;
    const off = host.hub.subscribe({ kind: "tasks.list", state: "active" }, (s) => {
      setActive(s);
      t.onActive(s);
      rereadIfOld();
    });
    return () => {
      off();
      t.dispose();
    };
  }, [host, rereadIfOld]);

  const stamp = `${today} ${readAt}`;
  const history = useRead(host, { kind: "stats.history" }, stamp, (s: StatsHistorySnapshot) => (s.data ? digestHistory(s.data, Date.now()) : null));
  const doneRead = useRead(host, { kind: "tasks.list", state: "done", sort: "updated", limit: DONE_ROWS }, stamp, (s: TasksListSnapshot) => ({
    owners: taskOwners(s.tasks),
    recent: s.tasks.filter((t) => Date.parse(t.updated_at) >= Date.now() - DONE_MS),
  }));
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const attention = useRead(
    host,
    { kind: "stats.attention", since, stepDays: 1, heatmapDays: DAYS, ...(tz ? { tz } : {}), ...(bot ? { bot } : {}) },
    stamp,
    (s: StatsAttentionSnapshot) => (s.data ? digestAttention(s.data, bot, Date.now()) : null),
  );

  // Earlier finished work waits for the history, which knows when each was done.
  const rows = doneRead.value?.recent;
  const doneAt = history.value?.doneAt ?? null;
  const timed = doneAt !== null || history.failed;
  useEffect(() => {
    if (rows && timed) tracker.current?.backfill(rows, doneAt);
  }, [rows, timed, doneAt]);
  const done = useMemo(() => {
    const from = now - DONE_MS;
    return finished.some((d) => d.at < from) ? finished.filter((d) => d.at >= from) : finished;
  }, [finished, now]);

  const samples = useMemo(() => Object.fromEntries(nodeList.map((n) => [n.name, metrics[n.name]?.series?.current])), [nodeList, metrics]);
  const cost = useMemo<Read<Cost>>(
    () => ({ value: costSnap?.data ? digestCost(costSnap.data) : null, failed: costSnap?.status === "error" }),
    [costSnap],
  );
  const taskList = active?.tasks ?? NO_TASKS;
  const doneOwners = doneRead.value?.owners;
  const owners = useMemo(() => new Map([...(doneOwners ?? []), ...taskOwners(taskList)]), [doneOwners, taskList]);
  return {
    now,
    active,
    nodes,
    bots,
    runtimes,
    services,
    routines,
    costSnap,
    metrics,
    taskList,
    nodeList,
    botList: bots?.bots ?? NO_BOTS,
    samples,
    done,
    cost,
    history,
    // Another bot's numbers never stand in for this one's.
    attention: attention.value && attention.value.bot !== bot ? { value: null, failed: attention.failed } : attention,
    owners,
    named: doneOwners !== undefined,
  };
}
