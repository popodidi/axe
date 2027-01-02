import { describe, expect, it, vi } from "vitest";
import type { Goal, NodeSeries, RuntimesView, Service } from "@axe-os/api-types";
import { viewKey } from "./diff";
import { AxeDataHub } from "./hub";
import { routineSummaries, serviceFailing, serviceLogFrom, serviceState, serviceSummaries, serviceSummary, sortGoals } from "./ops-lists";
import type {
  AxeTransport,
  GoalsListSnapshot,
  HubClock,
  NodeMetricsSnapshot,
  RoutinesListSnapshot,
  RoutineTasksSnapshot,
  RuntimesListSnapshot,
  ServiceLogsSnapshot,
  ServicesListSnapshot,
} from "./types";

function service(name: string, over: Partial<Service> = {}): Service {
  return {
    bot: "cos",
    home: "cos-home",
    name,
    command: "node server.js --token=abc",
    cwd: "/srv/app",
    env: { API_KEY: "sk-secret" },
    restart: "on-failure",
    enabled: true,
    status: { state: "running", restarts: 0, failures: 0, started_at: "2026-12-21T09:00:00Z", log: "/var/log/x.log", dispatcher: "node-1" },
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    tunnel: 8080,
    tunnel_id: "t1",
    tunnel_url: "https://tunnel.example/",
    node: "node-1",
    ...over,
  } as Service;
}

function goal(name: string, state: string, over: Partial<Goal> = {}): Goal {
  return {
    id: name.length,
    name,
    state,
    intent: `${name} intent`,
    deadline: null,
    budget_cost_week: null,
    budget_attention_week: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    bots: ["cos"],
    ...over,
  } as Goal;
}

const ROUTINE = {
  id: 7,
  name: "nightly",
  cron: "0 3 * * *",
  timezone: "Asia/Taipei",
  title: "Nightly sweep",
  detail: "## Outcome\nsecret spec body",
  pre_check: "test -f /tmp/x",
  owner: "bot:cos",
  labels: ["ops"],
  enabled: true,
  archived: false,
  next_at: 1_800_000_000,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  latest_task: 4100,
};

describe("service summaries", () => {
  it("drop env, command, cwd, folder, log path and tunnel address", () => {
    const s = serviceSummary(service("web"));
    const json = JSON.stringify(s);
    for (const leaked of ["sk-secret", "API_KEY", "--token", "/srv/app", "cos-home", "/var/log", "tunnel.example"]) {
      expect(json).not.toContain(leaked);
    }
    expect(s).toMatchObject({ name: "web", bot: "cos", kind: "daemon", node: "node-1", tunnel: true, status: { state: "running", dispatcher: "node-1" } });
    const cron = serviceSummary(service("sweep", { schedule: { cron: "*/5 * * * *", timezone: "UTC", timeout_seconds: 60, catch_up: true } }));
    expect(cron).toMatchObject({ kind: "cron", schedule: "*/5 * * * * UTC" });
  });

  it("say what a service waits for, and which node may still run it", () => {
    expect(serviceSummary(service("web", { waiting: "node old may still run it", may_still_run: "old" }))).toMatchObject({ waiting: "node old may still run it", may_still_run: "old" });
    expect(serviceSummary(service("web"))).not.toHaveProperty("waiting");
  });

  it("read states and failures as the server does, sorted by name, skipping malformed rows", () => {
    const list = serviceSummaries([
      service("zeta"),
      { nope: true },
      service("alpha", { status: { state: "", restarts: 0, failures: 0 } }),
      service("loop", { status: { state: "backoff", restarts: 4, failures: 4, crash_loop_since: "2026-12-21T09:00:00Z" } }),
      service("cronbad", {
        schedule: { cron: "0 * * * *", timezone: "UTC", timeout_seconds: 60, catch_up: true },
        status: { state: "scheduled", restarts: 0, failures: 1, last_exit: "exit 2" },
      }),
    ] as unknown[]);
    expect(list.map((s) => s.name)).toEqual(["alpha", "cronbad", "loop", "zeta"]);
    expect(serviceState(list[0]!)).toBe("pending");
    expect(serviceState({ ...list[0]!, enabled: false })).toBe("stopped");
    expect(serviceState(list[2]!)).toBe("crash-looping");
    expect(list.map(serviceFailing)).toEqual([false, true, true, false]);
  });

  it("keep only a log's text", () => {
    expect(serviceLogFrom({ text: "a\nb\n", service: service("web") })).toEqual({ text: "a\nb\n", unavailable: null });
    expect(serviceLogFrom({ unavailable: "Log not registered" })).toEqual({ text: null, unavailable: "Log not registered" });
    expect(serviceLogFrom(null)).toEqual({ text: null, unavailable: "No log from its node" });
  });
});

