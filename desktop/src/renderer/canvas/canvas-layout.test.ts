import { describe, expect, it } from "vitest";
import type { LayoutNode } from "../../shared/canvas/split-tree";
import {
  computeEnteringStartRect,
  computeGutterStartRect,
  computePixelLayout,
  evaluateCubicBezier,
  lerpRect,
  parseEasing,
} from "./canvas-layout";

describe("canvas-layout", () => {
  it("computes exact pixel rects for nested mixed-ratio splits", () => {
    const root: LayoutNode = {
      type: "split",
      id: "s1",
      direction: "horizontal",
      ratio: 0.3,
      first: { type: "leaf", paneId: "p1" },
      second: {
        type: "split",
        id: "s2",
        direction: "vertical",
        ratio: 0.6,
        first: { type: "leaf", paneId: "p2" },
        second: { type: "leaf", paneId: "p3" },
      },
    };
    const layout = computePixelLayout(root, 1007, 807, 7);
    expect(layout.panes.get("p1")).toEqual({ x: 0, y: 0, w: 300, h: 807 });
    expect(layout.panes.get("p2")).toEqual({ x: 307, y: 0, w: 700, h: 480 });
    expect(layout.panes.get("p3")).toEqual({ x: 307, y: 487, w: 700, h: 320 });
    expect(layout.gutters).toHaveLength(2);
    expect(layout.gutters[0]?.rect).toEqual({ x: 300, y: 0, w: 7, h: 807 });
    expect(layout.gutters[1]?.rect).toEqual({ x: 307, y: 480, w: 700, h: 7 });
  });

  it("aligns single-boundary entering rect and gutter across every interpolated frame", () => {
    const prev = new Map([["p1", { x: 0, y: 0, w: 1007, h: 800 }]]);
    const nextRoot: LayoutNode = {
      type: "split",
      id: "s1",
      direction: "horizontal",
      ratio: 0.5,
      first: { type: "leaf", paneId: "p1" },
      second: { type: "leaf", paneId: "p2" },
    };
    const target = computePixelLayout(nextRoot, 1007, 800, 7);
    const startP2 = computeEnteringStartRect("p2", nextRoot, prev, target.panes, 7)!;
    const fromPanes = new Map([
      ["p1", prev.get("p1")!],
      ["p2", startP2],
    ]);
    const startG = computeGutterStartRect(target.gutters[0]!, nextRoot, fromPanes, 7);

    for (const p of [0, 0.25, 0.5, 0.75, 1]) {
      const r1 = lerpRect(fromPanes.get("p1")!, target.panes.get("p1")!, p);
      const r2 = lerpRect(startP2, target.panes.get("p2")!, p);
      const rg = lerpRect(startG, target.gutters[0]!.rect, p);
      expect(r1.x).toBeCloseTo(0, 5);
      expect(rg.x).toBeCloseTo(r1.x + r1.w, 5);
      expect(r2.x).toBeCloseTo(rg.x + 7, 5);
      expect(r2.x + r2.w).toBeCloseTo(1007, 5);
    }
  });

  it("evaluates Quiet layout easing monotonically with zero bounce", () => {
    const ease = parseEasing("cubic-bezier(0.2, 0.8, 0.2, 1)");
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
    let prev = 0;
    for (let i = 1; i <= 20; i++) {
      const v = ease(i / 20);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeLessThanOrEqual(1);
      prev = v;
    }
    expect(evaluateCubicBezier(0.2, 0.8, 0.2, 1, 0.5)).toBeGreaterThan(0.75);
  });
});
