// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskDetailSnapshot, TaskEventsSnapshot, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneBadge, PaneInstance } from "../../../shared/canvas/contract";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { WorkspaceContext, createWorkspaceStore } from "../../workspace-store";
import type { NodeSummary } from "../../../shared/api-types";
import { TaskPreset } from "./task-preset";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

function makeTaskSnap(overrides: Partial<NonNullable<TaskDetailSnapshot["task"]>> = {}): TaskDetailSnapshot {
  return {
    kind: "task.detail",
    taskId: overrides.id ?? 4201,
    status: "ready",
    error: null,
    task: {
      id: 4201,
      title: "Polish canvas task summary",
      detail: "## Outcome\nKeep metadata compact and above tabs.",
      state: "in_progress",
      agent: null,
      claimed_by: null,
      not_before: null,
      status: "in_progress",
      waiting_on: [],
      deps: { blocked_by: [], blocks: [] },
      owner: "bot:axe-os",
      repos: ["axe"],
      labels: ["axe-os", "axe-desktop"],
      runs: 3,
      created_at: "2026-12-18T08:00:00Z",
      updated_at: "2026-12-18T09:15:00Z",
      ...overrides,
    },
  };
}

function makeEventsSnap(): TaskEventsSnapshot {
  return {
    kind: "task.events",
    taskId: 4201,
    status: "ready",
    error: null,
    events: [
      {
        id: 1,
        task_id: 4201,
        at: "2026-12-18T08:05:00Z",
        actor: "bot:axe-os",
        session: null,
        kind: "artifact",
        from_value: null,
        to_value: null,
        body: "doc:guides/release-checklist.md",
      },
      {
        id: 2,
        task_id: 4201,
        at: "2026-12-18T08:10:00Z",
        actor: "dispatcher",
        session: null,
        kind: "run_start",
        from_value: null,
        to_value: null,
        body: "Run started",
      },
    ],
  };
}

function renderTaskPreset({
  taskSnap,
  eventsSnap = makeEventsSnap(),
  initialTab = "spec",
  nodes,
}: {
  taskSnap: TaskDetailSnapshot;
  eventsSnap?: TaskEventsSnapshot;
  initialTab?: string;
  nodes?: NodeSummary[];
}) {
  const api = new MockApi();
  const store = createWorkspaceStore();
  const setTitle = vi.fn<(title: string, badge?: PaneBadge) => void>();
  const setReadiness = vi.fn();
  const paneId = "pane-task-1";

  const pane: PaneInstance = {
    paneId,
    componentId: "axe.task",
    version: "1.0.0",
    bindings: { taskId: taskSnap.task?.id ?? 4201 },
    config: { tab: initialTab },
    configRev: 1,
    uiState: {},
  };

  store.setState((s) => ({
    ...s,
    panes: { ...s.panes, [paneId]: pane },
  }));

  const host = {
    paneId,
    windowId: "win-1",
    theme: "light" as const,
    reducedMotion: false,
    focused: true,
    visible: true,
    hub: {
      subscribe: <S extends ViewSpec>(spec: S, cb: (snap: ViewSnapshotFor<S>) => void) => {
        if (spec.kind === "task.detail") cb(taskSnap as ViewSnapshotFor<S>);
        if (spec.kind === "task.events") cb(eventsSnap as ViewSnapshotFor<S>);
        if (spec.kind === "nodes.list" && nodes)
          cb({ kind: "nodes.list", status: "ready", nodes, error: null } as ViewSnapshotFor<S>);
        return () => {};
      },
      refresh: () => {},
      dispatch: async () => ({ ok: true as const }),
    },
    getConfig: () => ({ configRev: 1, config: pane.config, bindings: pane.bindings }),
    onConfigChange: () => () => {},
    getState: () => ({}),
    setState: () => {},
    openResource: () => {},
    setTitle,
    setReadiness,
    onVisibilityChange: () => () => {},
    onFocusChange: () => () => {},
    onResize: () => () => {},
    reportError: () => {},
  } as unknown as CanvasBoxHost;

  const utils = render(
    <AxeContext.Provider value={api}>
      <WorkspaceContext.Provider value={store}>
        <TaskPreset pane={pane} host={host} />
      </WorkspaceContext.Provider>
    </AxeContext.Provider>,
  );

  return { ...utils, store, setTitle, setReadiness, paneId, host };
}

