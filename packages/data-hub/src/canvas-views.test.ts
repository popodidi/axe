import { describe, expect, it, vi } from "vitest";
import { applyViewPatch, computePatch, viewKey } from "./diff";
import { AxeDataHub } from "./hub";
import type { AxeTransport, HubClock, RunKey } from "./types";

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

/** Lets every pending reply land. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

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

  it("lists docs under a prefix (docs.list), refreshes on the docs topic, and reports transport errors", async () => {
    const clock = fakeClock();
    let listing = [
      { path: "widgets/ops-pulse/manifest.json", size: 512, version: "c1", updated_at: "2026-12-21T00:00:00Z" },
    ];
    const listDocs = vi.fn(async (prefix: string) => {
      expect(prefix).toBe("widgets");
      return { ok: true as const, value: listing.map((d) => ({ ...d })) };
    });
    const hub = new AxeDataHub({ transport: makeTransport({ listDocs }), clock, coalesceMs: 0, lingerMs: 1000 });

    const seen: string[][] = [];
    const sub1 = hub.subscribe({ kind: "docs.list", prefix: "widgets" }, (s) => {
      if (s.status === "ready") seen.push(s.docs.map((d) => d.path));
    });
    const sub2 = hub.subscribe({ kind: "docs.list", prefix: "widgets" }, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([["widgets/ops-pulse/manifest.json"]]);
    expect(hub.snapshot({ kind: "docs.list", prefix: "widgets" })).toMatchObject({
      kind: "docs.list",
      prefix: "widgets",
      status: "ready",
      error: null,
    });

    // A removal lands as a docs topic change: the listing is fetched again.
    listing = [];
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["docs"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)).toEqual([]);

    // Other topics leave it alone.
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["tasks"] });
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(2);
    sub1.unsubscribe();
    sub2.unsubscribe();

    // A change while nobody watches (the view lingers in the cache) is not
    // missed: the next subscriber fetches again instead of reading it as fresh.
    const again = hub.subscribe({ kind: "docs.list", prefix: "widgets" }, () => {});
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(2);
    again.unsubscribe();
    listing = [{ path: "widgets/new/manifest.json", size: 1, version: "c2", updated_at: "2026-12-21T01:00:00Z" }];
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["docs"] });
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(2);
    const later: string[][] = [];
    const sub3 = hub.subscribe({ kind: "docs.list", prefix: "widgets" }, (s) => {
      if (s.status === "ready") later.push(s.docs.map((d) => d.path));
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(listDocs).toHaveBeenCalledTimes(3);
    expect(later.at(-1)).toEqual(["widgets/new/manifest.json"]);
    sub3.unsubscribe();

    const failing = new AxeDataHub({
      transport: makeTransport({ listDocs: async () => ({ ok: false as const, status: 403, error: "forbidden" }) }),
      clock,
      coalesceMs: 0,
    });
    let last: { status: string; error: string | null } | null = null;
    failing.subscribe({ kind: "docs.list", prefix: "widgets" }, (s) => {
      last = { status: s.status, error: s.error };
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(last).toEqual({ status: "error", error: "forbidden" });

    const unsupported = new AxeDataHub({ transport: makeTransport(), clock, coalesceMs: 0 });
    expect(unsupported.snapshot({ kind: "docs.list", prefix: "x" }).status).toBe("idle");
    let unsupportedErr: string | null = null;
    unsupported.subscribe({ kind: "docs.list", prefix: "x" }, (s) => {
      unsupportedErr = s.error;
    });
    await Promise.resolve();
    expect(unsupportedErr).toBe("Transport does not support docs.list");
  });

  it("streams live run.log updates via shared hub, refreshes run.meta on completion, and cleans up timers on unsubscribe", async () => {
    const clock = fakeClock();
    let poll = 0;
    let metaCalls = 0;
    const baseRun = {
      id: 701,
      task_id: 42,
      agent: "claude-1",
      mode: "fresh",
      session_id: "sess-701",
      claim: "dispatch:701",
      started_at: "2026-12-19T00:00:00Z",
      ended_at: null as string | null,
      exit_code: null as number | null,
      end_reason: null as string | null,
      log_path: "/tmp/701.log",
      last_activity_at: "2026-12-19T00:00:01Z",
      current_activity: "Running tests",
      live: true,
    };

    const getRunLog = vi.fn(async (_run: RunKey, q?: { after?: number; before?: number; generation?: string }) => {
      poll++;
      if (poll === 1) {
        return {
          ok: true as const,
          value: {
            run: { ...baseRun },
            page: {
              generation: "g1",
              start: 100,
              end: 150,
              size: 150,
              lines: [{ start: 100, end: 150, text: '{"type":"assistant","message":{"content":[{"type":"text","text":"Step 1"}]}}', fragment: false, at: 1000 }],
            },
            log_complete: false,
          },
        };
      }
      expect(q).toEqual({ after: 150, generation: "g1" });
      return {
        ok: true as const,
        value: {
          run: { ...baseRun, ended_at: "2026-12-19T00:01:00Z", exit_code: 0, end_reason: "exit", live: false },
          page: {
            generation: "g1",
            start: 150,
            end: 210,
            size: 210,
            lines: [{ start: 150, end: 210, text: '{"type":"assistant","message":{"content":[{"type":"text","text":"Step 2"}]}}', fragment: false, at: 2000 }],
          },
          log_complete: true,
        },
      };
    });

    const getRunMeta = vi.fn(async () => {
      metaCalls++;
      return {
        ok: true as const,
        value: {
          run: { id: 701 },
          usage: metaCalls > 1 ? { status: "ok", turns: 2, models: [{ model: "claude-sonnet", input: 100, output: 50, cache_read: 0, cache_write: 0, cost: 0.01 }] } : null,
        },
      };
    });

    const hub = new AxeDataHub({
      transport: makeTransport({ getRunLog, getRunMeta }),
      clock,
      coalesceMs: 0,
      lingerMs: 1000,
    });

    let latestLines = 0;
    let finished = false;
    const subLog = hub.subscribe({ kind: "run.log", source: "task", runId: 701 }, (s) => {
      latestLines = s.lines.length;
      finished = s.finished;
    });
    const subMeta = hub.subscribe({ kind: "run.meta", source: "task", runId: 701 }, () => {});

    await Promise.resolve();
    await Promise.resolve();
    expect(getRunLog).toHaveBeenCalledTimes(1);
    expect(getRunMeta).toHaveBeenCalledTimes(1);
    expect(latestLines).toBe(1);
    expect(finished).toBe(false);

    // Advance 1s to trigger the live follow poll.
    clock.advance(1000);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(getRunLog).toHaveBeenCalledTimes(2);
    expect(latestLines).toBe(2);
    expect(finished).toBe(true);
    // Run transitioned live -> ended, so run.meta refreshed automatically.
    expect(getRunMeta).toHaveBeenCalledTimes(2);

    // Further clock ticks do not poll finished runs.
    clock.advance(5000);
    await Promise.resolve();
    expect(getRunLog).toHaveBeenCalledTimes(2);

    subLog.unsubscribe();
    subMeta.unsubscribe();
    hub.dispose();
  });

  it("supports loadOlderRunLog pagination, bounded window resetRunLog, pruned/unavailable/403 states, and profile reset isolation", async () => {
    const clock = fakeClock();
    const endedRun = {
      id: 702,
      task_id: 42,
      agent: "codex-1",
      mode: "resume",
      session_id: "sess-702",
      claim: "dispatch:702",
      started_at: "2026-12-19T00:00:00Z",
      ended_at: "2026-12-19T00:02:00Z",
      exit_code: 0,
      end_reason: "exit",
      log_path: "/tmp/702.log",
      last_activity_at: null,
      current_activity: null,
      live: false,
    };

    const getRunLog = vi.fn(async ({ runId }: RunKey, q?: { after?: number; before?: number; generation?: string }) => {
      if (runId === 703) {
        return { ok: true as const, value: { run: { ...endedRun, id: 703 }, pruned: true, unavailable: "Log pruned by retention" } };
      }
      if (runId === 704) {
        return { ok: false as const, status: 403, error: "missing_perm" };
      }
      if (q?.before === 100) {
        return {
          ok: true as const,
          value: {
            run: endedRun,
            page: {
              generation: "g1",
              start: 0,
              end: 100,
              size: 200,
              lines: [{ start: 0, end: 100, text: '{"type":"user","message":{"content":"older"}}', fragment: false, at: 500 }],
            },
            log_complete: true,
          },
        };
      }
      return {
        ok: true as const,
        value: {
          run: endedRun,
          page: {
            generation: "g1",
            start: 100,
            end: 200,
            size: 200,
            lines: [{ start: 100, end: 200, text: '{"type":"assistant","message":{"content":[{"type":"text","text":"newer"}]}}', fragment: false, at: 1500 }],
          },
          log_complete: true,
        },
      };
    });

    const listTaskRuns = vi.fn(async (taskId: number) => ({
      ok: true as const,
      value: [{ ...endedRun, task_id: taskId }],
    }));

    const hub = new AxeDataHub({
      transport: makeTransport({ getRunLog, listTaskRuns }),
      clock,
      coalesceMs: 0,
      lingerMs: 1000,
    });

    let latest702: import("./types").RunLogSnapshot | null = null;
    const sub702 = hub.subscribe({ kind: "run.log", source: "task", runId: 702 }, (s) => {
      latest702 = s;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(latest702!.lines).toHaveLength(1);
    expect(latest702!.beginning).toBe(false);

    // Load older history prepends and marks beginning=true.
    const olderRes = await hub.action({ type: "loadOlderRunLog", source: "task", runId: 702 });
    expect(olderRes.ok).toBe(true);
    expect(latest702!.lines).toHaveLength(2);
    expect(latest702!.lines[0].start).toBe(0);
    expect(latest702!.beginning).toBe(true);

    // Reset clears and fetches fresh tail.
    const resetRes = await hub.action({ type: "resetRunLog", source: "task", runId: 702 });
    expect(resetRes.ok).toBe(true);
    expect(latest702!.lines).toHaveLength(1);
    expect(latest702!.lines[0].start).toBe(100);

    // Pruned log state is preserved honestly and does not poll.
    let prunedSnap: { pruned: boolean; unavailable: string | null } = { pruned: false, unavailable: null };
    const sub703 = hub.subscribe({ kind: "run.log", source: "task", runId: 703 }, (s) => {
      prunedSnap = { pruned: s.pruned, unavailable: s.unavailable };
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(prunedSnap).toEqual({ pruned: true, unavailable: "Log pruned by retention" });

    // 403 permission failure stops immediately without retry loop.
    let errSnap: string | null = null;
    const sub704 = hub.subscribe({ kind: "run.log", source: "task", runId: 704 }, (s) => {
      errSnap = s.error;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(errSnap).toContain("Access denied (HTTP 403)");
    const callsAfter403 = getRunLog.mock.calls.length;
    clock.advance(5000);
    await Promise.resolve();
    expect(getRunLog.mock.calls.length).toBe(callsAfter403);

    // task.runs refreshes on topics_changed(["tasks"]) and clears on profile reset.
    let taskRunsCount = 0;
    const subRuns = hub.subscribe({ kind: "task.runs", taskId: 42 }, (s) => {
      taskRunsCount = s.runs.length;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(taskRunsCount).toBe(1);
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await Promise.resolve();
    await Promise.resolve();
    expect(listTaskRuns).toHaveBeenCalledTimes(2);

    // Profile switch reset clears all run logs and task runs cleanly.
    hub.setConnected(false);
    hub.reset();
    expect(latest702!.lines).toHaveLength(0);
    expect(taskRunsCount).toBe(0);

    sub702.unsubscribe();
    sub703.unsubscribe();
    sub704.unsubscribe();
    subRuns.unsubscribe();
    hub.dispose();
  });

  it("keeps a task run and a bot run with the same id apart: reads, snapshots, actions and patches", async () => {
    const clock = fakeClock();
    const row = { id: 7, agent: "a", ended_at: "2026-12-28T00:01:00Z", exit_code: 0 };
    const getRunLog = vi.fn(async ({ source }: RunKey, q?: { before?: number }) => ({
      ok: true as const,
      value: {
        run: { ...row, ...(source === "bot" ? { bot: "helper" } : { task_id: 42 }) } as never,
        page: q?.before
          ? { generation: "g", start: 0, end: 10, size: 20, lines: [{ start: 0, end: 10, text: `${source} old`, fragment: false }] }
          : { generation: "g", start: 10, end: 20, size: 20, lines: [{ start: 10, end: 20, text: `${source} new`, fragment: false }] },
        log_complete: true,
      },
    }));
    const getRunMeta = vi.fn(async ({ source }: RunKey) => ({ ok: true as const, value: { run: { source } } as never }));
    const hub = new AxeDataHub({ transport: makeTransport({ getRunLog, getRunMeta }), clock, coalesceMs: 0 });
    const seen: Record<string, string[]> = {};
    const meta: Record<string, unknown> = {};
    const subs = (["task", "bot"] as const).flatMap((source) => [
      hub.subscribe({ kind: "run.log", source, runId: 7 }, (s) => (seen[source] = s.lines.map((l) => l.text))),
      hub.subscribe({ kind: "run.meta", source, runId: 7 }, (s) => (meta[source] = s.meta?.run)),
    ]);
    await flush();
    expect(seen).toEqual({ task: ["task new"], bot: ["bot new"] });
    expect(meta).toEqual({ task: { source: "task" }, bot: { source: "bot" } });
    await hub.action({ type: "loadOlderRunLog", source: "bot", runId: 7 });
    expect(seen).toEqual({ task: ["task new"], bot: ["bot old", "bot new"] });
    expect(viewKey({ kind: "run.log", source: "task", runId: 7 })).not.toBe(viewKey({ kind: "run.log", source: "bot", runId: 7 }));
    for (const s of subs) s.unsubscribe();
    hub.dispose();
  });

  it("loads earlier steps asked for during a poll once the poll is done, and only once", async () => {
    const clock = fakeClock();
    const line = (n: number) => ({ start: n, end: n + 1, text: `line ${n}`, fragment: false });
    let answerPoll = () => {};
    const getRunLog = vi.fn(async (_run: unknown, q?: { before?: number; after?: number }) => {
      if (q?.after !== undefined) await new Promise<void>((r) => (answerPoll = r));
      const lines = q?.before !== undefined ? [line(q.before - 1)] : q?.after !== undefined ? [] : [line(5)];
      const at = q?.after ?? 5;
      return { ok: true as const, value: { run: { id: 9, bot: "helper", ended_at: null }, page: { generation: "g", start: lines[0]?.start ?? at, end: lines.at(-1)?.end ?? at, size: 6, lines }, log_complete: false } as never };
    });
    const hub = new AxeDataHub({ transport: makeTransport({ getRunLog }), clock, coalesceMs: 0 });
    let seen: string[] = [];
    hub.subscribe({ kind: "run.log", source: "bot", runId: 9 }, (s) => (seen = s.lines.map((l) => l.text)));
    await flush();
    clock.advance(1000);
    await flush();
    const asked = [hub.action({ type: "loadOlderRunLog", source: "bot", runId: 9 }), hub.action({ type: "loadOlderRunLog", source: "bot", runId: 9 })];
    await flush();
    expect(seen).toEqual(["line 5"]);
    answerPoll();
    await Promise.all(asked);
    expect(seen).toEqual(["line 4", "line 5"]);
    hub.dispose();
  });

  it("gives a live run's new lines the time they came when the node has not noted it yet, and leaves a log without times alone", async () => {
    const clock = fakeClock();
    const at = (ms: number) => new Date(clock.now() + ms).toISOString();
    const read = async (run: object, pages: { at?: number }[][]) => {
      let next = 0;
      const getRunLog = vi.fn(async () => {
        const from = next;
        const lines = (pages.shift() ?? []).map((l) => ({ start: next, end: ++next, text: "x", fragment: false, ...l }));
        return { ok: true as const, value: { run: { id: 9, bot: "helper", ...run }, page: { generation: "g", start: from, end: next, size: next, lines }, log_complete: false } as never };
      });
      const hub = new AxeDataHub({ transport: makeTransport({ getRunLog }), clock, coalesceMs: 0 });
      let times: (number | undefined)[] = [];
      hub.subscribe({ kind: "run.log", source: "bot", runId: 9 }, (s) => (times = s.lines.map((l) => l.at)));
      await flush();
      clock.advance(1000);
      await flush();
      hub.dispose();
      return times;
    };
    const t = clock.now();
    // Just started: nothing is noted yet.
    expect(await read({ started_at: at(-2000), ended_at: null }, [[{}], [{}]])).toEqual([t, t + 1000]);
    // Long at work: the node's times stay, the last lines get theirs.
    expect(await read({ started_at: at(-900_000), ended_at: null }, [[{ at: 5 }, {}], []])).toEqual([5, t + 1000]);
    // No times at all: only what comes while the view is open.
    expect(await read({ started_at: at(-900_000), ended_at: null }, [[{}], [{}]])).toEqual([undefined, t + 3000]);
    expect(await read({ started_at: at(-9000), ended_at: at(-1000) }, [[{}]])).toEqual([undefined]);
  });

  it("keeps a live log bounded while it follows, says nothing when a poll brings nothing, and waits for a log that is not there yet", async () => {
    const clock = fakeClock();
    const run = { id: 9, bot: "helper", ended_at: null } as never;
    let next = 0;
    let burst = 0;
    const lines = (n: number) => Array.from({ length: n }, () => ({ start: next, end: ++next, text: `line ${next}`, fragment: false }));
    const getRunLog = vi.fn(async () => {
      if (burst === 0) return { ok: true as const, value: { run, unavailable: "Log not registered on this node" } as never };
      const from = next;
      const page = lines(burst === 1 ? 0 : 1000);
      return { ok: true as const, value: { run, page: { generation: "g", start: from, end: next, size: next, lines: page }, log_complete: false } };
    });
    const hub = new AxeDataHub({ transport: makeTransport({ getRunLog }), clock, coalesceMs: 0 });
    let snap: import("./types").RunLogSnapshot | undefined;
    let told = 0;
    const sub = hub.subscribe({ kind: "run.log", source: "bot", runId: 9 }, (s) => {
      snap = s;
      told++;
    });
    await flush();
    expect(snap).toMatchObject({ unavailable: "Log not registered on this node", retryable: true });
    burst = 2;
    for (let i = 0; i < 12; i++) {
      clock.advance(1000);
      await flush();
    }
    expect(next).toBeGreaterThan(8000);
    expect(snap!.unavailable).toBeNull();
    expect(snap!.lines.length).toBeLessThanOrEqual(4000);
    expect(snap!.lines.length).toBeGreaterThanOrEqual(3000);
    expect(snap!.lines.at(-1)!.end).toBe(next);
    expect(snap).toMatchObject({ detached: false, beginning: false });
    burst = 1;
    const before = told;
    const reads = getRunLog.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      clock.advance(1000);
      await flush();
    }
    expect(getRunLog.mock.calls.length).toBeGreaterThan(reads + 2);
    expect(told).toBe(before);
    sub.unsubscribe();
    hub.dispose();
  });

  it("sends a followed log as what changed, not whole again", () => {
    const line = (n: number) => ({ start: n, end: n + 1, text: `l${n}`, fragment: false });
    const base = { kind: "run.log", source: "bot", runId: 9, status: "ready", run: null, pageStart: 0, pageEnd: 3, pageSize: 3, generation: "g", beginning: true, detached: false, finished: false, loadingMore: false, pruned: false, unavailable: null, retryable: false, error: null, errorStatus: null } as const;
    const a = { ...base, lines: [line(0), line(1), line(2)] };
    const b = { ...base, beginning: false, pageStart: 1, pageEnd: 4, lines: [...a.lines.slice(1), line(3)] };
    const patch = computePatch("s", 1, 2, a, b);
    expect(patch).toMatchObject({ kind: "diff", data: { drop: 1, append: [line(3)] } });
    expect(applyViewPatch(a, patch)).toEqual(b);
  });
});
