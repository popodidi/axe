import { describe, expect, it, vi } from "vitest";
import type { Ask, BotRun, TaskRun } from "@axe-os/api-types";
import { runFailed } from "@axe-os/client-core";
import { viewKey } from "./diff";
import { AxeDataHub } from "./hub";
import { mergeRuns, sortAsks } from "./runs-list";
import type { AsksListSnapshot, AsksQuery, AxeTransport, HubClock, RunsListSnapshot, RunsQuery } from "./types";

function taskRun(id: number, over: Partial<TaskRun> = {}): TaskRun {
  return {
    id,
    task_id: 100 + id,
    agent: "claude-1",
    mode: "fresh",
    session_id: null,
    claim: "dispatch:x",
    started_at: `2026-12-21T0${id}:00:00Z`,
    ended_at: `2026-12-21T0${id}:30:00Z`,
    exit_code: 0,
    end_reason: "exit",
    log_path: "/l",
    current_activity: null,
    last_activity_at: null,
    live: false,
    ...over,
  };
}

function botRun(id: number, over: Partial<BotRun> = {}): BotRun {
  return {
    id,
    bot: "cos",
    agent: "claude-1",
    mode: "resume",
    session_id: null,
    claim: "bot:x",
    started_at: `2026-12-21T0${id}:10:00Z`,
    ended_at: `2026-12-21T0${id}:20:00Z`,
    exit_code: 0,
    stop_reason: "exit",
    log_path: "/l",
    current_activity: null,
    last_activity_at: null,
    live: false,
    dispatcher: "node-1",
    context: "background",
    ...over,
  };
}

function ask(id: string, over: Partial<Ask> = {}): Ask {
  return {
    id,
    kind: "card",
    category: "other",
    bot: "cos",
    labels: [],
    task: null,
    at: "2026-12-20T00:00:00Z",
    summary: id,
    question: id,
    rating: null,
    rated_by: null,
    rated_at: null,
    ...over,
  };
}

const TASK_RUNS = [taskRun(3, { live: true, ended_at: null, end_reason: null, exit_code: null }), taskRun(1)];
const BOT_RUNS = [botRun(2), botRun(1, { stop_reason: "dispatcher_stopped", exit_code: null })];

