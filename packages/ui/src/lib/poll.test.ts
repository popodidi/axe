import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { poll, POLL_FLOOR_MS } from "./poll";

describe("poll", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("reads only while the feed is down", () => {
    let up = true;
    const read = vi.fn();
    const stop = poll({ up: () => up, read });
    vi.advanceTimersByTime(10 * POLL_FLOOR_MS);
    expect(read).not.toHaveBeenCalled();
    up = false;
    vi.advanceTimersByTime(2 * POLL_FLOOR_MS);
    expect(read).toHaveBeenCalledTimes(2);
    up = true;
    vi.advanceTimersByTime(10 * POLL_FLOOR_MS);
    expect(read).toHaveBeenCalledTimes(2);
    up = false;
    stop();
    vi.advanceTimersByTime(10 * POLL_FLOOR_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("never reads more often than the floor, whatever it is asked", () => {
    const read = vi.fn();
    const stop = poll({ up: () => false, read, every: 1000 });
    vi.advanceTimersByTime(60_000);
    expect(read).toHaveBeenCalledTimes(60_000 / POLL_FLOOR_MS);
    stop();
  });
});
