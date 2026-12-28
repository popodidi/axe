/**
 * Paused views (`setPaused`): a view out of sight triggers no request on
 * topic frames, polls or refocus, keeps its data past eviction, and catches up
 * exactly once when shown. A `node` topic reloads the node list, never a chart
 * inside its freshness window.
 */
import type { NodeSeries, NodeSummary } from "@axe-os/api-types";
import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "./hub";
import type { AxeTransport, HubClock, NodeMetricsSnapshot, NodesListSnapshot, ViewSpec } from "./types";

function fakeClock(start = 1_000_000): HubClock & { advance(ms: number): void } {
  let now = start;
  let seq = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      timers.set(seq, { at: now + ms, fn });
      return seq++;
    },
    clearTimeout: (h) => void timers.delete(h as number),
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now && timers.delete(id)) t.fn();
      }
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const LIST: ViewSpec = { kind: "nodes.list" };
const TASKS: ViewSpec = { kind: "tasks.list", state: "active" };
const CHART: ViewSpec = { kind: "node.metrics", node: "a", range: "1h" };

function setup(over: Partial<AxeTransport> = {}, connected = true) {
  const clock = fakeClock();
  const ok = <T,>(value: T) => vi.fn(async () => ({ ok: true as const, value }));
  const calls = {
    listNodes: ok([{ name: "a" }] as unknown as NodeSummary[]),
    getNodeMetrics: ok({ node: "a", points: [] } as unknown as NodeSeries),
    listBots: ok([]),
    listTasks: ok([]),
    listMessages: ok([]),
  };
  const hub = new AxeDataHub({ transport: { ...calls, ...over } as unknown as AxeTransport, clock, coalesceMs: 250, connected });
  let seq = 0;
  /** One topic frame, past the touch debounce. */
  const topic = async (...topics: string[]) => {
    hub.applyEvent({ type: "topics_changed", seq: ++seq, topics });
    clock.advance(250);
    await flush();
  };
  const total = () => Object.values(calls).reduce((n, f) => n + f.mock.calls.length, 0);
  return { hub, clock, calls, topic, total };
}

