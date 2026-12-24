// @vitest-environment jsdom
/** The `axe.pulse` overview: its sections on a busy instance, empty and partial states, picking a bot, opening tasks, and stillness while hidden. */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { mountOverview } from "../../../test/overview-host";
import { PULSE_EMPTY, pulseRespond, pulseSample, pulseSeries, pulseTask } from "../../../test/pulse-fixture";
import { PulsePreset } from "./pulse-preset";

const mount = (over: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => mountOverview("axe.pulse", PulsePreset, pulseRespond(over), config);
const failed = (more: object = {}) => ({ status: "error", error: "HTTP 404", data: null, tasks: [], total: 0, nodes: [], bots: [], services: [], routines: [], view: null, series: null, ...more });
const tasksOf = (tasks: unknown[]) => ({ status: "ready", tasks, total: tasks.length, error: null });
const sections = () => within(screen.getByTestId("pulse-tasks"));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("axe.pulse preset", () => {
  it("shows the live work, health, stats, tasks and automation", () => {
    const { paneId, setTitle } = mount();
    const root = screen.getByTestId(`pulse-preset-${paneId}`);
    expect(root.textContent).toContain("9 runs live on 2 nodes");
    expect(root.textContent).toContain("5 tasks in progress · 2 of 5 bots awake · 9 queued · 6 blocked");
    expect(screen.getByRole("img", { name: "7 queued, 3 blocked" })).toBeTruthy();
    expect(screen.getByRole("img", { name: /^3 escalated, \d+ done in the last 3 hours$/ })).toBeTruthy();
    expect(screen.getByTestId("pulse-node-cloud").textContent).toContain("Disk94%");
    expect(screen.getByTestId("pulse-runtimes").textContent).toContain("2 of 3 ready");
    expect(screen.getByTestId("pulse-kpis").textContent).toContain("6 blocked · 4 escalated");
    expect(sections().getByRole("region", { name: "Done in the last 3 hours" }).textContent).toContain("+8 more");
    expect(screen.getByTestId("pulse-services").textContent).toContain("2 running · 4 on · 1 failing");
    expect(setTitle).toHaveBeenLastCalledWith("All bots", { text: "4 escalated", tone: "danger" });
  });

  it("reads heavy views once and keeps no subscription on them", () => {
    const { specs } = mount();
    for (const kind of ["stats.history", "stats.attention"]) expect(specs.filter((s) => s.kind === kind)).toHaveLength(1);
    expect(specs.find((s) => s.kind === "stats.attention")).toMatchObject({ heatmapDays: 14, stepDays: 1 });
  });

  it("opens long groups, and a routine's details with its last task", async () => {
    const { hud } = mount();
    const queued = sections().getByRole("region", { name: "Queued" });
    fireEvent.click(within(queued).getByRole("button", { name: "+3 more" }));
    expect(within(queued).getByText("#422")).toBeTruthy();
    const routines = within(screen.getByTestId("pulse-routines"));
    fireEvent.click(routines.getByRole("button", { name: /inbox-sweep/ }));
    fireEvent.click(routines.getByRole("button", { name: "#380" }));
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 380 }));
  });

  it("previews a task on click, ⌘-click opens it beside and reuses that pane, ⌘⇧-click opens a new tab", async () => {
    const { store, hud, paneId } = mount();
    const click = (id: number, init = {}) => {
      const row = sections().getByText(`#${id}`).parentElement!;
      fireEvent.click(within(row).getAllByRole("button")[0]!, init);
    };
    const taskPanes = () => store.getState().tabs.flatMap((t) => Object.values(t.panes)).filter((p) => p.widgetId === "axe.task");
    click(401);
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 401 }));
    expect(taskPanes()).toHaveLength(0);
    act(() => hud.getState().setPreview(null));
    click(401, { metaKey: true });
    await waitFor(() => expect(taskPanes().map((p) => p.bindings.taskId)).toEqual([401]));
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ linkedPaneId: taskPanes()[0]!.paneId });
    click(402, { metaKey: true });
    expect(taskPanes().map((p) => p.bindings.taskId)).toEqual([402]);
    expect(sections().getByText("#402").parentElement!.dataset.selected).toBe("true");
    click(403, { metaKey: true, shiftKey: true });
    await waitFor(() => expect(store.getState().tabs).toHaveLength(2));
    expect(taskPanes().map((p) => p.bindings.taskId).sort()).toEqual([402, 403]);
  });

  it("narrows to one bot and remembers it with the pane", () => {
    const { store, paneId, specs } = mount();
    fireEvent.change(screen.getByRole("combobox", { name: "Bot" }), { target: { value: "comet" } });
    expect(store.getState().panes[paneId]!.config).toMatchObject({ bot: "comet", lens: "you" });
    expect(specs.filter((s) => s.kind === "stats.attention").at(-1)).toMatchObject({ bot: "comet" });
    expect(sections().queryByText("#401")).toBeNull();
    expect(sections().getByText("#405")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Runs" }));
    expect(store.getState().panes[paneId]!.config).toMatchObject({ bot: "comet", lens: "runs" });
  });

  it("renders a title with HTML as text", () => {
    const title = '<img src=x onerror="window.hacked=1"><b>bold</b>';
    const { container } = mount({ "tasks.list": tasksOf([pulseTask(1, "in_progress", "atlas", { title })]) });
    expect(sections().getByRole("button", { name: title })).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll("b")].some((b) => b.textContent === "bold")).toBe(false);
  });
});

