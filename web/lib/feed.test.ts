import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Feed } from "./feed";
import { PACE_MS, paceFor, SAMPLES_PACE_MS, type Topics, WINDOW_PACE_MS } from "./topics";

// Rule R4 (docs/user/guides/development.md): a live read follows its topics
// and no other, at most once a second.
describe("Feed", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const reader = (feed: Feed, topics: Topics) => {
    const read = vi.fn();
    return { read, stop: feed.subscribe(() => topics, read) };
  };

  test("reads on its own topics only, and on a change that names none", () => {
    const feed = new Feed();
    const { read } = reader(feed, ["tasks", "bot"]);
    vi.advanceTimersByTime(PACE_MS);
    feed.changed(["docs", "bots", "node_samples"]);
    vi.advanceTimersByTime(60_000);
    expect(read).not.toHaveBeenCalled();
    for (const topic of ["tasks", "bot:7", "*"]) {
      read.mockClear();
      feed.changed([topic]);
      expect(read).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(PACE_MS);
      expect(read).toHaveBeenCalledTimes(1);
    }
  });

  test("reads at most once a second under steady changes, and once more after the last", () => {
    const feed = new Feed();
    const { read, stop } = reader(feed, ["tasks"]);
    for (let i = 0; i < 100; i++) {
      feed.changed(["tasks"]);
      vi.advanceTimersByTime(100);
    }
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(9);
    expect(read.mock.calls.length).toBeLessThanOrEqual(10);
    const before = read.mock.calls.length;
    feed.changed(["tasks"]);
    vi.advanceTimersByTime(60_000);
    expect(read.mock.calls.length - before).toBeLessThanOrEqual(1);
    feed.changed(["tasks"]);
    stop();
    read.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(read).not.toHaveBeenCalled();
  });

  test("a chart follows samples at their pace, whatever the number of nodes", () => {
    expect(paceFor(["node", "node_samples"], ["node_samples"])).toBe(SAMPLES_PACE_MS);
    expect(paceFor(["node", "node_samples"], ["node", "node_samples"])).toBe(PACE_MS);
    expect(paceFor(["tasks", "window"], ["node_samples"])).toBe(WINDOW_PACE_MS);
    expect(paceFor(["*"], ["tasks"])).toBeNull();
  });

  test("refresh reads at once", () => {
    const feed = new Feed();
    const { read } = reader(feed, ["*"]);
    feed.refresh();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
