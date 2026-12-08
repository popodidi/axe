import { describe, expect, it } from "vitest";
import {
  attentionPath,
  botBars,
  heatOpacity,
  heatRange,
  hourSpan,
  kindBars,
  ratingBars,
  type AttentionStats,
} from "./attention";

const t = (interactions: number) => ({ interactions, kinds: {}, asks: 0, ratings: {} });
const stats: AttentionStats = {
  since: 0,
  until: 172800,
  total: { interactions: 9, kinds: { message: 7, press: 2 }, asks: 2, ratings: { needed: 1, unrated: 1 } },
  bots: { a: t(4), b: t(1), c: t(1), d: t(1), e: t(1), f: t(1), idle: t(0) },
  needed_share: 1,
  series: {
    step_days: 1,
    buckets: [
      { start: 0, end: 86400, interactions: 6, kinds: { message: 5, press: 1 }, asks: 1, ratings: { needed: 1 }, bots: { a: 2, b: 1, c: 1, f: 1, e: 1 } },
      { start: 86400, end: 172800, interactions: 3, kinds: { message: 2, press: 1 }, asks: 1, ratings: { unrated: 1 }, bots: { a: 2, d: 1 } },
    ],
  },
  goals: [],
  bot_options: [],
};

describe("attention view helpers", () => {
  it("asks for the aggregate with the range, step, zone and bot", () => {
    expect(attentionPath({ start: 0, end: 86400000 }, 1, "Asia/Taipei", "a b")).toBe(
      "/api/stats/attention?since=1970-01-01T00%3A00%3A00Z&until=1970-01-02T00%3A00%3A00Z&step_days=1&tz=Asia%2FTaipei&bot=a%20b&heatmap_days=14",
    );
  });
  it("stacks bots busiest first and folds the rest into other", () => {
    const bars = botBars(stats, 100000 * 1000);
    expect(bars.groups).toEqual(["a", "b", "c", "d", "other"]);
    expect(bars.buckets[0].counts).toEqual([2, 1, 1, 0, 2]);
    expect(bars.buckets[1].counts).toEqual([2, 0, 0, 1, 0]);
    // Totals per period match the series.
    bars.buckets.forEach((b, i) =>
      expect(b.counts.reduce((n, c) => n + c, 0)).toBe(stats.series!.buckets[i].interactions),
    );
    // The period holding now is shaded as in progress.
    expect(bars.buckets.map((b) => b.gap)).toEqual([null, "In progress"]);
  });
  it("shows only kinds that occurred, but every rating group", () => {
    expect(kindBars(stats, 0).groups).toEqual(["Messages", "Button presses"]);
    expect(ratingBars(stats, 0).groups).toEqual(["Needed", "Avoidable", "Unrated"]);
    expect(ratingBars(stats, 0).buckets[1].counts).toEqual([0, 0, 1]);
  });
  it("scales heatmap cells from the lowest to the highest non-zero count", () => {
    const grid = [
      [0, 2, 0],
      [5, 0, 1],
    ];
    const range = heatRange(grid);
    expect(range).toEqual({ min: 1, max: 5 });
    expect(heatOpacity(0, range)).toBe(0);
    expect(heatOpacity(1, range)).toBeCloseTo(0.2);
    expect(heatOpacity(5, range)).toBe(1);
    expect(heatOpacity(3, range)).toBeCloseTo(0.6);
    expect(heatRange([[0, 0]])).toBeNull();
    expect(heatOpacity(4, { min: 4, max: 4 })).toBe(1);
  });
  it("names an hour cell by its local span", () => {
    expect(hourSpan(0)).toBe("00:00–01:00");
    expect(hourSpan(23)).toBe("23:00–00:00");
  });
});
