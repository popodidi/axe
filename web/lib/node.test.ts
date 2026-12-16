import { describe, expect, it } from "vitest";
import {
  sparkPaths,
  age,
  coreCount,
  cores,
  cpuCores,
  cpuTop,
  currentCores,
  diskTopGib,
  diskUsedBytes,
  diskUsedPercent,
  gib,
  niceMax,
  netSeries,
  nodePath,
  nodeRange,
  pct,
  runNames,
  segments,
  stackRuns,
  stale,
  timeLabel,
  timeTicks,
  type NodePoint,
  type NodeSample,
  type NodeSeries,
} from "./node";

const point = (t: number, runs: Partial<Record<"task" | "bot" | "service" | "scheduled", number>> = {}): NodePoint => ({
  t,
  n: 1,
  cpu_avg: 10,
  cpu_max: 20,
  mem_used_avg: 1,
  mem_used_max: 1,
  mem_total: 2,
  load1_avg: 0.5,
  load1_max: 0.5,
  disk_free_min: 1,
  task_avg: runs.task ?? 0,
  task_max: runs.task ?? 0,
  bot_avg: runs.bot ?? 0,
  bot_max: runs.bot ?? 0,
  service_avg: runs.service ?? 0,
  service_max: runs.service ?? 0,
  scheduled_avg: runs.scheduled ?? 0,
  scheduled_max: runs.scheduled ?? 0,
  net_rx_avg: null,
  net_rx_max: null,
  net_tx_avg: null,
  net_tx_max: null,
});

