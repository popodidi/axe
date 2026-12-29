import type { ViewSnapshot, ViewSpec } from "@axe-os/data-hub";
import { expect, test } from "vitest";
import { WidgetReads, type WidgetData } from "./index";

function open() {
  let data: WidgetData = {};
  const live = new Map<string, { got: (s: ViewSnapshot) => void; paused: boolean }>();
  const reads = new WidgetReads(
    (spec, got) => {
      const key = JSON.stringify(spec);
      live.set(key, { got, paused: false });
      return { off: () => void live.delete(key), pause: (paused) => void (live.get(key)!.paused = paused) };
    },
    (next) => void (data = next(data)),
  );
  const answer = (spec: ViewSpec) => live.get(JSON.stringify(spec))!.got(spec as unknown as ViewSnapshot);
  return { reads, live, answer, data: () => data };
}
const nodes: ViewSpec = { kind: "nodes.list" };
const load = (node: string): ViewSpec => ({ kind: "node.metrics", node });

test("reads what is wanted once, and lets go of the rest with its data", () => {
  const w = open();
  w.reads.want({ nodes, a: load("a") });
  w.answer(nodes);
  w.answer(load("a"));
  const first = w.live.get(JSON.stringify(nodes));
  w.reads.want({ nodes });
  expect(w.live.get(JSON.stringify(nodes))).toBe(first);
  expect([w.live.size, Object.keys(w.data())]).toEqual([1, ["nodes"]]);
});

test("a changed view keeps the old data until the new arrives", () => {
  const w = open();
  w.reads.want({ a: load("a") });
  w.answer(load("a"));
  w.reads.want({ a: load("b") });
  expect(w.live.size).toBe(1);
  expect(w.data().a).toMatchObject({ node: "a" });
  w.answer(load("b"));
  expect(w.data().a).toMatchObject({ node: "b" });
});

test("out of sight every view is paused, also one asked for later; closed, none is left", () => {
  const w = open();
  w.reads.want({ nodes });
  w.reads.pause(true);
  w.reads.want({ nodes, a: load("a") });
  expect([...w.live.values()].map((v) => v.paused)).toEqual([true, true]);
  w.reads.pause(false);
  expect([...w.live.values()].map((v) => v.paused)).toEqual([false, false]);
  w.reads.close();
  expect(w.live.size).toBe(0);
});