describe("axe.pulse empty and partial states", () => {
  it("a new instance", () => {
    const { container, setTitle } = mount(PULSE_EMPTY);
    for (const text of ["0 runs live on 0 nodes", "Nothing running", "No nodes yet", "No runtimes yet", "No spend yet", "No active tasks"]) expect(container.textContent).toContain(text);
    expect(screen.getByTestId("pulse-services").textContent).toContain("None");
    expect(screen.getByTestId("pulse-routines").textContent).toContain("None");
    expect(container.textContent).not.toMatch(/NaN|undefined|Infinity|unavailable/);
    expect(setTitle).toHaveBeenLastCalledWith("All bots", undefined);
  });

  it("one bot on one node without a sample, and an offline one", () => {
    const nodes = [{ name: "solo", state: "active", connected: true }, { name: "away", state: "active", connected: false }];
    const none = { status: "ready", error: null, series: pulseSeries("solo", null) };
    const { container } = mount({
      ...PULSE_EMPTY,
      "nodes.list": { status: "ready", error: null, nodes },
      "bots.list": { status: "ready", error: null, bots: [{ name: "atlas", agent: "", state: "active", archived: false, live_run: null }] },
      "node.metrics:solo": none,
      "node.metrics:away": none,
    });
    expect(screen.getByTestId("pulse-node-solo").textContent).toContain("No sample yet");
    expect(screen.getByTestId("pulse-node-away").textContent).toContain("Offline, no recent sample");
    expect(container.textContent).toContain("0 runs live on 1 node");
    expect(container.textContent).toContain("0 of 1 agents busy");
  });

  it("a node that reports no readings", () => {
    const blank = Object.fromEntries(
      ["cpu_percent", "cpu_cores", "cpu_used_cores", "mem_used_bytes", "mem_total_bytes", "load1", "disk_free_bytes", "disk_total_bytes", "net_rx_bytes_per_second", "net_tx_bytes_per_second", "node_version"].map((k) => [k, null]),
    );
    mount({ "node.metrics:studio": { status: "ready", error: null, series: { ...pulseSeries("studio", pulseSample({}, blank)), points: [] } } });
    const card = screen.getByTestId("pulse-node-studio");
    expect(card.textContent).toContain("No reading");
    expect(card.textContent).toContain("Not reported");
    expect(card.textContent).not.toMatch(/NaN|null/);
  });

  it("views the server refuses or lacks say so and leave the rest", () => {
    const { container } = mount({
      "stats.cost": failed(),
      "stats.history": failed(),
      "stats.attention": failed(),
      "runtimes.list": failed(),
      "services.list": failed(),
      "routines.list": failed(),
      "node.metrics:cloud": failed(),
      "tasks.done": failed(),
    });
    for (const text of ["Spend unavailable", "History unavailable", "Attention unavailable", "Runtimes unavailable", "Services unavailable", "Routines unavailable", "Metrics unavailable"])
      expect(container.textContent).toContain(text);
    expect(sections().getByText("#401")).toBeTruthy();
  });

  it("tasks or nodes that fail", () => {
    const first = mount({ "tasks.list": failed() });
    expect(first.container.textContent).toContain("Tasks unavailable");
    expect(first.container.textContent).toContain("9 runs live on 2 nodes");
    cleanup();
    const second = mount({ "nodes.list": failed() });
    expect(second.container.textContent).toContain("Nodes unavailable");
    expect(second.container.textContent).toContain("5 tasks in progress");
  });

  it("a server without the hourly heatmap", () => {
    const { container } = mount({ "stats.attention": { status: "ready", error: null, data: { series: { buckets: [] } } } });
    expect(container.textContent).toContain("This server does not report attention by hour");
  });
});

