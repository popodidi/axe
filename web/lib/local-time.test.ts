import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  daysBetween,
  localDate,
  localDateTime,
  parseLocalDate,
  startOfDay,
  timeZone,
} from "./local-time";
import { dailyCompletions, dateRange, trendBuckets, type TaskMetric } from "./stats";
import { stamp, timeLabel, timeTicks } from "./node";
import { costPath, splitBars, type CostSeries } from "./cost";

// Every chart buckets and labels by the viewer's zone: run this file in
// Asia/Taipei (UTC+8, no DST), where local and UTC days differ by 8 hours.
const saved = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "Asia/Taipei";
});
afterAll(() => {
  process.env.TZ = saved;
});
const z = (s: string) => Date.parse(s);
const row = (completedAt: number) => ({ completedAt }) as TaskMetric;

describe("local calendar days", () => {
  it("uses the browser zone", () => {
    expect(timeZone()).toBe("Asia/Taipei");
    // 2026-11-01T20:00Z is 04:00 on 2026-11-02 in Taipei.
    expect(localDate(z("2026-11-01T20:00:00Z"))).toBe("2026-11-02");
    expect(localDateTime(z("2026-11-01T20:05:00Z"))).toBe("2026-11-02 04:05");
    expect(startOfDay(z("2026-11-01T20:00:00Z"))).toBe(z("2026-11-01T16:00:00Z"));
    expect(addDays(z("2026-11-01T16:00:00Z"), 2)).toBe(z("2026-11-03T16:00:00Z"));
    expect(daysBetween(z("2026-11-01T16:00:00Z"), z("2026-11-03T15:59:00Z"))).toBe(1);
    expect(parseLocalDate("2026-11-02")).toBe(z("2026-11-01T16:00:00Z"));
    expect(parseLocalDate("2026-02-30")).toBeNaN();
    expect(parseLocalDate("bad")).toBeNaN();
  });

  it("counts a daylight-saving day as one day", () => {
    process.env.TZ = "America/New_York";
    try {
      // 2026-11-01 lasts 25 hours in New York.
      const day = parseLocalDate("2026-11-01");
      expect(addDays(day, 1) - day).toBe(25 * 3600000);
      expect(daysBetween(day, addDays(day, 3))).toBe(3);
      expect(trendBuckets(day, addDays(day, 3)).buckets.map((b) => localDate(b.start))).toEqual([
        "2026-11-01",
        "2026-11-02",
        "2026-11-03",
      ]);
    } finally {
      process.env.TZ = "Asia/Taipei";
    }
  });

  it("ranges and buckets Stats by local midnight", () => {
    const now = z("2026-11-02T20:00:00Z"); // 2026-11-03 04:00 in Taipei
    const week = dateRange(new URLSearchParams("days=7"), now);
    expect(localDateTime(week.start)).toBe("2026-10-28 00:00");
    expect(localDateTime(week.end)).toBe("2026-11-04 00:00");
    const custom = dateRange(new URLSearchParams("start=2026-11-01&end=2026-11-02"), now);
    expect(custom).toEqual({ start: z("2026-10-31T16:00:00Z"), end: z("2026-11-02T16:00:00Z") });
    expect(dateRange(new URLSearchParams("start=2026-11-01&end=2026-11-04"), now).error).toBeTruthy();
    // Before and after 16:00Z on 2026-10-31: two Taipei days, one UTC day.
    const days = dailyCompletions(
      [row(z("2026-10-31T15:59:00Z")), row(z("2026-10-31T16:00:00Z")), row(z("2026-11-02T15:59:00Z"))],
      custom.start,
      2,
      1,
      () => 0,
    );
    expect(days.map((d) => [localDate(d.start), d.counts[0]])).toEqual([
      ["2026-11-01", 1],
      ["2026-11-02", 1],
    ]);
  });

  it("ticks and labels Node charts on local clock times", () => {
    const from = z("2026-11-01T16:00:00Z") / 1000; // Taipei midnight
    const week = timeTicks(from + 3600, from + 7 * 86400);
    expect(week.map((t) => timeLabel(t, 7 * 86400))[0]).toBe("11-03");
    expect(week.every((t) => localDateTime(t * 1000).endsWith("00:00"))).toBe(true);
    const six = timeTicks(from + 600, from + 6 * 3600);
    expect(six.map((t) => timeLabel(t, 6 * 3600))).toEqual(["01:00", "02:00", "03:00", "04:00", "05:00"]);
    expect(stamp(from)).toBe("2026-11-02 00:00");
  });

  it("asks the server for Cost in the viewer's zone and labels its buckets locally", () => {
    const range = { start: z("2026-10-31T16:00:00Z"), end: z("2026-11-02T16:00:00Z") };
    expect(costPath(range, 1, undefined, "Asia/Taipei")).toBe(
      "/api/stats/cost?since=2026-10-31T16%3A00%3A00Z&until=2026-11-02T16%3A00%3A00Z&step_days=1&tz=Asia%2FTaipei",
    );
    const bucket = (start: string) => ({
      start: z(start) / 1000,
      end: z(start) / 1000 + 86400,
      runs: 0,
      known_runs: 0,
      unknown_runs: 0,
      cost: 0,
      input: 0,
      output: 0,
      thinking: 0,
      cache_read: 0,
      cache_write: 0,
      splits: {},
      per_run: {},
      per_task: { tasks: 0, cost: 0, unknown_runs: 0, unknown_tasks: 0, splits: {} },
    });
    const series: CostSeries = {
      step_days: 1,
      first_known: null,
      buckets: [bucket("2026-10-31T16:00:00Z"), bucket("2026-11-01T16:00:00Z")],
    };
    expect(splitBars(series, "label").buckets.map((b) => b.label)).toEqual(["11-01", "11-02"]);
  });
});