describe("routine summaries and goal order", () => {
  it("drop a routine's spec and pre-check, archived last", () => {
    const [r, archived] = routineSummaries([{ ...ROUTINE, id: 9, archived: true }, ROUTINE, { bad: 1 }]);
    expect(JSON.stringify(r)).not.toContain("secret spec");
    expect(JSON.stringify(r)).not.toContain("pre_check");
    expect(r).toMatchObject({ id: 7, name: "nightly", title: "Nightly sweep", owner: "bot:cos", latest_task: 4100, next_at: 1_800_000_000 });
    expect(archived!.archived).toBe(true);
  });

  it("orders goals active, proposed, paused, done, dropped, then by name", () => {
    const sorted = sortGoals([goal("b", "done"), goal("z", "active"), goal("a", "active"), goal("p", "proposed"), goal("q", "paused")]);
    expect(sorted.map((g) => g.name)).toEqual(["a", "z", "p", "q", "b"]);
  });
});

function fakeClock(start = 1_000_000): HubClock & { advance(ms: number): void } {
  let now = start;
  let seq = 1;
  return { now: () => now, setTimeout: () => seq++, clearTimeout: () => {}, advance: (ms) => (now += ms) };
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

describe("AxeDataHub operations views", () => {
  it("lists services as summaries, forwards filters and refetches on the services topic only", async () => {
    const listServices = vi.fn(async () => ({ ok: true as const, value: [service("web"), service("api")] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listServices }), clock: fakeClock(), coalesceMs: 0 });
    let snap: ServicesListSnapshot | null = null;
    hub.subscribe({ kind: "services.list", owner: "bot:cos" }, (s) => (snap = s));
    await flush();
    expect(listServices).toHaveBeenCalledWith({ owner: "bot:cos" }, expect.anything());
    expect(snap!.status).toBe("ready");
    expect(snap!.services.map((s) => s.name)).toEqual(["api", "web"]);
    expect(JSON.stringify(snap)).not.toContain("sk-secret");

    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["services"] });
    await flush();
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["tasks"] });
    await flush();
    expect(listServices).toHaveBeenCalledTimes(2);
  });

  it("answers readNow with what the server has, not with what a view kept", async () => {
    let names = ["web"];
    let refuse = false;
    const listServices = vi.fn(async () => (refuse ? { ok: false as const, status: 500, error: "down" } : { ok: true as const, value: names.map((n) => service(n)) }));
    const hub = new AxeDataHub({ transport: makeTransport({ listServices }), clock: fakeClock(), coalesceMs: 0 });
    const spec = { kind: "services.list", owner: "bot:cos" } as const;
    hub.subscribe(spec, () => {}).unsubscribe();
    await flush();
    names = ["web", "api"];
    expect(hub.snapshot(spec).services).toHaveLength(1);
    expect((await hub.readNow(spec))!.services.map((s) => s.name)).toEqual(["api", "web"]);

    // One that left before a change is not the answer.
    const early = hub.readNow(spec);
    names = [];
    const [, late] = await Promise.all([early, hub.readNow(spec)]);
    expect(late!.services).toEqual([]);

    refuse = true;
    // A failed refresh never removes data or replaces it with an error; it marks the view stale.
    expect(await hub.readNow(spec)).toMatchObject({ status: "ready", services: [], error: null, stale: true });
    hub.setConnected(false);
    expect(await hub.readNow(spec)).toBeNull();
  });

  it("reads a service log tail, keeping only its text, and fails on a refusal", async () => {
    const getServiceLog = vi.fn(async (name: string) =>
      name === "web" ? { ok: true as const, value: { text: "listening on :8080\n", unavailable: null } } : { ok: false as const, status: 404, error: "no such service" },
    );
    const hub = new AxeDataHub({ transport: makeTransport({ getServiceLog }), clock: fakeClock(), coalesceMs: 0 });
    let web: ServiceLogsSnapshot | null = null;
    let gone: ServiceLogsSnapshot | null = null;
    hub.subscribe({ kind: "service.logs", name: "web", lines: 100 }, (s) => (web = s));
    hub.subscribe({ kind: "service.logs", name: "gone" }, (s) => (gone = s));
    await flush();
    expect(getServiceLog).toHaveBeenCalledWith("web", 100, expect.anything());
    expect(web!.log).toEqual({ text: "listening on :8080\n", unavailable: null });
    expect(gone!.status).toBe("error");
    expect(gone!.error).toBe("no such service");
    expect(viewKey({ kind: "service.logs", name: "web" })).not.toBe(viewKey({ kind: "service.logs", name: "web", lines: 100 }));
  });

  it("keeps a log tail in flight when its service changes, and reads it again after", async () => {
    let release: (() => void) | null = null;
    const getServiceLog = vi.fn(
      () =>
        new Promise<{ ok: true; value: { text: string; unavailable: null } }>((res) => {
          release = () => res({ ok: true, value: { text: "tick\n", unavailable: null } });
        }),
    );
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ getServiceLog }), clock, coalesceMs: 0 });
    let snap: ServiceLogsSnapshot | null = null;
    hub.subscribe({ kind: "service.logs", name: "web" }, (s) => (snap = s));
    await flush();
    // Restarts while the tail is in flight neither abort it nor add a read beside it.
    for (let seq = 1; seq <= 3; seq++) {
      hub.applyEvent({ type: "topics_changed", seq, topics: ["services"] });
      clock.advance(1000);
      await flush();
    }
    expect(getServiceLog).toHaveBeenCalledTimes(1);
    release!();
    await flush();
    expect(snap!.log?.text).toBe("tick\n");
    expect(getServiceLog).toHaveBeenCalledTimes(2);
  });

  it("reads node metrics per node and refetches on node samples once stale", async () => {
    const series = (node: string) => ({ node, range: "1h", current: null, points: [] }) as unknown as NodeSeries;
    const getNodeMetrics = vi.fn(async (q?: { node?: string }) => ({ ok: true as const, value: series(q?.node ?? "primary") }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ getNodeMetrics }), clock, coalesceMs: 0 });
    let a: NodeMetricsSnapshot | null = null;
    hub.subscribe({ kind: "node.metrics", node: "node-a", range: "1h" }, (s) => (a = s));
    hub.subscribe({ kind: "node.metrics" }, () => {});
    await flush();
    expect(getNodeMetrics).toHaveBeenCalledWith({ node: "node-a", range: "1h" }, expect.anything());
    expect(getNodeMetrics).toHaveBeenCalledWith({}, expect.anything());
    expect(a!.series?.node).toBe("node-a");

    // A sample right away is still fresh; one past `freshMs.nodes` refetches both.
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["node"] });
    await flush();
    expect(getNodeMetrics).toHaveBeenCalledTimes(2);
    clock.advance(16_000);
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["node"] });
    await flush();
    expect(getNodeMetrics).toHaveBeenCalledTimes(4);
  });

  it("reads each node's runtimes on its own, and all of them again on the runtimes topic", async () => {
    const down = new Set<string>();
    const getRuntimes = vi.fn(async (q?: { node?: string }) =>
      down.has(q?.node ?? "") ? { ok: false as const, status: 503, error: "no answer" } : { ok: true as const, value: { runtimes: [{ name: q?.node ?? "default" }], harnesses: [], not_installed: [], failed_logins: {}, clis: {} } as unknown as RuntimesView },
    );
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ getRuntimes }), clock, coalesceMs: 0 });
    const last: Record<string, RuntimesListSnapshot> = {};
    const a = hub.subscribe({ kind: "runtimes.list", node: "a" }, (s) => (last.a = s));
    hub.subscribe({ kind: "runtimes.list", node: "b" }, (s) => (last.b = s));
    hub.subscribe({ kind: "runtimes.list" }, (s) => (last.plain = s));
    await flush();
    expect(getRuntimes.mock.calls.map(([q]) => q)).toEqual([{ node: "a" }, { node: "b" }, {}]);
    expect(Object.values(last).map((s) => s.view?.runtimes[0]?.name)).toEqual(["a", "b", "default"]);
    expect(last.a).toMatchObject({ kind: "runtimes.list", node: "a", status: "ready" });
    expect(last.plain).toMatchObject({ kind: "runtimes.list", status: "ready", view: expect.anything(), error: null, stale: false });

    // A change reads every node again; one that fails leaves the others.
    down.add("b");
    clock.advance(2000);
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["runtimes"] });
    await flush();
    expect(getRuntimes).toHaveBeenCalledTimes(6);
    expect([last.a!.status, last.b!.status, last.plain!.status]).toEqual(["ready", "ready", "ready"]);
    expect([last.a!.stale, last.b!.stale, last.plain!.stale]).toEqual([false, true, false]);

    // A retry asks for every node still watched.
    down.clear();
    a.unsubscribe();
    hub.touch("runtimes", { force: true });
    await flush();
    expect(getRuntimes.mock.calls.slice(6).map(([q]) => q)).toEqual([{}, { node: "b" }]);
    expect(last.b!.status).toBe("ready");
  });

  it("lists goals in state order and refetches on the goals topic", async () => {
    const listGoals = vi.fn(async () => ({ ok: true as const, value: [goal("later", "done"), goal("now", "active")] }));
    const hub = new AxeDataHub({ transport: makeTransport({ listGoals }), clock: fakeClock(), coalesceMs: 0 });
    let snap: GoalsListSnapshot | null = null;
    hub.subscribe({ kind: "goals.list", state: "active" }, (s) => (snap = s));
    await flush();
    expect(listGoals).toHaveBeenCalledWith({ state: "active" }, expect.anything());
    expect(snap!.goals.map((g) => g.name)).toEqual(["now", "later"]);
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["goals"] });
    await flush();
    expect(listGoals).toHaveBeenCalledTimes(2);
  });

  it("lists routines as summaries and refetches when a firing creates a task or on every-topic writes", async () => {
    const listRoutines = vi.fn(async () => ({ ok: true as const, value: [ROUTINE] as unknown[] }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listRoutines }), clock, coalesceMs: 0 });
    let snap: RoutinesListSnapshot | null = null;
    hub.subscribe({ kind: "routines.list", label: "ops" }, (s) => (snap = s));
    await flush();
    expect(listRoutines).toHaveBeenCalledWith({ label: "ops" }, expect.anything());
    expect(snap!.routines).toHaveLength(1);
    expect(JSON.stringify(snap)).not.toContain("secret spec");
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await flush();
    clock.advance(1000);
    hub.applyEvent({ type: "topics_changed", seq: 2, topics: ["*"] });
    await flush();
    hub.applyEvent({ type: "topics_changed", seq: 3, topics: ["docs"] });
    await flush();
    expect(listRoutines).toHaveBeenCalledTimes(3);
  });

  it("lists routine firings without their snapshot and handles missing fields from older servers", async () => {
    const listRoutineTasks = vi.fn(async () => ({
      ok: true as const,
      value: [
        { id: 10, task_id: 402, scheduled_at: 1767260000, created_at: "2027-01-01T09:00:00Z", state: "done", title: "Morning digest", snapshot: { detail: "secret spec" } },
        { task_id: 401 },
        { id: 8, title: "malformed without task_id" },
      ] as unknown[],
    }));
    const clock = fakeClock();
    const hub = new AxeDataHub({ transport: makeTransport({ listRoutineTasks }), clock, coalesceMs: 0 });
    let snap: RoutineTasksSnapshot | null = null;
    hub.subscribe({ kind: "routine.tasks", routineId: 7 }, (s) => (snap = s));
    await flush();
    expect(listRoutineTasks).toHaveBeenCalledWith(7, expect.anything());
    expect(snap!.runs).toEqual([
      { id: 10, task_id: 402, scheduled_at: 1767260000, created_at: "2027-01-01T09:00:00Z", state: "done", title: "Morning digest" },
      { id: 401, task_id: 401, scheduled_at: null, created_at: "", state: "", title: "" },
    ]);
    expect(JSON.stringify(snap)).not.toContain("secret spec");
    hub.applyEvent({ type: "topics_changed", seq: 1, topics: ["tasks"] });
    await flush();
    expect(listRoutineTasks).toHaveBeenCalledTimes(2);
  });

  it("errors a view the transport does not support", async () => {
    const hub = new AxeDataHub({ transport: makeTransport(), clock: fakeClock(), coalesceMs: 0 });
    let snap: GoalsListSnapshot | null = null;
    hub.subscribe({ kind: "goals.list" }, (s) => (snap = s));
    await flush();
    expect(snap!.status).toBe("error");
  });
});