describe("TaskPreset summary layout and status labels", () => {
  it.each([
    ["pending", "Pending", "neutral"],
    ["in_progress", "In progress", "info"],
    ["blocked", "Blocked", "warning"],
    ["waiting", "Waiting", "warning"],
    ["escalated", "Escalated", "danger"],
    ["done", "Done", "neutral"],
  ] as const)("formats %s as %s in the pane header badge", (rawState, expectedLabel, expectedTone) => {
    const { setTitle } = renderTaskPreset({
      taskSnap: makeTaskSnap({ state: rawState }),
    });
    expect(setTitle).toHaveBeenCalledWith("#4201", { text: expectedLabel, tone: expectedTone });
  });

  it("places task summary and awaiting-owner notice between title and tabs and keeps them across all tabs", () => {
    const { rerender, store, paneId, host } = renderTaskPreset({
      taskSnap: makeTaskSnap({ state: "escalated" }),
    });

    const title = screen.getByRole("heading", { level: 2, name: "Polish canvas task summary" });
    const summary = screen.getByTestId(`task-summary-${paneId}`);
    const tablist = screen.getByRole("tablist", { name: "Task sections" });
    const note = screen.getByRole("note", { name: "Status: Escalated. Awaiting owner action" });
    const meta = screen.getByLabelText("Task metadata");

    // Visual/DOM order: title -> summary (callout + metadata) -> tabs
    expect(title.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summary.contains(note)).toBe(true);
    expect(summary.contains(meta)).toBe(true);

    // Accurate awaiting-owner copy: does not claim read-only Portal can approve
    expect(note.textContent).toContain("Awaiting owner action");
    expect(note.textContent).not.toMatch(/portal/i);

    // Metadata is not duplicated in Spec tab
    expect(screen.getAllByLabelText("Task metadata")).toHaveLength(1);
    expect(screen.getByText("bot:axe-os")).toBeTruthy();
    expect(screen.getByText("axe-desktop")).toBeTruthy();

    // Switching tabs keeps summary visible above tabs
    for (const tabLabel of ["Artifacts (1)", "Events (2)", "Runs (3)"]) {
      fireEvent.click(screen.getByRole("tab", { name: tabLabel }));
      const nextPane = store.getState().panes[paneId]!;
      rerender(
        <AxeContext.Provider value={new MockApi()}>
          <WorkspaceContext.Provider value={store}>
            <TaskPreset pane={nextPane} host={host} />
          </WorkspaceContext.Provider>
        </AxeContext.Provider>,
      );
      expect(screen.getByTestId(`task-summary-${paneId}`)).toBeTruthy();
      expect(screen.getByLabelText("Task metadata")).toBeTruthy();
      expect(screen.getByRole("note", { name: "Status: Escalated. Awaiting owner action" })).toBeTruthy();
    }
  });

  it("renders long owner, repos, and label values cleanly without losing content", () => {
    renderTaskPreset({
      taskSnap: makeTaskSnap({
        state: "pending",
        owner: "bot:very-long-owner-identifier-for-testing-wrapping",
        repos: ["axe", "harvis", "infra-automation-monorepo"],
        labels: [
          "axe-os",
          "axe-desktop",
          "runtime:antigravity-1",
          "very-long-label-name-that-must-wrap-cleanly",
        ],
      }),
    });

    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByText("bot:very-long-owner-identifier-for-testing-wrapping")).toBeTruthy();
    expect(screen.getByText("axe, harvis, infra-automation-monorepo")).toBeTruthy();
    expect(screen.getByText("very-long-label-name-that-must-wrap-cleanly")).toBeTruthy();
  });
});

