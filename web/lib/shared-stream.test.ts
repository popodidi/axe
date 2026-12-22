import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  BEAT_MS,
  HELLO_MS,
  LEASE_MS,
  REOPEN_MS,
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
    const tab = { visible, changes: 0, topics: [] as string[][], status: [] as StreamStatus[], stop: () => {} };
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
        const change: ((e: { data?: unknown }) => void)[] = [];
        const s = {
          readyState: 0,
          onopen: null as (() => void) | null,
          onerror: null as (() => void) | null,
          closed: false,
          addEventListener: (_: "change", f: (e: { data?: unknown }) => void) => void change.push(f),
          close: () => (s.closed = true),
          /** `topics`: what a change names; without them, as a server that names none. */
          fire: (t: string, topics?: string[]) =>
            t === "open"
              ? s.onopen?.()
              : t === "error"
                ? s.onerror?.()
                : change.forEach((f) => f({ data: JSON.stringify({ seq: 1, topics }) })),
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
      (topics) => {
        tab.changes++;
        tab.topics.push(topics);
      },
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

  test("a stream closed by an HTTP error is opened again, and the tabs see it live", async () => {
    const b = browser();
    const a = b.tab("a");
    await settle(HELLO_MS + 10);
    const c = b.tab("c");
    b.open()[0].fire("open");
    await settle(BEAT_MS * 2);
    // A proxy answers 503: EventSource closes and does not retry by itself.
    const first = b.open()[0];
    first.readyState = 2;
    first.fire("error");
    await settle(0);
    expect([a.status.at(-1), c.status.at(-1)]).toEqual(["reconnecting", "reconnecting"]);
    await settle(REOPEN_MS);
    expect(first.closed).toBe(true);
    expect(b.open().length).toBe(1);
    expect(b.open()[0]).not.toBe(first);
    // It stays "reconnecting" until the new stream opens.
    expect(a.status.at(-1)).toBe("reconnecting");
    b.open()[0].fire("open");
    await settle(BEAT_MS * 2);
    expect([a.status.at(-1), c.status.at(-1)]).toEqual(["live", "live"]);
  });

  test("a network error leaves the retry to EventSource", async () => {
    const b = browser();
    b.tab("a");
    await settle(HELLO_MS + 10);
    const s = b.open()[0];
    s.fire("open");
    s.fire("error");
    await settle(REOPEN_MS * 2);
    expect(b.sources.length).toBe(1);
    expect(s.closed).toBe(false);
  });

  test("a stream that opens again after an error reloads every tab once", async () => {
    const b = browser();
    const a = b.tab("a");
    await settle(HELLO_MS + 10);
    const c = b.tab("c");
    const s = b.open()[0];
    s.fire("open");
    await settle(BEAT_MS * 2);
    // The first open is not a catch-up.
    expect([a.changes, c.changes]).toEqual([0, 0]);
    s.fire("error");
    s.fire("open");
    await settle(0);
    expect([a.changes, c.changes]).toEqual([1, 1]);
    // Neither is a later open with no error in between.
    s.fire("open");
    await settle(0);
    expect([a.changes, c.changes]).toEqual([1, 1]);
  });
});
