import type { BotSummary } from "@axe-os/api-types";
import { describe, expect, it } from "vitest";
import { pulseGraph, pulseLists, pulseOf, pulseReads, pulseStats, type PulseData } from "./widget-pulse";
import { SAMPLE_NOW, sampleLoad, sampleNodes, sampleTasks, textsOf } from "./widget-sample";

const ready = { status: "ready", error: null } as const;
const failed = { status: "error", error: "403 forbidden" } as const;
const bot = (name: string, live_run: number | null = null): BotSummary => ({ name, agent: "claude", state: "active", archived: false, live_run });
const active = sampleTasks.filter((t) => t.state !== "done");
const metrics = (node: string, current: unknown) => ({ kind: "node.metrics", node, ...ready, series: { current } }) as unknown as PulseData["metrics:x"];
const data: PulseData = {
  active: { kind: "tasks.list", ...ready, tasks: active, total: active.length },
  nodes: { kind: "nodes.list", ...ready, nodes: sampleNodes },
  bots: { kind: "bots.list", ...ready, bots: [bot("harbor", 9), bot("cos"), bot("scout"), bot("quill")] },
  done: { kind: "tasks.list", ...ready, tasks: sampleTasks.filter((t) => t.state === "done"), total: 1 },
  "metrics:office-mini": metrics("office-mini", sampleLoad),
  "metrics:old-laptop": metrics("old-laptop", null),
};
const sides = { few: 4, most: 8, nodes: 5 };

describe("axe.pulse where there is little room", () => {
  it("reads each node's load once the nodes are known, and never the long list of finished tasks by itself", () => {
    expect(Object.keys(pulseReads({}))).toEqual(["active", "nodes", "bots"]);
    expect(Object.keys(pulseReads(data))).toEqual(["active", "nodes", "bots", "metrics:office-mini", "metrics:old-laptop"]);
  });

  it("counts runs, escalated and queued tasks and nodes", () => {
    const p = pulseOf(data);
    expect(textsOf([pulseStats(p)])).toEqual(["Runs live", "4", "Escalated", "1", "Queued", "1", "Nodes", "1/2"]);
    expect(p.line).toBe("Live · 1 of 4 bots awake");
    expect(p.strands).toHaveLength(4);
  });

  it("knows no number of runs before every node has answered", () => {
    const { "metrics:office-mini": _, ...rest } = data;
    expect(pulseOf(rest)).toMatchObject({ state: "ready", runs: null, escalated: 1 });
    expect(pulseOf({})).toMatchObject({ state: "loading", runs: null, escalated: null, queued: null, nodesOn: null });
  });

  it("says that it failed only when neither tasks nor nodes could be read", () => {
    expect(pulseOf({ active: { ...data.active!, ...failed, tasks: [] }, nodes: data.nodes })).toMatchObject({ state: "ready", escalated: null });
    expect(pulseOf({ active: { ...data.active!, ...failed, tasks: [] }, nodes: { ...data.nodes!, ...failed, nodes: [] } })).toMatchObject({ state: "error", error: "403 forbidden" });
  });

  it("puts bots at work first, then escalated ones, then fills up to a few", () => {
    const g = pulseGraph(data, pulseOf(data), sides);
    expect(g.bots.map((b) => `${b.title}: ${b.detail}`)).toEqual(["harbor: 3 runs", "web: 1 run", "cos: 1 escalated", "quill: idle"]);
    expect(g.nodes.map((n) => `${n.title}: ${n.detail}`)).toEqual(["office-mini: CPU 26%"]);
    expect(pulseGraph(data, pulseOf(data), { few: 1, most: 2, nodes: 1 }).more).toBe(1);
  });

  it("lists what goes on now, escalated first, and the nodes", () => {
    const lists = pulseLists(data, pulseOf(data), SAMPLE_NOW);
    expect(textsOf(lists)).toEqual([
      ...["Now", "1 done in the last 3 h"],
      ...["#402", "Release 4.2", "Escalated", "cos", "3m"],
      ...["#418", "Speed up the booking calendar", "In progress", "harbor", "6m"],
      ...["#423", "Offline map for instructors", "In progress", "atlas", "21m"],
      ...["#421", "Calendar sync drops the last day", "Pending", "harbor", "1h"],
      ...["#409", "Move old-laptop out of the fleet", "Waiting", "cos", "5d"],
      ...["Nodes", "1 offline", "office-mini", "CPU 26%", "old-laptop", "Offline"],
    ]);
    const none = pulseLists({ ...data, active: { ...data.active!, tasks: [] }, nodes: { ...data.nodes!, ...failed, nodes: [] } }, pulseOf({}), SAMPLE_NOW);
    expect(textsOf(none)).toContain("Unable to load nodes: 403 forbidden");
  });
});

it("one bot’s graph, counts and tasks agree, while the fleet stays in sight", () => {
  const p = pulseOf(data, "harbor");
  expect(p.runs).toBe(3);
  expect(p.flow.agents.map((a) => a.key)).toEqual(["harbor"]);
  expect(p.tasks.running.map((t) => t.id)).toEqual([418]);
  expect(p.escalated).toBe(0);
  expect(p.nodesOn).toBe("1/2");
});
