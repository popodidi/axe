/** `axe.pulse`'s pure rules: who runs what where, and the strands between them. */
import { describe, expect, it } from "vitest";
import type { BotSummary, NodeSample, NodeSummary, ServiceSummary, TaskSummary } from "@axe-os/api-types";
import { age, agentDetail, along, bezier, buildFlow, cronWords, groupTasks, nameStrands, NO_BOT, nodeName, ownerKey, runCount, since, strandCurves, workState, type Finished, type Flow, type Strand } from "./pulse";
import { taskTone } from "./ref-view";

const NODE: NodeSummary = { name: "studio", state: "active", connected: true };
const bot = (name: string, over: Partial<BotSummary> = {}): BotSummary => ({ name, agent: "claude", state: "active", archived: false, live_run: null, ...over });
const pulseTask = (id: number, state: string, owner: string, over: Partial<TaskSummary> = {}) =>
  ({ id, title: `Task ${id}`, state, status: state, owner: `bot:${owner}`, labels: [], repos: [], updated_at: "2026-12-12T09:00:00Z", created_at: "2026-12-12T08:00:00Z", deps: { blocked_by: [], blocks: [] }, ...over }) as unknown as TaskSummary;
const pulseSample = (runs: Record<string, Record<string, number>>) => ({ runs: { task: {}, bot: {}, service: {}, scheduled: {}, ...runs } });
const many = (n: number, state: string, from = 1) => Array.from({ length: n }, (_, i) => pulseTask(from + i, state, "atlas", { pinned_node: "node:studio" } as Partial<TaskSummary>));
const flowOf = (tasks: TaskSummary[], done: Finished[] = []): Flow => buildFlow({ nodes: [NODE], nodesReady: true, samples: {}, bots: [bot("atlas")], tasks, done });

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

  it("groups open tasks by state, all or one bot's", () => {
    const tasks = [...many(2, "in_progress"), pulseTask(5, "escalated", "beacon"), pulseTask(6, "done", "atlas"), pulseTask(7, "pending", "atlas", { status: "blocked" })];
    const ids = (g: ReturnType<typeof groupTasks>) => Object.values(g).map((l) => l.map((t) => t.id));
    expect(ids(groupTasks(tasks))).toEqual([[1, 2], [], [7], [5]]);
    expect(ids(groupTasks(tasks, "beacon"))).toEqual([[], [], [], [5]]);
  });

  it("fans out the strands between one bot and one node, and leaves out those with an end that is not shown", () => {
    const strand = (agent: string, node = "studio"): Strand => ({ agent, node, title: "", detail: "", task: null });
    const drawn = strandCurves([strand("atlas"), strand("atlas"), strand("beacon"), strand("atlas", "gone")], (s) => (s.node === "studio" ? [0, s.agent === "atlas" ? 10 : 50, 100, 30] : null));
    expect(drawn.map((s) => s.agent)).toEqual(["atlas", "atlas", "beacon"]);
    expect(drawn.map((s) => [bezier(s.curve, 0), bezier(s.curve, 1)])).toEqual([[[0, 10], [100, 30]], [[0, 10], [100, 30]], [[0, 50], [100, 30]]]);
    // The two of one bundle bend apart; a single one runs straight between its ends.
    expect(drawn[0]!.curve[3]).toBeLessThan(10);
    expect(drawn[1]!.curve[3]).toBeGreaterThan(10);
    expect(drawn[2]!.curve[3]).toBe(50);
    expect(drawn.every((s) => along(s, 123_456) >= 0 && along(s, 123_456) < 1)).toBe(true);
  });
});
