/** `axe.pulse`'s daily and hourly numbers, and what counts as done. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskSummary } from "@axe-os/api-types";
import type { ViewSpec } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { pulseAttention, pulseTask } from "../../../test/pulse-fixture";
import { DoneTracker, MAX_CHECKS } from "./pulse-done";
import { DONE_MS, type Finished } from "@axe-os/client-core";
import { DAYS, digestAttention, digestCost, digestHistory, doneByDay, heatOf, modelName, OTHER, spendByDay, stackDays } from "./pulse-stats";

const NOW = new Date(2026, 4, 20, 15).getTime();
const at = (daysAgo: number, hour = 12) => new Date(2026, 4, 20 - daysAgo, hour).toISOString();

describe("axe.pulse stats", () => {
  it("counts a task on the day of its last move to done, and not when it was reopened", () => {
    const events = [
      { id: 1, task_id: 1, kind: "state", from_value: "in_progress", to_value: "done", at: at(3) },
      { id: 4, task_id: 1, kind: "state", from_value: "in_progress", to_value: "done", at: at(1) },
      { id: 2, task_id: 2, kind: "state", from_value: "in_progress", to_value: "done", at: at(2) },
      { id: 3, task_id: 2, kind: "state", from_value: "done", to_value: "pending", at: at(1) },
      { id: 5, task_id: 3, kind: "note", to_value: "done", at: at(0) },
    ];
    const h = digestHistory({ events, runs: [{ task_id: 1, started_at: at(0, 9) }] }, NOW);
    expect(h.done).toEqual([{ day: DAYS - 2, task: 1 }]);
    expect(h.runs).toEqual([{ day: DAYS - 1, hour: 9, task: 1 }]);
    expect(doneByDay(h, new Map([[1, "atlas"]]), "")[DAYS - 2]).toEqual({ atlas: 1 });
    expect(doneByDay(h, new Map([[1, "atlas"]]), "beacon")[DAYS - 2]).toEqual({});
    expect(doneByDay(h, null, "")[DAYS - 2]).toEqual({ Completed: 1 });
  });

  it("splits spend by model with the unclaimed rest as Other, or by the picked bot", () => {
    const cost = digestCost({ total: { cost: 10, runs: 3 }, series: { buckets: [{ start: 0, cost: 10, runs: 3, splits: { model: { "x/claude-opus-4-1": 7 }, owner: { atlas: 4 } } }] } });
    expect(spendByDay(cost, "")).toEqual([{ "opus 4.1": 7, [OTHER]: 3 }]);
    expect(spendByDay(cost, "atlas")).toEqual([{ atlas: 4 }]);
    expect(modelName("gpt-5")).toBe("gpt-5");
    expect(digestCost({}).days).toEqual([]);
  });

  it("stacks the four largest keys and folds the rest", () => {
    const s = stackDays([{ a: 6, b: 5, c: 4, d: 3, e: 2, f: 1 }, {}], false);
    expect(s.keys.map((k) => [k.name, k.total])).toEqual([["a", 6], ["b", 5], ["c", 4], ["d", 3], [OTHER, 3]]);
    expect(s.days).toEqual([[6, 5, 4, 3, 3], [0, 0, 0, 0, 0]]);
    expect(stackDays([], true).total).toBe(0);
  });

  it("falls back to days without the heatmap, and to task runs without hourly runs", () => {
    const full = digestAttention(pulseAttention(), "", Date.now());
    expect(full.owner).toHaveLength(DAYS);
    const plain = digestAttention({ series: { buckets: Array.from({ length: DAYS }, () => ({ interactions: 2, asks: 1 })) } }, "", NOW);
    expect(plain.owner).toBeNull();
    expect(plain.perDay).toEqual(Array(DAYS).fill(2));
    expect(heatOf("you", plain, null, new Map(), "", NOW).grid).toBeNull();
    const h = digestHistory({ runs: [{ task_id: 1, started_at: at(0, 9) }, { task_id: 2, started_at: at(0, 9) }] }, NOW);
    const runs = heatOf("runs", plain, h, new Map([[1, "atlas"]]), "atlas", NOW);
    expect([runs.unit, runs.grid![DAYS - 1]![9]]).toEqual(["task run", 1]);
    expect(heatOf("runs", null, null, new Map(), "", NOW).perDay).toBeNull();
  });
});

describe("axe.pulse finished work", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW }));
  afterEach(() => void vi.useRealTimers());

  const setup = () => {
    const asked: number[] = [];
    const answer = new Map<number, (s: unknown) => void>();
    const closed: number[] = [];
    const hub = {
      subscribe: (spec: ViewSpec, cb: (s: unknown) => void) => {
        const id = (spec as { taskId: number }).taskId;
        asked.push(id);
        answer.set(id, cb);
        return () => closed.push(id);
      },
    } as unknown as CanvasBoxHost["hub"];
    let done: Finished[] = [];
    const onMany = vi.fn();
    const tracker = new DoneTracker(hub, (d) => (done = d), onMany);
    const active = (tasks: TaskSummary[]) => tracker.onActive({ kind: "tasks.list", status: "ready", tasks, total: tasks.length, error: null });
    return { tracker, active, asked, answer, closed, onMany, done: () => done.map((d) => d.task.id), all: () => done };
  };
  const list = (n: number) => Array.from({ length: n }, (_, i) => pulseTask(i + 1, "in_progress", "atlas"));

  it("turns green only once the server says done", () => {
    const t = setup();
    t.active(list(2));
    t.active(list(1));
    expect(t.asked).toEqual([2]);
    expect(t.done()).toEqual([]);
    t.answer.get(2)!({ status: "ready", task: { ...list(2)[1], state: "in_progress" } });
    expect(t.done()).toEqual([]);
    t.answer.get(2)!({ status: "ready", task: { ...list(2)[1], state: "done", updated_at: new Date(NOW).toISOString() } });
    expect(t.done()).toEqual([2]);
    expect(t.all()[0]!.fresh).toBe(true);
    expect(t.closed).toEqual([2]);
    // Reopened: back among the active, no longer done.
    t.active(list(2));
    expect(t.done()).toEqual([]);
  });

  it("gives up on a task that never answers, and leaves many at once to the done list", () => {
    const t = setup();
    t.active(list(1));
    t.active([]);
    vi.advanceTimersByTime(30_000);
    expect(t.closed).toEqual([1]);
    t.active(list(MAX_CHECKS + 1));
    t.active([]);
    expect(t.onMany).toHaveBeenCalledTimes(1);
    expect(t.asked).toEqual([1]);
  });

  it("takes the last three hours of the done list, timed by the history", () => {
    const t = setup();
    const rows = [1, 2, 3].map((id) => pulseTask(id, "done", "atlas", { updated_at: new Date(NOW).toISOString() }));
    t.tracker.backfill(rows, new Map([[1, NOW - 1000], [2, NOW - DONE_MS - 1000]]));
    expect(t.done()).toEqual([1]);
  });
});
