// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routineSummaries, sortGoals, type GoalsListSnapshot, type RoutinesListSnapshot, type ViewSpec } from "@axe-os/data-hub";
import type { Goal } from "@axe-os/api-types";
import { mountOverview } from "../../../test/overview-host";
import { budgetText, goalCounts, overBudget } from "@axe-os/client-core/overviews";
import { GoalsPreset, routineCounts } from "./goals-preset";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const NOW = Date.parse("2026-12-21T10:00:00Z");
const budget = (spent: number, week: number | null) => ({
  cost_week: week,
  cost_spent: spent,
  attention_week: null,
  attention_spent: 0,
  unattributed_runs: 0,
  unknown_runs: 0,
  cost_tasks: 0,
  cost_bots: {},
  window: { since: "2026-12-15T00:00:00Z", until: "2026-12-22T00:00:00Z", days: 7 },
});

function goal(id: number, name: string, state: string, over: Partial<Goal> = {}): Goal {
  return {
    id,
    name,
    state,
    owner: "bot:axe-os",
    intent: `${name}: ship it`,
    deadline: null,
    budget_cost_week: null,
    budget_attention_week: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    labels: ["axe-os"],
    bots: ["axe-os"],
    ...over,
  } as Goal;
}

const GOALS = sortGoals([
  goal(1, "canvas-widgets", "active", { budget: budget(12.4, 50), budget_cost_week: 50, deadline: "2026-12-31T00:00:00Z" }),
  goal(2, "faster-ci", "active", { idle_since: "2026-12-19T10:00:00Z", budget: budget(80, 40), budget_cost_week: 40 }),
  goal(3, "voice-notes", "proposed"),
  goal(4, "old-thing", "done"),
]);

const ROUTINES = routineSummaries([
  { id: 3, name: "nightly-sweep", cron: "0 3 * * *", timezone: "UTC", title: "Sweep stale tasks", detail: "spec body", owner: "bot:cos", labels: [], enabled: true, archived: false, next_at: NOW / 1000 + 3 * 3600, latest_task: 4100, created_at: "", updated_at: "" },
  { id: 2, name: "weekly-review", cron: "0 9 * * 1", timezone: "UTC", title: "Weekly review", detail: "", owner: "bot:cos", labels: [], enabled: false, archived: false, next_at: 0, latest_task: null, created_at: "", updated_at: "" },
  { id: 1, name: "retired", cron: "0 0 * * *", timezone: "UTC", title: "Old", detail: "", labels: [], enabled: false, archived: true, next_at: 0, latest_task: 7, created_at: "", updated_at: "" },
]);

function setup(config: Record<string, unknown> = {}, error?: string) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  return mountOverview(
    "axe.goals",
    GoalsPreset,
    (spec: ViewSpec) => {
      if (spec.kind === "goals.list") {
        const snap: GoalsListSnapshot = error ? { ...spec, status: "error", goals: [], error } : { ...spec, status: "ready", goals: GOALS, error: null };
        return snap;
      }
      if (spec.kind === "routines.list") {
        const snap: RoutinesListSnapshot = { ...spec, status: "ready", routines: ROUTINES, error: null };
        return snap;
      }
      if (spec.kind === "task.detail") return undefined;
      return undefined;
    },
    config,
  );
}

describe("axe.goals preset", () => {
  it("counts goals and routines and reads budgets", () => {
    expect(goalCounts(GOALS)).toEqual({ active: 2, proposed: 1, idle: 1, over: 1 });
    expect(budgetText(GOALS[0]!)).toBe("$12.40 of $50.00/wk");
    expect(overBudget(GOALS[1]!)).toBe(true);
    expect(routineCounts(ROUTINES)).toMatchObject({ enabled: 1, paused: 1, archived: 1, next: NOW / 1000 + 3 * 3600 });
    expect(JSON.stringify(ROUTINES)).not.toContain("spec body");
  });

  it("lists open goals with state, intent, bots and budget, and opens one in full", () => {
    const { paneId, setTitle, store } = setup();
    const rows = within(screen.getByTestId(`goals-list-${paneId}`)).getAllByRole("button");
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual(["goals-row-canvas-widgets", "goals-row-faster-ci", "goals-row-voice-notes"]);
    expect(rows[0]!.textContent).toContain("canvas-widgets: ship it");
    expect(rows[0]!.textContent).toContain("$12.40 of $50.00/wk");
    expect(rows[1]!.textContent).toContain("Idle 2d");
    expect(rows[1]!.querySelector("[data-over]")).not.toBeNull();
    for (const r of rows) expect(r.getAttribute("style")).toBeNull();
    expect(screen.getByTestId(`goals-strip-${paneId}`).textContent).toBe("Active2Proposed1Idle1Over budget1");
    expect(setTitle).toHaveBeenLastCalledWith("Goals · Open", { text: "1 over budget", tone: "warning" });

    fireEvent.click(rows[0]!);
    const detail = screen.getByTestId("goals-detail-canvas-widgets");
    expect(detail.textContent).toContain("canvas-widgets: ship it");
    expect(detail.textContent).toContain("Deadline2026-12-31");
    expect(detail.textContent).toContain("Spend this week$12.40 of $50.00");
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ open: "canvas-widgets" });

    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    expect(screen.getByTestId("goals-row-old-thing")).toBeTruthy();
    expect(screen.queryByText(/axe goal/)).toBeNull();
  });

  it("lists routines with their schedule and next firing, previews a routine's latest task on click and opens it beside on ⌘-click", async () => {
    const { store, hud, paneId } = setup({ tab: "routines" });
    expect(screen.getByTestId(`goals-strip-${paneId}`).textContent).toBe("Enabled1Paused1Archived1Next firingin 3h");
    const ids = () => screen.queryAllByTestId(/^routines-row-/).map((r) => r.getAttribute("data-testid"));
    expect(ids()).toEqual(["routines-row-3", "routines-row-2"]);
    const sweep = screen.getByTestId("routines-row-3");
    expect(sweep.textContent).toContain("Sweep stale tasks");
    expect(sweep.textContent).toContain("Next in 3h");
    expect(sweep.textContent).toContain("0 3 * * *");
    expect(sweep.textContent).toContain("#4100");
    // A routine that never fired has nothing to open.
    expect(screen.getByTestId("routines-row-2").tagName).toBe("LI");
    expect(screen.getByTestId("routines-row-2").textContent).toContain("Paused");

    fireEvent.click(sweep);
    await act(async () => {});
    expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 4100 });
    expect(Object.keys(store.getState().panes)).toEqual([paneId]);
    act(() => hud.getState().setPreview(null));

    fireEvent.click(sweep, { metaKey: true });
    await act(async () => {});
    const taskPanes = () => Object.values(store.getState().panes).filter((p) => p.widgetId === "axe.task");
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 4100 });
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ linkedPaneId: taskPanes()[0]!.paneId });
    expect(screen.getByTestId("routines-row-3").hasAttribute("data-selected")).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    expect(ids()).toEqual(["routines-row-3", "routines-row-2", "routines-row-1"]);
    fireEvent.click(screen.getByTestId("routines-row-1"), { metaKey: true });
    await act(async () => {});
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 7 });
  });

  it("switches tabs through pane config and shows an error with a retry", () => {
    const { store, paneId, touch } = setup({}, "403 forbidden");
    expect(screen.getByText(/Unable to load goals: 403 forbidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("goals", { force: true });
    fireEvent.click(screen.getByRole("radio", { name: "Routines" }));
    expect(store.getState().panes[paneId]!.config.tab).toBe("routines");
    expect(screen.getByTestId("routines-row-3")).toBeTruthy();
  });
});
