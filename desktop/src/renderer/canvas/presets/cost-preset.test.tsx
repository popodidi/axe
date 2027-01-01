// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StatsCostSnapshot, ViewSnapshotFor, ViewSpec } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneBadge } from "@axe-os/client-core";
import { WorkspaceContext, createWorkspaceStore, useWorkspace } from "../../workspace-store";
import { decodeCost } from "@axe-os/client-core/cost";
import { sharePct, topRows } from "@axe-os/client-core/cost";
import { CostPreset } from "./cost-preset";

afterEach(cleanup);

const DAY = 86_400;
const DATA = {
  since: 1_797_000_000,
  until: 1_797_000_000 + 7 * DAY,
  total: { cost: 412.5, runs: 120, known_runs: 118, unknown_runs: 2 },
  finished: { tasks: 30, cost: 300, cost_per_task: 10 },
  breakdowns: {
    model: [
      { key: "claude-opus-5-5", cost: 300, runs: 60 },
      { key: "claude-sonnet-5-5", cost: 100, runs: 40 },
      { key: "gpt-5.5", cost: 12.5, runs: 20 },
    ],
    agent: [{ key: "claude-1", cost: 412.5, runs: 120 }],
    owner: [{ key: "bot:axe-os", cost: 400, runs: 100 }],
  },
  series: {
    step_days: 1,
    first_known: null,
    buckets: Array.from({ length: 7 }, (_, i) => ({ start: 1_797_000_000 + i * DAY, end: 1_797_000_000 + (i + 1) * DAY, cost: 10 * (i + 1), runs: i + 1 })),
  },
};

function setup(data: Record<string, unknown> | null = DATA, status: StatsCostSnapshot["status"] = "ready") {
  const store = createWorkspaceStore();
  const opened = store.getState().openAutoSplitPane({ widgetId: "axe.cost", bindings: {} });
  if (!opened.ok) throw new Error(opened.error.message);
  const paneId = opened.value.pane.paneId;
  const specs: ViewSpec[] = [];
  const setTitle = vi.fn<(title: string, badge?: PaneBadge) => void>();
  const host = {
    paneId,
    hub: {
      subscribe: <S extends ViewSpec>(spec: S, cb: (snap: ViewSnapshotFor<S>) => void) => {
        specs.push(spec);
        if (spec.kind === "stats.cost") {
          cb({ ...spec, status, data, error: status === "error" ? "forbidden" : null } as unknown as ViewSnapshotFor<S>);
        }
        return () => {};
      },
      touch: vi.fn(),
    },
    configurePane: (patch: Parameters<NonNullable<CanvasBoxHost["configurePane"]>>[0]) => store.getState().configurePane(paneId, patch),
    getState: () => undefined,
    setState: () => {},
    setTitle,
    setReadiness: vi.fn(),
  } as unknown as CanvasBoxHost;
  function Live() {
    const pane = useWorkspace((s) => s.panes[paneId]);
    return pane ? <CostPreset pane={pane} host={host} /> : null;
  }
  render(
    <WorkspaceContext.Provider value={store}>
      <Live />
    </WorkspaceContext.Provider>,
  );
  return { store, paneId, specs, setTitle, host };
}

describe("axe.cost preset", () => {
  it("keeps the runtime key and shows its current display name as text", () => {
    const agent = [{ ...DATA.breakdowns.agent[0], display_name: "Claude <team@example.com>" }];
    const data = { ...DATA, breakdowns: { agent } };
    expect(decodeCost(data)?.breakdowns.agent).toEqual(agent);
    setup(data);
    fireEvent.click(screen.getByRole("radio", { name: "Runtime" }));
    expect(screen.getByText("Claude <team@example.com>")).toBeTruthy();
  });

  it("decodes the cost reply defensively and folds the tail into Other", () => {
    expect(decodeCost(null)).toBeNull();
    expect(decodeCost({ total: null })).toBeNull();
    const v = decodeCost({ total: { cost: "x" }, breakdowns: { model: [{ key: 1 }, { key: "a", cost: 2 }] } })!;
    expect(v.total.cost).toBe(0);
    expect(v.breakdowns.model).toEqual([{ key: "a", cost: 2, runs: 0 }]);
    expect(v.buckets).toEqual([]);

    const rows = Array.from({ length: 8 }, (_, i) => ({ key: `m${i}`, cost: 8 - i, runs: 1 }));
    const top = topRows(rows, 4);
    expect(top.map((r) => r.key)).toEqual(["m0", "m1", "m2", "Other (5)"]);
    expect(top[3]!.cost).toBe(5 + 4 + 3 + 2 + 1);
    expect([sharePct(0), sharePct(0.003), sharePct(0.49)]).toEqual(["0%", "<1%", "49%"]);
  });

  it("shows spend, runs, tasks done, the daily series and the model breakdown for 7 days", () => {
    const { paneId, specs, setTitle } = setup();
    expect(specs).toEqual([{ kind: "stats.cost", since: "7d", stepDays: 1 }]);
    expect(setTitle).toHaveBeenLastCalledWith("Last 7 days");
    const total = screen.getByTestId(`cost-total-${paneId}`);
    expect(total.textContent).toContain("$412.50");
    expect(total.textContent).toContain("120");
    expect(total.textContent).toContain("$10.00");
    expect(total.textContent).toContain("2 runs have no recorded usage");
    expect(screen.getByTestId(`cost-series-${paneId}`).querySelectorAll("rect")).toHaveLength(7);
    const bars = within(screen.getByTestId(`cost-breakdown-${paneId}`)).getAllByRole("listitem");
    expect(bars.map((b) => b.querySelector("span")?.textContent)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "gpt-5.5"]);
    expect(bars[0]!.textContent).toContain("73%");
  });

  it("changes range and breakdown through pane config", () => {
    const { store, paneId, specs, setTitle } = setup();
    fireEvent.click(screen.getByRole("radio", { name: "30d" }));
    expect(store.getState().panes[paneId]!.config.range).toBe("30d");
    expect(specs.at(-1)).toEqual({ kind: "stats.cost", since: "30d", stepDays: 1 });
    expect(setTitle).toHaveBeenLastCalledWith("Last 30 days");

    fireEvent.click(screen.getByRole("radio", { name: "24h" }));
    expect(specs.at(-1)).toEqual({ kind: "stats.cost", since: "24h" });

    fireEvent.click(screen.getByRole("radio", { name: "Bot" }));
    expect(store.getState().panes[paneId]!.config.breakdown).toBe("bot");
    const bars = within(screen.getByTestId(`cost-breakdown-${paneId}`)).getAllByRole("listitem");
    expect(bars.map((b) => b.querySelector("span")?.textContent)).toEqual(["bot:axe-os"]);
  });

  it("shows an error with a retry and no invented numbers", () => {
    const { host, setTitle } = setup(null, "error");
    expect(screen.getByText(/Unable to load cost: forbidden/)).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(host.hub.touch).toHaveBeenCalledWith("stats", { force: true });
    expect(setTitle).toHaveBeenLastCalledWith("Last 7 days", { text: "Error", tone: "danger" });
  });
});