describe("mergeRuns", () => {
  it("merges task and bot runs newest start first and tags each by source", () => {
    const all = mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list" });
    expect(all.map((r) => `${r.source}:${r.id}`)).toEqual(["task:3", "bot:2", "bot:1", "task:1"]);
    expect(mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list", source: "task" }).map((r) => r.id)).toEqual([3, 1]);
    expect(mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list", source: "bot" }).map((r) => r.source)).toEqual(["bot", "bot"]);
    expect(mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list", live: true }).map((r) => r.id)).toEqual([3]);
    expect(mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list", limit: 2 })).toHaveLength(2);
  });

  it("counts a non-zero exit, a kill or a failed spawn as failed, never a live run or a stopped node", () => {
    const [live, , stopped, ok] = mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list" });
    expect(runFailed(live!)).toBe(false);
    expect(runFailed(stopped!)).toBe(false);
    expect(runFailed(ok!)).toBe(false);
    expect(runFailed({ ...taskRun(4, { exit_code: 1 }), source: "task" })).toBe(true);
    expect(runFailed({ ...taskRun(4, { exit_code: null, end_reason: "kill" }), source: "task" })).toBe(true);
    expect(runFailed({ ...taskRun(4, { exit_code: null, end_reason: "reconciled" }), source: "task" })).toBe(false);
    expect(runFailed({ ...botRun(4, { exit_code: null, stop_reason: "spawn_failed" }), source: "bot" })).toBe(true);
  });
});

describe("sortAsks", () => {
  it("sorts newest first and drops rated asks when unrated", () => {
    const asks = [ask("a", { at: "2026-12-19T00:00:00Z" }), ask("b", { at: "2026-12-21T00:00:00Z", rating: "needed" }), ask("c")];
    expect(sortAsks(asks, { kind: "asks.list" }).map((a) => a.id)).toEqual(["b", "c", "a"]);
    expect(sortAsks(asks, { kind: "asks.list", unrated: true }).map((a) => a.id)).toEqual(["c", "a"]);
  });
});

function fakeClock(): HubClock & { advance(ms: number): void } {
  let seq = 1;
  let now = 1_000_000;
  return { now: () => now, setTimeout: () => seq++, clearTimeout: () => {}, advance: (ms) => void (now += ms) };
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

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe("AxeDataHub runs.list", () => {
  it("fetches task and bot runs side by side, merges them, and refetches on run topics", async () => {
    const listRuns = vi.fn(async (_q?: RunsQuery) => ({ ok: true as const, value: TASK_RUNS }));
    const listBotRuns = vi.fn(async (_q?: RunsQuery) => ({ ok: true as const, value: BOT_RUNS }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listRuns, listBotRuns }), clock, coalesceMs: 0 });
    let snap: RunsListSnapshot | null = null;
    hub.subscribe({ kind: "runs.list", limit: 50 }, (s) => (snap = s));
    await flush();
    expect(listRuns).toHaveBeenCalledWith({ limit: 50 }, expect.anything());
    expect(listBotRuns).toHaveBeenCalledWith({ limit: 50 }, expect.anything());
    expect(snap!.status).toBe("ready");
    expect(snap!.runs.map((r) => `${r.source}:${r.id}`)).toEqual(["task:3", "bot:2", "bot:1", "task:1"]);

    // Run activity, a task change and a bot's own topic each refetch.
    for (const [seq, topic] of [[1, "activity"], [2, "tasks"], [3, "bot:7"]] as const) {
      hub.applyEvent({ type: "topics_changed", seq, topics: [topic] });
      clock.advance(1000);
      await flush();
    }
    expect(listRuns).toHaveBeenCalledTimes(4);
    // Unrelated topics do not.
    hub.applyEvent({ type: "topics_changed", seq: 4, topics: ["docs"] });
    await flush();
    expect(listRuns).toHaveBeenCalledTimes(4);
  });

  it("asks one source only, passes live, and fails on a refusal", async () => {
    const listRuns = vi.fn(async (_q?: RunsQuery) => ({ ok: true as const, value: TASK_RUNS }));
    const listBotRuns = vi.fn(async () => ({ ok: false as const, status: 403, error: "forbidden" }));
    const hub = new AxeDataHub({ transport: makeTransport({ listRuns, listBotRuns }), clock: fakeClock(), coalesceMs: 0 });
    let taskOnly: RunsListSnapshot | null = null;
    let both: RunsListSnapshot | null = null;
    hub.subscribe({ kind: "runs.list", source: "task", live: true }, (s) => (taskOnly = s));
    hub.subscribe({ kind: "runs.list" }, (s) => (both = s));
    await flush();
    expect(listRuns).toHaveBeenCalledWith({ live: true, limit: 100 }, expect.anything());
    expect(listBotRuns).toHaveBeenCalledTimes(1);
    expect(taskOnly!.runs.map((r) => r.id)).toEqual([3]);
    expect(both!.status).toBe("error");
    expect(both!.error).toBe("forbidden");
    expect(viewKey({ kind: "runs.list", source: "task" })).not.toBe(viewKey({ kind: "runs.list" }));
  });

  it("reads one chat's runs with its own events, and on topics only while one is live", async () => {
    const live = botRun(4, { context: "axe_chat:12", live: true, ended_at: null });
    let value = [live];
    const listRuns = vi.fn(async () => ({ ok: true as const, value: TASK_RUNS }));
    const listBotRuns = vi.fn(async (_q?: RunsQuery) => ({ ok: true as const, value }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listRuns, listBotRuns }), clock, coalesceMs: 0 });
    let snap: RunsListSnapshot | null = null;
    hub.subscribe({ kind: "runs.list", source: "bot", bot: "cos", context: "axe_chat:12", limit: 1 }, (s) => (snap = s));
    await flush();
    expect(listBotRuns).toHaveBeenCalledWith({ bot: "cos", context: "axe_chat:12", limit: 1 }, expect.anything());
    expect(snap!.runs.map((r) => r.id)).toEqual([4]);
    let seq = 0;
    const topic = async () => {
      hub.applyEvent({ type: "topics_changed", seq: ++seq, topics: ["activity"] });
      clock.advance(1000);
      await flush();
    };
    await topic();
    expect(listBotRuns).toHaveBeenCalledTimes(2);
    // It ends: only this chat's event is worth a read from here on.
    value = [{ ...live, live: false, ended_at: "2026-12-21T04:20:00Z" }];
    hub.applyEvent({ type: "context_state_changed", chat_id: 12, bot: "cos", context: "axe_chat:12" });
    await flush();
    expect(snap!.runs[0]!.live).toBe(false);
    await topic();
    hub.applyEvent({ type: "context_state_changed", chat_id: 13, bot: "cos", context: "axe_chat:13" });
    await flush();
    expect(listBotRuns).toHaveBeenCalledTimes(3);
    expect(listRuns).not.toHaveBeenCalled();
  });

  it("errors when the transport has no task runs", async () => {
    const hub = new AxeDataHub({ transport: makeTransport(), clock: fakeClock(), coalesceMs: 0 });
    let snap: RunsListSnapshot | null = null;
    hub.subscribe({ kind: "runs.list" }, (s) => (snap = s));
    await flush();
    expect(snap!.status).toBe("error");
  });
});

describe("AxeDataHub asks.list", () => {
  it("forwards the window and filters, sorts newest first, and refetches on task and bot topics only", async () => {
    const listAsks = vi.fn(async (_q?: AsksQuery) => ({
      ok: true as const,
      value: [ask("old", { at: "2026-12-18T00:00:00Z" }), ask("new", { at: "2026-12-21T00:00:00Z" }), ask("rated", { rating: "needed" })],
    }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listAsks }), clock, coalesceMs: 0 });
    let snap: AsksListSnapshot | null = null;
    hub.subscribe({ kind: "asks.list", since: "7d", unrated: true, bot: "cos" }, (s) => (snap = s));
    await flush();
    expect(listAsks).toHaveBeenCalledWith({ since: "7d", unrated: true, bot: "cos" }, expect.anything());
    expect(snap!.status).toBe("ready");
    expect(snap!.asks.map((a) => a.id)).toEqual(["new", "old"]);

    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    clock.advance(1000);
    await flush();
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["bot:3"] });
    clock.advance(1000);
    await flush();
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["activity"] });
    await flush();
    expect(listAsks).toHaveBeenCalledTimes(3);
  });
});
