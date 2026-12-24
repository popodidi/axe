/** `axe.pulse`'s pure rules: who runs what where, how rows fold, and which part of the graph gives way when space is tight. */
import { describe, expect, it } from "vitest";
import type { BotSummary, NodeSample, NodeSummary, ServiceSummary, TaskSummary } from "@axe-os/api-types";
import { pulseSample, pulseTask } from "../../../test/pulse-fixture";
import { age, agentDetail, buildFlow, cronWords, FOLD, FORK, nameStrands, NO_BOT, nodeName, ownerKey, ROW, runCount, since, workState, zones, type Finished, type Flow } from "./pulse-model";
import { taskTone } from "@axe-os/ui";

const NODE: NodeSummary = { name: "studio", state: "active", connected: true };
const bot = (name: string, over: Partial<BotSummary> = {}): BotSummary => ({ name, agent: "claude", state: "active", archived: false, live_run: null, ...over });
const many = (n: number, state: string, from = 1) => Array.from({ length: n }, (_, i) => pulseTask(from + i, state, "atlas", { pinned_node: "node:studio" } as Partial<TaskSummary>));
const finished = (n: number): Finished[] => many(n, "done", 1000).map((task) => ({ task, at: Date.now(), fresh: false }));
const flowOf = (tasks: TaskSummary[], done: Finished[] = []): Flow => buildFlow({ nodes: [NODE], nodesReady: true, samples: {}, bots: [bot("atlas")], tasks, done });

describe("axe.pulse layout", () => {
  it("keeps 12 queued or escalated dots in one row and folds 13", () => {
    for (const state of ["pending", "escalated"]) {
      const width = 1040;
      const twelve = zones(flowOf(many(12, state)), width, 110);
      expect(twelve.rows(ROW)).toBe(1);
      const thirteen = zones(flowOf(many(13, state)), width, 110);
      expect(thirteen.rows(13)).toBe(2);
      // Two rows of 13 need fewer columns than one row of 12.
      const part = state === "pending" ? "queued" : "escalated";
      expect(thirteen[part] / thirteen.step).toBe(8);
      expect(twelve[part] / twelve.step).toBe(12);
    }
  });

  it("gives up finished columns before it folds escalated rows", () => {
    const flow = flowOf(many(10, "escalated"), finished(60));
    const all = zones(flow, 1040, 110);
    expect(all.doneCols).toBe(15);
    expect(all.rows(10)).toBe(1);
    const tight = zones(flow, 780, 110);
    expect(tight.doneCols).toBeLessThan(15);
    expect(tight.doneCols).toBeGreaterThanOrEqual(4);
    expect(tight.rows(10)).toBe(1);
    // Tighter still, the rows fold too.
    expect(zones(flow, 480, 110).rows(10)).toBeGreaterThan(1);
  });

  it("leaves a narrow pane a middle for the strands, the finished block giving way first", () => {
    const flow = flowOf([...many(12, "pending"), ...many(9, "waiting", 100), ...many(12, "escalated", 200)], finished(40));
    const width = 420;
    const z = zones(flow, width, 200);
    expect(z.nodeLabel).toBe(96);
    const base = z.nodeLabel + 34 + z.escalated;
    // Nothing is left of the finished block, while the escalated dots keep their width.
    expect(z.right).toBe(base);
    expect(z.right).toBeLessThan(base + FORK + z.doneCols * FOLD);
  });

  it("never folds three or fewer", () => {
    expect(zones(flowOf(many(3, "pending")), 300, 110).rows(3)).toBe(1);
  });

  it("reserves nothing on an empty instance", () => {
    const z = zones(flowOf([]), 900, 0);
    expect([z.queued, z.escalated, z.doneCols]).toEqual([0, 0, 0]);
  });
});