describe("paused views", () => {
  it("issue no request on topic frames, refocus or reconnect, and catch up exactly once when shown", async () => {
    const { hub, clock, calls, topic, total } = setup();
    const specs: ViewSpec[] = [LIST, CHART, { kind: "bots.list" }, TASKS, { kind: "chat.messages", chatId: 1, limit: 100 }];
    const subs = specs.map((s) => hub.subscribe(s, () => {}));
    await flush();
    expect(total()).toBe(5);

    for (const s of subs) s.setPaused(true);
    for (let i = 0; i < 60; i++) {
      clock.advance(1000);
      await topic("node", "bots", "tasks", "*");
    }
    hub.touch("subscribed", { immediate: true });
    hub.setConnected(false);
    hub.setConnected(true);
    hub.applyEvent({ type: "resync" });
    await flush();
    expect(total()).toBe(5);

    for (const s of subs) s.setPaused(false);
    hub.touch("subscribed");
    clock.advance(250);
    await flush();
    expect(Object.values(calls).map((f) => f.mock.calls.length)).toEqual([2, 2, 2, 2, 2]);
  });

  it("read nothing when shown again fresh and unchanged, and once when a change was missed seconds ago", async () => {
    const { hub, clock, calls, topic } = setup();
    const sub = hub.subscribe(LIST, () => {});
    await flush();
    sub.setPaused(true);
    clock.advance(2000);
    sub.setPaused(false);
    await flush();
    expect(calls.listNodes).toHaveBeenCalledTimes(1);

    sub.setPaused(true);
    await topic("node");
    sub.setPaused(false);
    await flush();
    expect(calls.listNodes).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["before", LIST],
    ["after", LIST],
    ["before", TASKS],
    ["after", TASKS],
  ] as const)("read again once when a change overtook an answer that arrives %s they are shown (%o)", async (order, spec) => {
    const answers: (() => void)[] = [];
    const read = vi.fn(() => new Promise<never>((res) => answers.push(() => res({ ok: true, value: [] } as never))));
    const { hub, topic } = setup({ listNodes: read, listTasks: read });
    const sub = hub.subscribe(spec, () => {});
    sub.setPaused(true);
    await topic("node", "tasks");
    if (order === "before") answers[0]();
    await flush();
    sub.setPaused(false);
    if (order === "after") answers[0]();
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    answers[1]();
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keep their data past eviction: shown again they never go back to loading", async () => {
    const { hub, clock, calls } = setup();
    const seen: string[] = [];
    const sub = hub.subscribe(CHART, (s) => seen.push(s.status));
    await flush();
    seen.length = 0;
    sub.setPaused(true);
    clock.advance(600_000);
    hub.prune();
    expect(hub.snapshot(CHART)).toMatchObject({ status: "ready", series: { node: "a" } });
    sub.setPaused(false);
    await flush();
    expect(seen).toEqual(["ready"]);
    expect(calls.getNodeMetrics).toHaveBeenCalledTimes(2);

    // Closed while paused, it is evicted as any other view.
    sub.setPaused(true);
    sub.unsubscribe();
    clock.advance(60_000);
    expect(hub.snapshot(CHART).status).toBe("idle");
  });

  it("leave a visible view of the same data live", async () => {
    const { hub, topic, calls } = setup();
    const hidden = hub.subscribe(LIST, () => {});
    hub.subscribe(LIST, () => {});
    await flush();
    hidden.setPaused(true);
    await topic("node");
    expect(calls.listNodes).toHaveBeenCalledTimes(2);
    hidden.setPaused(false);
    await flush();
    expect(calls.listNodes).toHaveBeenCalledTimes(2);
  });

  it("load once when they never had data: paused before the first connect, or cleared by a profile switch", async () => {
    const { hub, topic, calls } = setup({}, false);
    let last: NodesListSnapshot | null = null;
    const sub = hub.subscribe({ kind: "nodes.list" }, (s) => (last = s));
    sub.setPaused(true);
    hub.setConnected(true);
    await flush();
    expect(last!.nodes).toHaveLength(1);
    await topic("node");
    expect(calls.listNodes).toHaveBeenCalledTimes(1);

    hub.reset();
    expect(last!.nodes).toHaveLength(0);
    await flush();
    expect(last!.nodes).toHaveLength(1);
    expect(calls.listNodes).toHaveBeenCalledTimes(2);
  });

  it("stop a live run log's poll and take it up again", async () => {
    const page = { start: 0, end: 5, size: 5, lines: [], generation: "g" };
    const getRunLog = vi.fn(async () => ({ ok: true as const, value: { run: { id: 7, ended_at: null }, page, log_complete: false } as never }));
    const { hub, clock } = setup({ getRunLog });
    const sub = hub.subscribe({ kind: "run.log", source: "task", runId: 7 }, () => {});
    const tick = async () => {
      clock.advance(1000);
      await flush();
    };
    await flush();
    await tick();
    const live = getRunLog.mock.calls.length;
    expect(live).toBeGreaterThan(1);
    sub.setPaused(true);
    for (let i = 0; i < 5; i++) await tick();
    expect(getRunLog).toHaveBeenCalledTimes(live);
    sub.setPaused(false);
    await flush();
    expect(getRunLog).toHaveBeenCalledTimes(live + 1);
    await tick();
    expect(getRunLog).toHaveBeenCalledTimes(live + 2);
  });
});

describe("node topics", () => {
  it("reload the node list once per change and never a chart inside its freshness window", async () => {
    const { hub, clock, calls, topic } = setup();
    hub.subscribe(LIST, () => {});
    let chart: NodeMetricsSnapshot | null = null;
    hub.subscribe({ kind: "node.metrics", node: "a", range: "1h" }, (s) => (chart = s));
    await flush();
    for (let i = 0; i < 10; i++) {
      clock.advance(1000);
      await topic("node");
    }
    expect(calls.listNodes).toHaveBeenCalledTimes(11);
    expect(calls.getNodeMetrics).toHaveBeenCalledTimes(1);
    clock.advance(5000);
    await topic("node");
    expect(calls.getNodeMetrics).toHaveBeenCalledTimes(2);
    expect(chart!.status).toBe("ready");

    // One change announced in several frames is one list read.
    calls.listNodes.mockClear();
    clock.advance(1000);
    for (let i = 0; i < 4; i++) hub.applyEvent({ type: "topics_changed", seq: 1000 + i, topics: ["node"] });
    clock.advance(250);
    await flush();
    expect(calls.listNodes).toHaveBeenCalledTimes(1);
  });

  it("samples on their own topic reload stale charts and never the node list", async () => {
    const { hub, clock, calls, topic } = setup();
    hub.subscribe(LIST, () => {});
    hub.subscribe(CHART, () => {});
    await flush();
    await topic("node_samples");
    expect(calls.getNodeMetrics).toHaveBeenCalledTimes(1);
    clock.advance(15_000);
    await topic("node_samples");
    expect(calls.getNodeMetrics).toHaveBeenCalledTimes(2);
    expect(calls.listNodes).toHaveBeenCalledTimes(1);
  });
});
