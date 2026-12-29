/** The `axe.pulse` graph's widths: how rows fold, and which part gives way when space is tight. */
import { describe, expect, it } from "vitest";
import { buildFlow, type Finished, type Flow } from "@axe-os/client-core";
import type { NodeSummary, TaskSummary } from "@axe-os/api-types";
import { pulseTask } from "../../../test/pulse-fixture";
import { FOLD, FORK, ROW, zones } from "./pulse-zones";

const NODE: NodeSummary = { name: "studio", state: "active", connected: true };
const many = (n: number, state: string, from = 1) => Array.from({ length: n }, (_, i) => pulseTask(from + i, state, "atlas", { pinned_node: "node:studio" } as Partial<TaskSummary>));
const finished = (n: number): Finished[] => many(n, "done", 1000).map((task) => ({ task, at: Date.now(), fresh: false }));
const flowOf = (tasks: TaskSummary[], done: Finished[] = []): Flow => buildFlow({ nodes: [NODE], nodesReady: true, samples: {}, bots: [{ name: "atlas", agent: "claude", state: "active", archived: false, live_run: null }], tasks, done });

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
