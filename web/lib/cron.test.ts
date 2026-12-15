import { describe, expect, it } from "vitest";
import { nextRuns, parseCron, runLabel } from "./cron";

const at = (iso: string) => Date.parse(iso) / 1000;
const iso = (s: number[]) => s.map((t) => new Date(t * 1000).toISOString().slice(0, 16));

describe("routine cron preview", () => {
  it("parses the server's numeric five-field syntax only", () => {
    expect(parseCron("0 9 * * 1-5")).not.toBeNull();
    expect(parseCron("*/15 0-6,22 1 */2 0")).not.toBeNull();
    expect(parseCron("0 9 * * MON")).toBeNull();
    expect(parseCron("0 9 * *")).toBeNull();
    expect(parseCron("60 9 * * *")).toBeNull();
    expect(parseCron("0 9 0 * *")).toBeNull();
  });
  it("lists weekday runs in the routine's zone after the server's next_at", () => {
    // Asia/Taipei is UTC+8: 09:00 local is 01:00Z. Fri 2026-12-18 first.
    const first = at("2026-12-18T01:00:00Z");
    expect(iso(nextRuns("0 9 * * 1-5", "Asia/Taipei", first, 4))).toEqual([
      "2026-12-18T01:00",
      "2026-12-21T01:00",
      "2026-12-22T01:00",
      "2026-12-23T01:00",
    ]);
    expect(runLabel(first, "Asia/Taipei")).toEqual({ day: "Fri 18 Dec", time: "09:00" });
  });
  it("steps minutes and hours", () => {
    const first = at("2026-12-14T10:45:00Z");
    expect(iso(nextRuns("*/15 10-11 * * *", "UTC", first, 4))).toEqual([
      "2026-12-14T10:45",
      "2026-12-14T11:00",
      "2026-12-14T11:15",
      "2026-12-14T11:30",
    ]);
  });
  it("matches day of month or day of week when both are set, Sunday as 7", () => {
    // 2027-01-01 is a Friday; Sundays are the 3rd and 10th.
    const first = at("2027-01-01T00:00:00Z");
    expect(iso(nextRuns("0 0 1 * 7", "UTC", first, 4))).toEqual([
      "2027-01-01T00:00",
      "2027-01-03T00:00",
      "2027-01-10T00:00",
      "2027-01-17T00:00",
    ]);
  });
  it("keeps the wall-clock time across a DST change", () => {
    // New York leaves DST on 2026-11-01: 09:00 local moves from 13:00Z to 14:00Z.
    const first = at("2026-10-31T13:00:00Z");
    expect(iso(nextRuns("0 9 * * *", "America/New_York", first, 3))).toEqual([
      "2026-10-31T13:00",
      "2026-11-01T14:00",
      "2026-11-02T14:00",
    ]);
  });
  it("returns only the server's time for what it cannot expand", () => {
    expect(nextRuns("bad", "UTC", 100, 4)).toEqual([100]);
    expect(nextRuns("0 0 * * *", "Not/AZone", 100, 4)).toEqual([100]);
  });
});
