// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { eventually, settle } from "../test/render";
import { FakeMic, MockApi } from "../test/mock-api";
import { App } from "./app";
import { CMDK_OVERVIEWS, matchesOverviewQuery } from "@axe-os/client-core";
import { createHud } from "./hud-store";
import { openOverview } from "./link-router";
import { createWorkspaceStore } from "./workspace-store";

async function pickFromCmdk(query: string, name: RegExp, opts: { metaKey?: boolean; shiftKey?: boolean } = {}) {
  await settle();
  fireEvent.click(screen.getByTestId("chrome-search"));
  await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
  const cmdk = screen.getByTestId("cmdk");
  fireEvent.change(within(cmdk).getAllByRole("combobox")[0]!, { target: { value: query } });
  const option = await within(cmdk).findByRole("option", { name });
  fireEvent.click(option, opts);
}

describe("⌘K overview entries (axe.tasks, axe.cost, axe.runs, axe.attention)", () => {
  it("matches a whole word or a prefix of 4+ characters, so a bot named cos stays first", () => {
    const words = (id: string) => CMDK_OVERVIEWS.find((v) => v.overview === id)!.words;
    expect(matchesOverviewQuery("tasks", words("axe.tasks"))).toBe(true);
    expect(matchesOverviewQuery("task board", words("axe.tasks"))).toBe(true);
    expect(matchesOverviewQuery("t", words("axe.tasks"))).toBe(false);
    expect(matchesOverviewQuery("cos", words("axe.cost"))).toBe(false);
    expect(matchesOverviewQuery("usag", words("axe.cost"))).toBe(true);
    expect(matchesOverviewQuery("cost & usage", words("axe.cost"))).toBe(true);
    expect(matchesOverviewQuery("usage", words("axe.cost"))).toBe(true);
    expect(matchesOverviewQuery("spend money", words("axe.cost"))).toBe(false);
    expect(matchesOverviewQuery("", words("axe.cost"))).toBe(false);
    expect(matchesOverviewQuery("runs", words("axe.runs"))).toBe(true);
    expect(matchesOverviewQuery("activ", words("axe.runs"))).toBe(true);
    expect(matchesOverviewQuery("run", words("axe.runs"))).toBe(true);
    expect(matchesOverviewQuery("ru", words("axe.runs"))).toBe(false);
    expect(matchesOverviewQuery("attention", words("axe.attention"))).toBe(true);
    expect(matchesOverviewQuery("escal", words("axe.attention"))).toBe(true);
    expect(matchesOverviewQuery("asks", words("axe.attention"))).toBe(true);
    expect(matchesOverviewQuery("ask", words("axe.attention"))).toBe(false);
  });

  it("matches the Services, Fleet and Goals entries by their words", () => {
    const words = (id: string) => CMDK_OVERVIEWS.find((v) => v.overview === id)!.words;
    expect(matchesOverviewQuery("services", words("axe.services"))).toBe(true);
    expect(matchesOverviewQuery("cron", words("axe.services"))).toBe(true);
    expect(matchesOverviewQuery("daem", words("axe.services"))).toBe(true);
    expect(matchesOverviewQuery("fleet", words("axe.fleet"))).toBe(true);
    expect(matchesOverviewQuery("nodes", words("axe.fleet"))).toBe(true);
    expect(matchesOverviewQuery("runtimes", words("axe.fleet"))).toBe(true);
    expect(matchesOverviewQuery("goals", words("axe.goals"))).toBe(true);
    expect(matchesOverviewQuery("routines", words("axe.goals"))).toBe(true);
    expect(matchesOverviewQuery("go", words("axe.goals"))).toBe(false);
  });

  it("opens Services, Fleet and Goals panes from ⌘K", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const hud = createHud();
    render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await pickFromCmdk("services", /^Services/);
    await eventually(() => expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.services"]));
    await pickFromCmdk("fleet", /^Fleet/);
    await pickFromCmdk("routines", /^Goals/);
    await eventually(() =>
      expect(Object.values(workspace.getState().panes).map((p) => p.widgetId).sort()).toEqual(["axe.fleet", "axe.goals", "axe.services"]),
    );
  });

  it("opens Pulse from ⌘K, once per tab", async () => {
    expect(matchesOverviewQuery("live", CMDK_OVERVIEWS.find((v) => v.overview === "axe.pulse")!.words)).toBe(true);
    const workspace = createWorkspaceStore();
    render(<App api={new MockApi()} workspace={workspace} hud={createHud()} recorder={new FakeMic()} />);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    const widgets = () => Object.values(workspace.getState().panes).map((p) => p.widgetId);
    await pickFromCmdk("pulse", /^Pulse/);
    await eventually(() => expect(widgets()).toEqual(["axe.pulse"]));
    expect(await screen.findByTestId(/^pulse-preset-/)).toBeTruthy();
    await pickFromCmdk("pulse", /^Pulse/);
    expect(widgets()).toEqual(["axe.pulse"]);
  });

  it("opens Runs and Attention panes from ⌘K", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const hud = createHud();
    render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());
    await pickFromCmdk("runs", /^Runs/);
    await eventually(() => expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.runs"]));
    await pickFromCmdk("escalations", /^Attention/);
    await eventually(() =>
      expect(Object.values(workspace.getState().panes).map((p) => p.widgetId).sort()).toEqual(["axe.attention", "axe.runs"]),
    );
  });

  it("opens Tasks and Cost & Usage panes from ⌘K, reuses an open one, and opens a new tab on ⌘⇧-click", async () => {
    const api = new MockApi();
    const workspace = createWorkspaceStore();
    const hud = createHud();
    render(<App api={api} workspace={workspace} hud={hud} recorder={new FakeMic()} />);
    await eventually(() => expect(screen.getByTestId("hud")).toBeTruthy());

    await settle();
    fireEvent.click(screen.getByTestId("chrome-search"));
    await eventually(() => expect(screen.getByTestId("cmdk")).toBeTruthy());
    fireEvent.change(within(screen.getByTestId("cmdk")).getAllByRole("combobox")[0]!, { target: { value: "tasks" } });
    await within(screen.getByTestId("cmdk")).findByRole("option", { name: /^Tasks/ });
    // Enter opens the overview in the canvas, and the footer says so.
    expect(screen.getByTestId("cmdk").textContent).toContain("Open in canvas");
    fireEvent.keyDown(within(screen.getByTestId("cmdk")).getAllByRole("combobox")[0]!, { key: "Enter" });
    await eventually(() => expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.tasks"]));
    const tasksPane = Object.keys(workspace.getState().panes)[0]!;

    await pickFromCmdk("cost", /Cost & Usage/);
    await eventually(() =>
      expect(Object.values(workspace.getState().panes).map((p) => p.widgetId).sort()).toEqual(["axe.cost", "axe.tasks"]),
    );

    // Picking Tasks again focuses the open board instead of adding a pane.
    await pickFromCmdk("tasks", /^Tasks/);
    await eventually(() => expect(workspace.getState().focusedPaneId).toBe(tasksPane));
    expect(Object.keys(workspace.getState().panes)).toHaveLength(2);

    await pickFromCmdk("usage", /Cost & Usage/, { metaKey: true, shiftKey: true });
    await eventually(() => expect(workspace.getState().tabs).toHaveLength(2));
    expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.cost"]);
  });

  it("openOverview honors a split placement even when one is open", () => {
    const workspace = createWorkspaceStore();
    const hud = createHud({ form: "full" });
    const first = openOverview({ workspace, hud }, "axe.tasks");
    expect(first.ok && first.action === "pane" && first.position).toBe("fill");
    expect(hud.getState().form).toBe("side");
    const anchor = Object.keys(workspace.getState().panes)[0]!;
    const second = openOverview({ workspace, hud }, "axe.tasks", { splitPlacement: { anchorPaneId: anchor, position: "bottom" } });
    expect(second.ok && second.action === "pane" && second.position).toBe("bottom");
    expect(Object.values(workspace.getState().panes).map((p) => p.widgetId)).toEqual(["axe.tasks", "axe.tasks"]);
  });
});