describe("TaskPreset node (task 4143, read-only)", () => {
  const VM = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
  const fleet: NodeSummary[] = [
    { name: "mac", state: "active", connected: false, host: "mac" },
    { name: VM, state: "active", connected: true, host: "vm" },
  ];
  const node = () => screen.queryByTestId("task-node-pane-task-1");

  it("shows a pending task pinned to an offline node waiting for it", () => {
    renderTaskPreset({ taskSnap: makeTaskSnap({ state: "pending", pinned_node: "node:mac" }), nodes: fleet });
    expect(node()?.dataset.placement).toBe("pinned");
    expect(node()?.textContent).toBe("Nodemac pinnedwaiting for mac");
  });

  it("names a generated node id by its host, and an unplaced task auto", () => {
    renderTaskPreset({ taskSnap: makeTaskSnap({ requested_node: `node:${VM}` }), nodes: fleet });
    expect(node()?.textContent).toBe("Nodevm requested");
    cleanup();
    renderTaskPreset({ taskSnap: makeTaskSnap(), nodes: fleet });
    expect(node()?.textContent).toBe("Nodeauto picked at dispatch");
  });

  it("shows no node on a one-node server", () => {
    renderTaskPreset({ taskSnap: makeTaskSnap({ pinned_node: "node:mac" }), nodes: [fleet[0]] });
    expect(node()).toBeNull();
  });
});

describe("TaskPreset run picked by another view (axe.runs)", () => {
  it("shows the run named in its UI state for this task, and follows a later pick", () => {
    const taskSnap = makeTaskSnap();
    const run = (id: number) => ({
      id,
      task_id: 4201,
      agent: "claude-1",
      mode: "fresh",
      session_id: null,
      claim: "dispatch:x",
      started_at: "2026-12-18T08:10:00Z",
      ended_at: "2026-12-18T08:20:00Z",
      exit_code: 0,
      end_reason: "exit",
      log_path: "/l",
      current_activity: null,
      last_activity_at: null,
      live: false,
    });
    const host = {
      paneId: "pane-task-1",
      hub: {
        subscribe: <S extends ViewSpec>(spec: S, cb: (snap: ViewSnapshotFor<S>) => void) => {
          if (spec.kind === "task.detail") cb(taskSnap as ViewSnapshotFor<S>);
          if (spec.kind === "task.runs") {
            cb({ kind: "task.runs", taskId: 4201, status: "ready", runs: [run(11), run(12)], error: null } as unknown as ViewSnapshotFor<S>);
          }
          return () => {};
        },
        touch: () => {},
      },
      getState: () => ({}),
      setState: () => {},
      setTitle: () => {},
      setReadiness: () => {},
    } as unknown as CanvasBoxHost;
    const pane = (uiState: Record<string, unknown>): PaneInstance => ({
      paneId: "pane-task-1",
      componentId: "axe.task",
      version: "1.0.0",
      bindings: { taskId: 4201 },
      config: { tab: "runs" },
      configRev: 1,
      uiState,
    });
    const tree = (ui: Record<string, unknown>) => (
      <AxeContext.Provider value={new MockApi()}>
        <WorkspaceContext.Provider value={createWorkspaceStore()}>
          <TaskPreset pane={pane(ui)} host={host} />
        </WorkspaceContext.Provider>
      </AxeContext.Provider>
    );
    const { rerender } = render(tree({ selectedRunId: 11, selectedRunTaskId: 4201 }));
    expect(screen.getByTestId("task-run-trace-11")).toBeTruthy();
    rerender(tree({ selectedRunId: 12, selectedRunTaskId: 4201 }));
    expect(screen.getByTestId("task-run-trace-12")).toBeTruthy();
    // A pick for another task is ignored.
    rerender(tree({ selectedRunId: 99, selectedRunTaskId: 5000 }));
    expect(screen.getByTestId("task-run-trace-12")).toBeTruthy();
  });
});
