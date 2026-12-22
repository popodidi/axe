import { describe, expect, it, vi } from "vitest";
import type { TaskSummary } from "@axe-os/api-types";
import { viewKey } from "./diff";
import { AxeDataHub } from "./hub";
import { selectTasks, taskMatches, tasksListFetchKey } from "./tasks-list";
import type { AxeTransport, HubClock, TasksListQuery, TasksListSnapshot } from "./types";

function task(id: number, over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    state: "pending",
    agent: null,
    claimed_by: null,
    runs: 0,
    created_at: `2026-12-${String(10 + (id % 10)).padStart(2, "0")}T00:00:00Z`,
    updated_at: `2026-12-${String(10 + (id % 10)).padStart(2, "0")}T00:00:00Z`,
    not_before: null,
    status: "pending",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    owner: "bot:cos",
    repos: [],
    labels: [],
    ...over,
  };
}

const TASKS: TaskSummary[] = [
  task(1, { title: "Ship canvas tasks view", state: "in_progress", labels: ["axe-os"], updated_at: "2026-12-21T05:00:00Z" }),
  task(2, { title: "Fix login", state: "escalated", owner: "bot:axe-os", updated_at: "2026-12-21T07:00:00Z" }),
  task(3, { title: "Cost report", state: "done", labels: ["axe-os", "stats"], updated_at: "2026-12-20T00:00:00Z" }),
  task(4, { title: "Pinned run", state: "waiting", pinned_node: "node:mac", requested_node: "linux", updated_at: "2026-12-19T00:00:00Z" }),
  task(5, { title: "Requested run", state: "pending", requested_node: "mac", repos: ["axe"], updated_at: "2026-12-21T07:00:00Z" }),
];

describe("selectTasks", () => {
  it("sorts by updated (newest first, then id), created or id and caps with limit", () => {
    expect(selectTasks(TASKS, { kind: "tasks.list" }).tasks.map((t) => t.id)).toEqual([5, 2, 1, 3, 4]);
    expect(selectTasks(TASKS, { kind: "tasks.list", sort: "id" }).tasks.map((t) => t.id)).toEqual([5, 4, 3, 2, 1]);
    const created = selectTasks(TASKS, { kind: "tasks.list", sort: "created" }).tasks.map((t) => t.id);
    expect(created[0]).toBe(5);
    const capped = selectTasks(TASKS, { kind: "tasks.list", limit: 2 });
    expect(capped.tasks.map((t) => t.id)).toEqual([5, 2]);
    expect(capped.total).toBe(5);
  });

  it("filters by state (active = not done), owner, label, repo and node (pinned, else requested)", () => {
    const ids = (spec: Parameters<typeof selectTasks>[1]) => selectTasks(TASKS, spec).tasks.map((t) => t.id).sort();
    expect(ids({ kind: "tasks.list", state: "active" })).toEqual([1, 2, 4, 5]);
    expect(ids({ kind: "tasks.list", state: "done" })).toEqual([3]);
    expect(ids({ kind: "tasks.list", owner: "bot:axe-os" })).toEqual([2]);
    expect(ids({ kind: "tasks.list", label: "axe-os" })).toEqual([1, 3]);
    expect(ids({ kind: "tasks.list", repo: "axe" })).toEqual([5]);
    expect(ids({ kind: "tasks.list", node: "mac" })).toEqual([4, 5]);
    expect(ids({ kind: "tasks.list", node: "node:linux" })).toEqual([]);
    expect(ids({ kind: "tasks.list", state: "active", label: "axe-os" })).toEqual([1]);
  });

  it("searches #id, id, title, owner and labels, every token must match", () => {
    expect(taskMatches(TASKS[1]!, "#2")).toBe(true);
    expect(taskMatches(TASKS[1]!, "2")).toBe(true);
    expect(taskMatches(TASKS[0]!, "canvas TASKS")).toBe(true);
    expect(taskMatches(TASKS[0]!, "canvas login")).toBe(false);
    expect(taskMatches(TASKS[2]!, "stats")).toBe(true);
    expect(taskMatches(TASKS[1]!, "axe-os")).toBe(true);
    expect(selectTasks(TASKS, { kind: "tasks.list", q: "  " }).total).toBe(5);
  });

  it("keys the fetch by server filters only, the view by everything", () => {
    const a = { kind: "tasks.list" as const, state: "active", q: "canvas", sort: "id" as const, limit: 10 };
    const b = { kind: "tasks.list" as const, state: "active" };
    expect(tasksListFetchKey(a)).toBe(tasksListFetchKey(b));
    expect(viewKey(a)).not.toBe(viewKey(b));
    expect(tasksListFetchKey({ kind: "tasks.list", owner: "bot:cos" })).not.toBe(tasksListFetchKey(b));
  });
});