describe("axe.pulse while hidden", () => {
  /** A canvas that records drawing, and animation frames run by hand. */
  let draws = 0;
  let frames: FrameRequestCallback[] = [];
  beforeEach(() => {
    draws = 0;
    frames = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, k: string) => t[k] ?? (k === "clearRect" ? () => draws++ : () => {}),
      set: (t, k: string, v) => ((t[k] = v), true),
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 900, bottom: 300, width: 900, height: 300, x: 0, y: 0, toJSON: () => ({}) });
    Range.prototype.getBoundingClientRect ??= () => new DOMRect();
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue({ width: 90 } as DOMRect);
    vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  let clock = 1000;
  const step = () => {
    const due = frames;
    frames = [];
    for (const f of due) f((clock += 16));
  };

  /** Mounts with a host whose visibility and motion the test sets. */
  function mountShown(set: { visible: boolean; reducedMotion?: boolean }) {
    const listeners = new Set<(v: boolean) => void>();
    let wrapped: CanvasBoxHost | null = null;
    const Shown = ({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) => {
      wrapped ??= Object.create(host, {
        visible: { get: () => set.visible },
        reducedMotion: { get: () => set.reducedMotion ?? false },
        onVisibilityChange: { value: (cb: (v: boolean) => void) => (listeners.add(cb), () => listeners.delete(cb)) },
      }) as CanvasBoxHost;
      return <PulsePreset pane={pane} host={wrapped} />;
    };
    const m = mountOverview("axe.pulse", Shown, pulseRespond());
    return { ...m, show: (v: boolean) => act(() => { set.visible = v; listeners.forEach((l) => l(v)); }) };
  }

  it("animates while shown, and draws no frame and asks for nothing once hidden", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { show, specs, touch } = mountShown({ visible: true });
    step();
    const running = draws;
    step();
    expect(draws).toBe(running + 1);
    show(false);
    step();
    const drawn = draws;
    const asked = specs.length;
    act(() => void vi.advanceTimersByTime(3_600_000));
    step();
    expect(draws).toBe(drawn);
    expect(frames).toHaveLength(0);
    expect(specs).toHaveLength(asked);
    expect(touch).not.toHaveBeenCalled();
    // Shown again after an hour: it moves on and rereads the heavy views once.
    show(true);
    expect(draws).toBeGreaterThan(drawn);
    expect(frames.length).toBeGreaterThan(0);
    expect(specs.slice(asked).map((s) => s.kind).sort()).toEqual(["stats.attention", "stats.history", "tasks.list"]);
  });

  it("draws nothing when it opens hidden", () => {
    mountShown({ visible: false });
    step();
    expect(draws).toBe(0);
    expect(frames).toHaveLength(0);
  });

  it("holds still under reduced motion", () => {
    mountShown({ visible: true, reducedMotion: true });
    expect(draws).toBeGreaterThan(0);
    expect(frames).toHaveLength(0);
  });

  it("a click on a dot opens its task", async () => {
    const { hud } = mountShown({ visible: true, reducedMotion: true });
    const canvas = screen.getByTestId("pulse-graph").querySelector("canvas")!;
    // Every lane measures 0..900 here, so the first queued dot sits 8 px before its end.
    fireEvent.mouseMove(canvas, { clientX: 892, clientY: 150 });
    fireEvent.click(canvas);
    await waitFor(() => expect(hud.getState().preview).toMatchObject({ kind: "task" }));
  });
});