describe("node view model", () => {
  it("reads the range from the URL, 6h by default", () => {
    expect(nodeRange(new URLSearchParams("range=30d"))).toBe("30d");
    expect(nodeRange(new URLSearchParams("range=14d"))).toBe("14d");
    expect(nodeRange(new URLSearchParams("range=2h"))).toBe("6h");
    expect(nodeRange(new URLSearchParams())).toBe("6h");
    expect(nodePath("1h")).toBe("/api/node/metrics?range=1h");
    expect(nodePath("6h", "gpu box")).toBe("/api/node/metrics?range=6h&node=gpu%20box");
  });

  it("splits lines at outages, not at one empty bucket", () => {
    const pts = [0, 15, 30, 90, 105, 135].map((t) => ({ t }));
    expect(segments(pts, 15)).toEqual([[0, 1, 2], [3, 4, 5]]);
    expect(segments([], 15)).toEqual([]);
  });

  it("stacks run kinds bottom first: task, bot, service, scheduled", () => {
    expect(stackRuns([point(0, { task: 2, bot: 1, service: 3 })])).toEqual([[2, 3, 6, 6]]);
  });

  it("lists names largest first", () => {
    expect(runNames({ b: 1, a: 1, c: 3, z: 0 })).toEqual([
      ["c", 3],
      ["a", 1],
      ["b", 1],
    ]);
  });

  it("marks a sample older than three intervals stale", () => {
    const s = { now: 1000, sample_seconds: 15, current: { at: 950 } } as NodeSeries;
    expect(stale(s)).toBe(false);
    expect(stale({ ...s, current: { ...s.current!, at: 900 } })).toBe(true);
    expect(stale({ ...s, current: null })).toBe(true);
  });

  it("charts network received and sent, or nothing from a node without it", () => {
    const pts = [
      { ...point(0), net_rx_avg: 100, net_rx_max: 300, net_tx_avg: 10, net_tx_max: 20 },
      point(15),
    ];
    const s = { points: pts, current: { net_rx_bytes_per_second: null } } as unknown as NodeSeries;
    const net = netSeries(s, true)!;
    expect(net.map((x) => [x.label, x.slot])).toEqual([["Received", 0], ["Sent", 2]]);
    expect(net[0].values).toEqual([100, null]);
    expect(net[0].peaks).toEqual([300, null]);
    expect(net[1].values).toEqual([10, null]);
    expect(netSeries(s, false)![1].peaks).toBeUndefined();
    // Nothing in the range, but the newest sample has it: an empty chart.
    const fresh = { points: [point(0)], current: { net_rx_bytes_per_second: 5 } } as unknown as NodeSeries;
    expect(netSeries(fresh, false)![0].values).toEqual([null]);
    // An older node: no chart.
    expect(netSeries({ points: [point(0)], current: {} } as unknown as NodeSeries, false)).toBeNull();
  });

  it("reads disk used as a percent of the total", () => {
    expect(diskUsedPercent(120, 480)).toBe(75);
    expect(diskUsedPercent(0, 480)).toBe(100);
    expect(diskUsedPercent(500, 480)).toBe(0);
    expect(diskUsedPercent(null, 480)).toBeNull();
    expect(diskUsedPercent(120, null)).toBeNull();
    expect(diskUsedPercent(120, 0)).toBeNull();
  });

  it("disk used in bytes and its GiB axis top", () => {
    expect(diskUsedBytes(120, 480)).toBe(360);
    expect(diskUsedBytes(500, 480)).toBe(0);
    expect(diskUsedBytes(null, 480)).toBeNull();
    expect(diskUsedBytes(120, 0)).toBeNull();
    const G = 2 ** 30;
    expect(diskTopGib(500 * G)).toBe(600);
    expect(diskTopGib(30 * G)).toBe(40);
    expect(diskTopGib(100 * G)).toBe(120);
    expect(diskTopGib(1 * G)).toBe(2);
    for (const t of [8, 30, 64, 100, 250, 500, 1000, 2000]) {
      const top = diskTopGib(t * G);
      expect(top).toBeGreaterThanOrEqual(t * 1.05);
      expect(Number.isInteger(top / 2)).toBe(true);
    }
  });

  it("formats values and ages", () => {
    expect(gib(1.5 * 2 ** 30)).toBe("1.5 GiB");
    expect(gib(null)).toBe("–");
    expect(pct(4.25)).toBe("4.3%");
    expect(pct(42.4)).toBe("42%");
    expect(age(59)).toBe("59s");
    expect(age(3 * 3600 + 5)).toBe("3h");
  });

  it("shows CPU in cores of the capacity", () => {
    expect(cores(1.26)).toBe("1.3 cores");
    expect(cores(1)).toBe("1.0 core");
    expect(cores(null)).toBe("–");
    expect(coreCount(8)).toBe("8");
    expect(coreCount(2.5)).toBe("2.5");
    expect(cpuCores(25, 8)).toBe(2);
    expect(cpuCores(25, null)).toBeNull();
    expect(cpuCores(null, 8)).toBeNull();
    // Whole-core midline above two cores.
    expect(cpuTop(8)).toBe(10);
    expect(cpuTop(10)).toBe(12);
    expect(cpuTop(0.5)).toBe(1);
    const s = { cpu_percent: 50, cpu_cores: 4, cpu_used_cores: null } as NodeSample;
    expect(currentCores(s)).toBe(2);
    expect(currentCores({ ...s, cpu_used_cores: 1.5 })).toBe(1.5);
    // A sample from an older node has no capacity.
    expect(currentCores({ cpu_percent: 50 } as NodeSample)).toBeNull();
  });

  it("picks clock ticks within a day and dates beyond", () => {
    const day = 1_800_000_000 - (1_800_000_000 % 86400);
    const hour = timeTicks(day, day + 3600);
    expect(hour.length).toBeGreaterThanOrEqual(2);
    expect(hour.length).toBeLessThanOrEqual(7);
    expect(timeLabel(day + 3600, 3600)).toBe("01:00");
    const month = timeTicks(day, day + 30 * 86400);
    expect(month.length).toBeLessThanOrEqual(7);
    expect(timeLabel(day, 30 * 86400)).toMatch(/^\d\d-\d\d$/);
  });

  it("rounds axis maxima up to 1, 2 or 5 times a power of ten", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(3)).toBe(5);
    expect(niceMax(12)).toBe(20);
    expect(niceMax(17 * 2 ** 30)).toBeGreaterThanOrEqual(17 * 2 ** 30);
  });
});

describe("sparkline paths (task 3724)", () => {
  it("scales values to the box, breaks at gaps and closes each run", () => {
    const { line, area } = sparkPaths([0, 50, null, 100, 100], 100, 100, 24);
    expect(line).toBe("M0 24L25 12M75 0L100 0");
    expect(area).toBe("M0 24L0 24L25 12L25 24ZM75 24L75 0L100 0L100 24Z");
  });
  it("draws nothing with no values or no capacity", () => {
    expect(sparkPaths([], 100)).toEqual({ line: "", area: "" });
    expect(sparkPaths([1, 2], 0)).toEqual({ line: "", area: "" });
  });
  it("clamps past capacity and shows a lone point", () => {
    expect(sparkPaths([null, 200, null], 100, 100, 24).line).toBe("M25 0L50 0");
  });
});
