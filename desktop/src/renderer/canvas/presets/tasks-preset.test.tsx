// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectTasks, type TasksListSnapshot, type ViewSnapshotFor, type ViewSpec } from "@axe-os/data-hub";
import type { TaskSummary } from "@axe-os/api-types";
import type { CanvasBoxHost, PaneBadge } from "../../../shared/canvas/contract";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { HudContext, createHud } from "../../hud-store";
import { WorkspaceContext, createWorkspaceStore, useWorkspace } from "../../workspace-store";
import { ToastProvider } from "@axe-os/ui";
import { LinkDispatchProvider } from "../link-context";
import { stateCounts, tasks } from "@axe-os/client-core";
import { DescribedWidget } from "../described-widget";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

function task(id: number, over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    state: "pending",
    agent: null,
    claimed_by: null,
    runs: 0,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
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

const TASKS = [
  task(4261, { title: "Canvas: tasks + cost views", state: "in_progress", owner: "bot:axe-os", labels: ["axe-os"], updated_at: "2026-12-21T08:00:00Z" }),
  task(4262, { title: "Canvas: runs + attention views", state: "escalated", owner: "bot:axe-os", labels: ["axe-os"], updated_at: "2026-12-21T07:00:00Z" }),
  task(4100, { title: "Weekly report", state: "waiting", updated_at: "2026-12-19T00:00:00Z" }),
  task(4101, { title: "Rotate keys", state: "blocked", updated_at: "2026-12-18T00:00:00Z" }),
  task(4102, { title: "Queued thing", state: "pending", updated_at: "2026-12-17T00:00:00Z" }),
  task(3999, { title: "Old shipped work", state: "done", updated_at: "2026-12-10T00:00:00Z" }),
];

function setup({ error }: { error?: string } = {}) {
  const api = new MockApi();
  const hud = createHud({ form: "side", chatId: 1 });
  const store = createWorkspaceStore();
  const opened = store.getState().openAutoSplitPane({ widgetId: "axe.tasks", bindings: {} });
  if (!opened.ok) throw new Error(opened.error.message);
  const paneId = opened.value.pane.paneId;
  const specs: ViewSpec[] = [];
  const setTitle = vi.fn<(title: string, badge?: PaneBadge) => void>();
  const touch = vi.fn();

  const host = {
    paneId,
    windowId: "win-1",
    theme: "dark" as const,
    reducedMotion: false,
    focused: true,
    visible: true,
    hub: {
      subscribe: <S extends ViewSpec>(spec: S, cb: (snap: ViewSnapshotFor<S>) => void) => {
        specs.push(spec);
        if (spec.kind === "tasks.list") {
          const snap: TasksListSnapshot = error
            ? { ...spec, status: "error", tasks: [], total: 0, error }
            : { ...spec, status: "ready", ...selectTasks(TASKS, spec), error: null };
          cb(snap as ViewSnapshotFor<S>);
        }
        return () => {};
      },
      touch,
    },
    getConfig: () => ({ configRev: 1, config: {}, bindings: {} }),
    onConfigChange: () => () => {},
    configurePane: (patch: Parameters<NonNullable<CanvasBoxHost["configurePane"]>>[0]) => store.getState().configurePane(paneId, patch),
    getState: () => store.getState().panes[paneId]?.uiState,
    setState: (next: Record<string, unknown>) => store.getState().setPaneUiState(paneId, next),
    openResource: () => {},
    setTitle,
    setReadiness: vi.fn(),
    onVisibilityChange: () => () => {},
    onResize: () => () => {},
  } as unknown as CanvasBoxHost;

  function Live() {
    const pane = useWorkspace((s) => s.tabs.flatMap((t) => Object.values(t.panes)).find((p) => p.paneId === paneId));
    return pane ? <DescribedWidget entry={tasks} pane={pane} host={host} /> : null;
  }

  const utils = render(
    <AxeContext.Provider value={api}>
      <HudContext.Provider value={hud}>
        <WorkspaceContext.Provider value={store}>
          <ToastProvider>
            <LinkDispatchProvider originPaneId={paneId}>
              <Live />
            </LinkDispatchProvider>
          </ToastProvider>
        </WorkspaceContext.Provider>
      </HudContext.Provider>
    </AxeContext.Provider>,
  );
  return { ...utils, hud, store, paneId, specs, setTitle, touch };
}

describe("axe.tasks preset", () => {
  it("counts active states (waiting includes blocked)", () => {
    expect(stateCounts(TASKS)).toEqual({ in_progress: 1, escalated: 1, waiting: 2, pending: 1 });
  });

  it("shows the active list newest first with the summary strip and a scoped header", () => {
    const { paneId, specs, setTitle } = setup();
    const rows = within(screen.getByTestId(`tasks-list-${paneId}`)).getAllByRole("button");
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual([
      "tasks-row-4261",
      "tasks-row-4262",
      "tasks-row-4100",
      "tasks-row-4101",
      "tasks-row-4102",
    ]);
    // Status is text and icon tone, never a colored left border (no inline styles at all).
    expect(rows[1]!.textContent).toContain("Escalated");
    expect(rows[1]!.getAttribute("style")).toBeNull();

    const strip = screen.getByTestId(`tasks-strip-${paneId}`);
    expect(strip.textContent).toBe("In progress1Escalated1Waiting2Pending1");
    expect(setTitle).toHaveBeenLastCalledWith("Active", { text: "1 escalated", tone: "danger" });
    expect(specs).toContainEqual({ kind: "tasks.list", state: "active", sort: "updated", limit: 200 });
    // No action buttons and no CLI hints in the read-only view.
    expect(screen.queryByText(/axe task/)).toBeNull();
  });

  it("switches filters through pane config and offers to clear an empty result", () => {
    const { store, paneId, setTitle } = setup();
    fireEvent.click(screen.getByRole("radio", { name: "Done" }));
    expect(store.getState().panes[paneId]!.config.filter).toBe("done");
    expect(screen.getAllByTestId(/^tasks-row-/).map((r) => r.getAttribute("data-testid"))).toEqual(["tasks-row-3999"]);
    // The badge still counts the escalated active tasks in scope.
    expect(setTitle).toHaveBeenLastCalledWith("Done", { text: "1 escalated", tone: "danger" });

    act(() => {
      store.getState().configurePane(paneId, { mode: "patch", config: { filter: "escalated", owner: "bot:cos" } });
    });
    expect(screen.getByRole("status").textContent).toContain("No tasks match these filters.");
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(store.getState().panes[paneId]!.config).toMatchObject({ filter: "active", owner: "", label: "" });
  });

  it("previews a row on click, ⌘-click opens a sibling axe.task pane and the next one reuses it", async () => {
    const { store, hud, paneId } = setup();
    fireEvent.click(screen.getByTestId("tasks-row-4262"));
    await act(async () => {});
    expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 4262 });
    expect(Object.keys(store.getState().panes)).toEqual([paneId]);
    act(() => hud.getState().setPreview(null));

    fireEvent.click(screen.getByTestId("tasks-row-4262"), { metaKey: true });
    await act(async () => {});
    const taskPanes = () => Object.values(store.getState().panes).filter((p) => p.widgetId === "axe.task");
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 4262 });
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ linkedPaneId: taskPanes()[0]!.paneId });
    expect(screen.getByTestId("tasks-row-4262").getAttribute("aria-current")).toBe("true");

    fireEvent.click(screen.getByTestId("tasks-row-4100"), { metaKey: true });
    await act(async () => {});
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 4100 });
    expect(screen.getByTestId("tasks-row-4100").getAttribute("aria-current")).toBe("true");

    // The linked pane does not catch a plain click: it previews, and the pane keeps its task.
    fireEvent.click(screen.getByTestId("tasks-row-4262"));
    await act(async () => {});
    expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 4262 });
    expect(taskPanes().map((p) => p.bindings)).toEqual([{ taskId: 4100 }]);
  });

  it("opens a row in a new canvas tab on ⌘⇧-click", async () => {
    const { store } = setup();
    const before = store.getState().tabs.length;
    fireEvent.click(screen.getByTestId("tasks-row-4261"), { metaKey: true, shiftKey: true });
    await act(async () => {});
    expect(store.getState().tabs).toHaveLength(before + 1);
    const active = store.getState();
    expect(Object.values(active.panes).map((p) => [p.widgetId, p.bindings])).toEqual([["axe.task", { taskId: 4261 }]]);
  });

  it("shows an error with a retry", () => {
    const { touch, setTitle } = setup({ error: "403 stats" });
    expect(screen.getByText(/Unable to load tasks: 403 stats/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("tasks", { force: true });
    expect(setTitle).toHaveBeenLastCalledWith("Active", { text: "Error", tone: "danger" });
  });
});