describe("axe.pulse model", () => {
  it("counts live runs per owner and node, and joins the ownerless into one row", () => {
    const samples = {
      studio: pulseSample({ task: { "bot:atlas": 2, human: 1, "": 1 }, bot: { atlas: 1 }, service: { "bot:beacon": 1 }, scheduled: { "bot:beacon": 1 } }) as unknown as NodeSample,
      gone: null,
    };
    const flow = buildFlow({ nodes: [NODE], nodesReady: true, samples, bots: [bot("atlas"), bot("beacon"), bot("old", { archived: true })], tasks: [], done: [] });
    expect(flow.agents.map((a) => [a.key, a.total])).toEqual([["atlas", 3], ["beacon", 2], [NO_BOT, 2]]);
    expect(runCount(flow.edges)).toBe(7);
    expect(agentDetail(flow.agents[0]!)).toBe("bot awake · 2 task runs");
    const one = buildFlow({ nodes: [NODE], nodesReady: true, samples, bots: [bot("atlas"), bot("beacon")], tasks: many(2, "pending"), done: [], only: "beacon" });
    expect(one.agents.map((a) => a.key)).toEqual(["beacon"]);
    expect(runCount(one.edges)).toBe(2);
  });

  it("puts a pending task that waits on another with the blocked, and escalated work with its node", () => {
    const waits = pulseTask(5, "pending", "atlas", { status: "blocked" });
    const flow = flowOf([pulseTask(4, "waiting", "atlas"), waits, pulseTask(6, "pending", "atlas"), pulseTask(7, "escalated", "atlas"), ...many(1, "escalated", 8)]);
    expect(workState(waits)).toBe("blocked");
    expect(flow.agents[0]!.blocked.map((t) => t.id)).toEqual([5, 4]);
    expect(flow.agents[0]!.queued.map((t) => t.id)).toEqual([6]);
    expect([...flow.escalated].map(([k, l]) => [k, l.map((t) => t.id)])).toEqual([["", [7]], ["studio", [8]]]);
  });

  it("joins escalated work on removed nodes and never placed work, and draws finished work there only beside it", () => {
    const on = (id: number, state: string, node: string) => pulseTask(id, state, "atlas", { pinned_node: `node:${node}` } as Partial<TaskSummary>);
    const held = [on(1, "escalated", "gone-1"), on(2, "escalated", "gone-2"), pulseTask(3, "escalated", "atlas"), on(4, "escalated", "studio")];
    const done: Finished[] = [on(5, "done", "gone-1"), on(6, "done", "studio")].map((task) => ({ task, at: Date.now(), fresh: false }));
    const ids = (m: Map<string, unknown[]>) => [...m].map(([k, l]) => [k, l.length]);
    const flow = flowOf(held, done);
    expect(ids(flow.escalated)).toEqual([["", 3], ["studio", 1]]);
    expect(ids(flow.done)).toEqual([["", 1], ["studio", 1]]);
    const quiet = flowOf([held[3]!], done);
    expect(ids(quiet.escalated)).toEqual([["studio", 1]]);
    expect(ids(quiet.done)).toEqual([["studio", 1]]);
    // Before the list is read nothing says a node is gone: only what is surely on no node has a place.
    const early = buildFlow({ nodes: [], nodesReady: false, samples: {}, bots: [bot("atlas")], tasks: held, done });
    expect([ids(early.escalated), ids(early.done)]).toEqual([[["", 1]], []]);
  });

  it("names strands by the task placed on that node, the bot session and the service", () => {
    const samples = { studio: pulseSample({ task: { "bot:atlas": 2 }, bot: { atlas: 1 }, service: { "bot:atlas": 1 } }) as unknown as NodeSample };
    const elsewhere = pulseTask(1, "in_progress", "atlas", { pinned_node: "node:cloud" } as Partial<TaskSummary>);
    const tasks = [elsewhere, ...many(1, "in_progress", 2)];
    const services = [{ name: "preview", bot: "atlas", status: { state: "running", dispatcher: "studio" } }] as unknown as ServiceSummary[];
    const bots = [bot("atlas", { live_run: 9 })];
    const strands = nameStrands(buildFlow({ nodes: [NODE], nodesReady: true, samples, bots, tasks, done: [] }), { nodes: [NODE], bots, tasks, services });
    expect(strands.map((s) => [s.title, s.task?.id ?? null])).toEqual([
      ["atlas bot session", null],
      [`#2 ${tasks[1]!.title}`, 2],
      ["atlas task run", null],
      ["preview", null],
    ]);
  });

  it("words ages, owners, nodes and schedules", () => {
    expect([age(40), age(300), age(7200), age(200000)]).toEqual(["40s", "5m", "2h", "2d"]);
    expect(since(1000, 30_000)).toBe("now");
    expect(since(undefined, 1)).toBe("");
    expect([ownerKey("bot:atlas"), ownerKey("human"), ownerKey(null)]).toEqual(["atlas", NO_BOT, NO_BOT]);
    expect(nodeName([], "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b")).toBe("6f1c2a3b");
    expect(nodeName([], "")).toBe("No node");
    expect(["* * * * *", "*/30 * * * *", "5 * * * *", "0 */2 * * *", "0 8 * * * UTC", "0 8,20 * * *", "0 9 * * 1-5", "0 17 * * 5", "0 0 1 * *", "nope"].map(cronWords)).toEqual([
      "every minute", "every 30 min", "hourly", "every 2 h", "daily", "2× a day", "weekdays", "weekly", "monthly", "",
    ]);
  });

  it("shares the chat's task tones", () => {
    expect(["in_progress", "pending", "waiting", "blocked", "escalated", "done", "new-state"].map(taskTone)).toEqual(["info", "muted", "warning", "warning", "danger", "success", "muted"]);
  });
});
