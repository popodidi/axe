import { describe, expect, it, vi } from "vitest";
import { AxeDataHub } from "./hub";
import type { AxeTransport, HubClock } from "./types";

function fakeClock(start = 1_000_000): HubClock & { advance(ms: number): void } {
  let now = start;
  let seq = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = seq++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

function makeTransport(overrides: Partial<AxeTransport> = {}): AxeTransport {
  return {
    listChats: async () => ({ ok: true, value: [] }),
    pageChats: async () => ({ ok: true, value: { chats: [], next: null } }),
    listMessages: async () => ({ ok: true, value: [] }),
    resolveRefs: async () => ({ ok: true, value: [] }),
    sendMessage: async () => ({ ok: false, status: 500, error: "unused" }),
    editMessage: async () => ({ ok: false, status: 500, error: "unused" }),
    pressButton: async () => ({ ok: false, status: 500, error: "unused" }),
    openThread: async () => ({ ok: false, status: 500, error: "unused" }),
    pairChat: async () => ({ ok: false, status: 500, error: "unused" }),
    markRead: async () => ({ ok: true, value: null }),
    ...overrides,
  };
}

describe("AxeDataHub canvas primitive views", () => {
  it("deduplicates concurrent subscribers on the same doc/task/blob view and invalidates on topics_changed", async () => {
    const clock = fakeClock();
    let docCalls = 0;
    let taskCalls = 0;
    const getDoc = vi.fn(async (path: string) => {
      docCalls++;
      return {
        ok: true as const,
        value: { path, version: `v${docCalls}`, kind: "file", content: `# Doc ${docCalls}` },
      };
    });
    const getTask = vi.fn(async (taskId: number) => {
      taskCalls++;
      return {
        ok: true as const,
        value: {
          id: taskId,
          title: `Task ${taskId} rev ${taskCalls}`,
          detail: "Spec",
          state: "in_progress",
          agent: null,
          claimed_by: null,
          runs: taskCalls,
          created_at: "2026-12-18T00:00:00Z",
          updated_at: "2026-12-18T00:00:00Z",
          not_before: null,
          status: "running",
          waiting_on: [],
          deps: { blocked_by: [], blocks: [] },
          owner: "bot:cos",
          repos: [],
          labels: [],
        },
      };
    });

    const hub = new AxeDataHub({
      transport: makeTransport({ getDoc, getTask }),
      clock,
      coalesceMs: 0,
      lingerMs: 1000,
    });

    const docSnaps1: string[] = [];
    const docSnaps2: string[] = [];
    const sub1 = hub.subscribe({ kind: "doc.detail", path: "guides/a.md" }, (s) => {
      if (s.doc) docSnaps1.push(s.doc.version);
    });
    const sub2 = hub.subscribe({ kind: "doc.detail", path: "guides/a.md" }, (s) => {
      if (s.doc) docSnaps2.push(s.doc.version);
    });
    const subTask = hub.subscribe({ kind: "task.detail", taskId: 42 }, () => {});

    await Promise.resolve();
    await Promise.resolve();

    // Two subscribers on the same doc share ONE transport fetch.
    expect(getDoc).toHaveBeenCalledTimes(1);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(docSnaps1).toEqual(["v1"]);
    expect(docSnaps2).toEqual(["v1"]);

    // Topic invalidation refreshes only matching subscribed views.
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["docs"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(getDoc).toHaveBeenCalledTimes(2);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(docSnaps1).toEqual(["v1", "v2"]);
    expect(docSnaps2).toEqual(["v1", "v2"]);

    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["tasks"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(getTask).toHaveBeenCalledTimes(2);

    // Unsubscribing releases refs and allows LRU eviction after lingerMs.
    sub1.unsubscribe();
    sub2.unsubscribe();
    subTask.unsubscribe();
    expect(hub.subscriptionCount).toBe(0);
    clock.advance(1500);

    // Subsequent subscribe re-fetches cleanly.
    const sub3 = hub.subscribe({ kind: "doc.detail", path: "guides/a.md" }, () => {});
    await Promise.resolve();
    expect(getDoc).toHaveBeenCalledTimes(3);
    sub3.unsubscribe();
  });
});
