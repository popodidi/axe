import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  BEAT_MS,
  HELLO_MS,
  LEASE_MS,
  shareStream,
  type Channel,
  type Env,
  type Source,
  type StreamStatus,
} from "./shared-stream";

// Tabs of one browser: a BroadcastChannel hub and the EventSources they open.
function browser() {
  const channels = new Set<Channel>();
  const sources: (Source & { closed: boolean; fire: (t: string) => void })[] = [];
  function tab(id: string, visible = true) {
    const listeners: (() => void)[] = [];
    let mine: Channel | null = null;
    const tab = { visible, changes: 0, status: [] as StreamStatus[], stop: () => {} };
    const env: Env = {
      id,
      channel: () => {
        const c: Channel = {
          onmessage: null,
          postMessage: (m) =>
            channels.has(c) &&
            channels.forEach((o) => o !== c && queueMicrotask(() => o.onmessage?.({ data: m }))),
          close: () => channels.delete(c),
        };
        channels.add(c);
        mine = c;
        return c;
      },
      source: () => {
        const change: (() => void)[] = [];
        const s = {
          onopen: null as (() => void) | null,
          onerror: null as (() => void) | null,
          closed: false,
          addEventListener: (_: "change", f: () => void) => change.push(f),
          close: () => (s.closed = true),
          fire: (t: string) =>
            t === "open" ? s.onopen?.() : t === "error" ? s.onerror?.() : change.forEach((f) => f()),
        };
        sources.push(s);
        return s;
      },
      visible: () => tab.visible,
      onVisibility: (f) => {
        listeners.push(f);
        return () => {};
      },
    };
    tab.stop = shareStream(
      "/api/stream",
      () => tab.changes++,
      (s) => tab.status.push(s),
      env,
    );
    return Object.assign(tab, {
      /** The tab dies at once: no bye, no more beats. */
      crash() {
        if (mine) channels.delete(mine);
        sources.forEach((s) => (s.closed = true));
      },
      show(v: boolean) {
        tab.visible = v;
        listeners.forEach((f) => f());
      },
    });
  }
  const open = () => sources.filter((s) => !s.closed);
  return { tab, sources, open };
}

const settle = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("shareStream", () => {
  test("seven visible tabs hold one stream and all follow its changes", async () => {
    const b = browser();
    const tabs = [b.tab("a")];
    await settle(HELLO_MS + 10);
    b.open()[0].fire("open");
    for (const id of ["b", "c", "d", "e", "f", "g"]) tabs.push(b.tab(id));
    await settle(LEASE_MS * 2);
    expect(b.sources.length).toBe(1);
    expect(b.open().length).toBe(1);
    tabs.forEach((t) => expect(t.status.at(-1)).toBe("live"));
    b.open()[0].fire("change");
    await settle(0);
    tabs.forEach((t) => expect(t.changes).toBe(1));
  });

  test("a hidden tab drops the stream, another visible tab takes it over", async () => {
    const b = browser();
    const a = b.tab("a");
    await settle(HELLO_MS + 10);
    const c = b.tab("c");
    await settle(BEAT_MS * 2);
    expect(b.open().length).toBe(1);
    a.show(false);
    expect(b.open().length).toBe(0);
    expect(a.status.at(-1)).toBe("hidden");
    await settle(HELLO_MS + 10);
    expect(b.open().length).toBe(1);
    b.open()[0].fire("open");
    b.open()[0].fire("change");
    await settle(0);
    // The hidden tab does not reload; it catches up once when shown.
    expect([a.changes, c.changes]).toEqual([0, 1]);
    a.show(true);
    expect(a.changes).toBe(1);
    await settle(LEASE_MS * 2);
    expect(b.open().length).toBe(1);
    expect(a.status.at(-1)).toBe("live");
  });

  test("no visible tab, no stream", async () => {
    const b = browser();
    const a = b.tab("a", false);
    b.tab("b", false);
    await settle(LEASE_MS * 2);
    expect(b.sources.length).toBe(0);
    expect(a.status).toEqual(["hidden"]);
  });

  test("a leader that vanishes without a word is replaced after the lease", async () => {
    const b = browser();
    const a = b.tab("a");
    await settle(HELLO_MS + 10);
    b.tab("c");
    await settle(BEAT_MS * 2);
    expect(b.sources.length).toBe(1);
    a.crash();
    await settle(LEASE_MS - BEAT_MS);
    expect(b.open().length).toBe(0);
    await settle(BEAT_MS * 2);
    expect(b.open().length).toBe(1);
  });

  test("of two tabs that lead at once, one keeps the stream", async () => {
    const b = browser();
    b.tab("b");
    b.tab("a");
    await settle(LEASE_MS * 2);
    expect(b.open().length).toBe(1);
  });

  test("an error reports reconnecting to every tab", async () => {
    const b = browser();
    const a = b.tab("a");
    await settle(HELLO_MS + 10);
    const c = b.tab("c");
    b.open()[0].fire("open");
    await settle(BEAT_MS * 2);
    b.open()[0].fire("error");
    await settle(0);
    expect([a.status.at(-1), c.status.at(-1)]).toEqual(["reconnecting", "reconnecting"]);
  });
});
