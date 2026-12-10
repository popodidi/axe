import { describe, expect, it } from "vitest";
import {
  byteAxis,
  bytesPerSecond,
  requestAxis,
  stackMax,
  openAverage,
  partialNote,
  perSecond,
  rateSeries,
  stepText,
  trafficSeries,
  tunnelStatsPath,
  type TunnelStats,
} from "./node-tunnels";

const stats = (over: Partial<TunnelStats> = {}): TunnelStats => ({
  range: "6h",
  step_seconds: 60,
  from: 0,
  to: 180,
  now: 170,
  points: [
    { t: 0, open: 1, open_seconds: 30, requests: 6, bytes_in: 600, bytes_out: 6000 },
    { t: 60, open: 2, open_seconds: 120, requests: 0, bytes_in: 0, bytes_out: 0 },
    { t: 120, open: 3, open_seconds: 100, requests: 12, bytes_in: 120, bytes_out: 61440 },
  ],
  tunnels: [
    { id: "aaa", name: "web", requests: [6, 0, 6], bytes_in: [600, 0, 60], bytes_out: [6000, 0, 30720] },
    { id: "bbb", name: null, requests: [0, 0, 3], bytes_in: [0, 0, 30], bytes_out: [0, 0, 15360] },
  ],
  complete_since: null,
  requests_kept: 1000,
  ...over,
});

describe("node tunnels", () => {
  it("asks for the page's range", () => {
    expect(tunnelStatsPath("7d")).toBe("/api/node/tunnels?range=7d");
  });

  it("stacks the busiest tunnels by name or id, then Other, per second", () => {
    const s = rateSeries(stats(), "requests");
    expect(s.map((x) => x.label)).toEqual(["web", "bbb", "Other"]);
    expect(s.map((x) => x.slot)).toEqual([0, 2, 1]);
    expect(s[0].values).toEqual([0.1, 0, 0.1]);
    expect(s[2].values).toEqual([0, 0, 0.05]);
    // The layers add up to the total.
    const sum = s[0].values.map((_, i) => s.reduce((a, x) => a + x.values[i], 0));
    expect(sum).toEqual(stats().points.map((p) => p.requests / 60));
  });

  it("leaves Other out when the named tunnels are all of it", () => {
    const s = rateSeries(stats(), "bytes_out");
    expect(s.map((x) => x.label)).toEqual(["web", "bbb", "Other"]);
    const all = stats({
      points: stats().points.map((p) => ({ ...p, bytes_in: [600, 0, 90][p.t / 60] })),
    });
    expect(rateSeries(all, "bytes_in").map((x) => x.label)).toEqual(["web", "bbb"]);
  });

  it("draws one zero series when nothing used a tunnel", () => {
    const quiet = stats({
      tunnels: [],
      points: stats().points.map((p) => ({ ...p, requests: 0, bytes_in: 0, bytes_out: 0 })),
    });
    expect(rateSeries(quiet, "requests")).toEqual([{ label: "All tunnels", slot: 0, values: [0, 0, 0] }]);
  });

  it("formats rates", () => {
    expect(perSecond(0)).toBe("0");
    expect(perSecond(0.03125)).toBe("0.031");
    expect(perSecond(4.25)).toBe("4.3");
    expect(perSecond(12)).toBe("12");
    expect(perSecond(12.34)).toBe("12.3");
    expect(perSecond(345.6)).toBe("346");
    expect(bytesPerSecond(0)).toBe("0 B/s");
    expect(bytesPerSecond(0.5)).toBe("0.5 B/s");
    expect(bytesPerSecond(512)).toBe("512 B/s");
    expect(bytesPerSecond(1536)).toBe("1.5 KiB/s");
    expect(bytesPerSecond(20 * 2 ** 20)).toBe("20 MiB/s");
    expect(stepText(15)).toBe("15 s");
    expect(stepText(1800)).toBe("30 min");
    expect(stepText(7200)).toBe("2 h");
  });

  it("averages open tunnels over each step's elapsed seconds", () => {
    // The last step (120-180) is 50 s in at now=170.
    expect([...openAverage(stats()).entries()]).toEqual([
      [0, 0.5],
      [60, 2],
      [120, 2],
    ]);
  });

  it("stacks ingress and egress per second", () => {
    const s = trafficSeries(stats());
    expect(s.map((x) => [x.label, x.slot])).toEqual([["Ingress", 0], ["Egress", 2]]);
    expect(s[0].values).toEqual([10, 0, 2]);
    expect(s[1].values).toEqual([100, 0, 1024]);
    expect(stackMax(s)).toBe(1026);
  });

  it("says when requests and bytes are partial", () => {
    expect(partialNote(stats())).toBeNull();
    expect(partialNote(stats({ complete_since: 90 }))).toBe(
      "Requests and bytes before 1970-01-01 00:01 are partial: each tunnel keeps its latest 1000 requests.",
    );
  });

  it("sizes axes in one unit with nice tops", () => {
    const kib = byteAxis(12000);
    expect(kib.label).toBe("KiB/s");
    expect(kib.top).toBe(20 * 1024);
    expect([0, kib.top / 2, kib.top].map(kib.tick)).toEqual(["0", "10", "20"]);
    const b = byteAxis(400);
    expect([b.label, b.top, b.tick(250)]).toEqual(["B/s", 500, "250"]);
    expect(byteAxis(0)).toMatchObject({ label: "B/s", top: 1 });
    expect(requestAxis(0.7)).toMatchObject({ label: "Req/s", top: 1 });
    // Sparse use reads per minute or per hour, with short ticks.
    const perMin = requestAxis(11 / 1800);
    expect([perMin.label, perMin.top * 60, perMin.tick(perMin.top / 2)]).toEqual(["Req/min", 0.5, "0.25"]);
    expect(perMin.format(1 / 60)).toBe("1/min");
    const perHour = requestAxis(1 / 7200);
    expect([perHour.label, perHour.tick(perHour.top)]).toEqual(["Req/h", "0.5"]);
    expect(requestAxis(0).label).toBe("Req/h");
    expect(byteAxis(1536).format(1536)).toBe("1.5 KiB/s");
    expect(stackMax(rateSeries(stats(), "requests"))).toBeCloseTo(0.2);
    expect(stackMax([])).toBe(0);
  });
});