function fakeClock(): HubClock {
  let seq = 1;
  return { now: () => 1_000_000, setTimeout: () => seq++, clearTimeout: () => {} };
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
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe("AxeDataHub tasks.list", () => {
  it("forwards server filters, shares one fetch across search/sort/limit variants and projects each", async () => {
    const listTasks = vi.fn(async (_opts?: TasksListQuery) => ({ ok: true as const, value: TASKS }));
    const hub = new AxeDataHub({ transport: makeTransport({ listTasks }), clock: fakeClock(), coalesceMs: 0 });
    const latest: Record<string, TasksListSnapshot> = {};
    hub.subscribe({ kind: "tasks.list", state: "active", label: "axe-os" }, (s) => (latest.a = s));
    hub.subscribe({ kind: "tasks.list", state: "active", label: "axe-os", q: "ship", sort: "id", limit: 5 }, (s) => (latest.b = s));
    await flush();

    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(listTasks.mock.calls[0]![0]).toEqual({ state: "active", label: "axe-os" });
    expect(latest.a!.status).toBe("ready");
    expect(latest.a!.tasks.map((t) => t.id)).toEqual([1]);
    expect(latest.b!.tasks.map((t) => t.id)).toEqual([1]);
    expect(latest.b!.q).toBe("ship");
    expect(latest.b!.total).toBe(1);

    // A different server filter is its own fetch.
    hub.subscribe({ kind: "tasks.list", owner: "bot:axe-os" }, (s) => (latest.c = s));
    await flush();
    expect(listTasks).toHaveBeenCalledTimes(2);
    expect(listTasks.mock.calls[1]![0]).toEqual({ owner: "bot:axe-os" });
    expect(latest.c!.tasks.map((t) => t.id)).toEqual([2]);

    // A tasks topic change refetches each subscribed list once.
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await flush();
    expect(listTasks).toHaveBeenCalledTimes(4);
  });

  it("forwards stats.cost stepDays", async () => {
    const getStats = vi.fn(async () => ({ ok: true as const, value: { total: { cost: 1 } } }));
    const hub = new AxeDataHub({ transport: makeTransport({ getStats }), clock: fakeClock(), coalesceMs: 0 });
    let snap: unknown = null;
    hub.subscribe({ kind: "stats.cost", since: "7d", stepDays: 1 }, (s) => (snap = s));
    await flush();
    expect(getStats).toHaveBeenCalledWith("cost", { since: "7d", until: undefined, breakdown: undefined, stepDays: 1 }, expect.anything());
    expect(snap).toMatchObject({ kind: "stats.cost", since: "7d", stepDays: 1, status: "ready", data: { total: { cost: 1 } } });
  });

  it("forwards stats.attention heatmap params and keys each set apart", async () => {
    const getStats = vi.fn(async () => ({ ok: true as const, value: { heatmap: { days: ["2026-12-21"], owner: [[0]], runs: [[0]] } } }));
    const hub = new AxeDataHub({ transport: makeTransport({ getStats }), clock: fakeClock(), coalesceMs: 0 });
    let snap: unknown = null;
    hub.subscribe({ kind: "stats.attention", since: "14d", stepDays: 1, tz: "Europe/Berlin", heatmapDays: 14 }, (s) => (snap = s));
    await flush();
    expect(getStats).toHaveBeenCalledWith(
      "attention",
      { since: "14d", until: undefined, bot: undefined, stepDays: 1, tz: "Europe/Berlin", heatmapDays: 14 },
      expect.anything(),
    );
    expect(snap).toMatchObject({ kind: "stats.attention", stepDays: 1, tz: "Europe/Berlin", heatmapDays: 14, status: "ready", data: { heatmap: { days: ["2026-12-21"] } } });
    // Without the heatmap it is another view, fetched on its own.
    hub.subscribe({ kind: "stats.attention", since: "14d" }, () => {});
    await flush();
    expect(getStats).toHaveBeenCalledTimes(2);
  });
});
