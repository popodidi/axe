// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeRuns, type RefsBatchSnapshot, type RunsListSnapshot, type ViewSnapshotFor, type ViewSpec } from "@axe-os/data-hub";
import type { BotRun, TaskRun } from "@axe-os/api-types";
import type { CanvasBoxHost, PaneBadge } from "../../../shared/canvas/contract";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { HudContext, createHud } from "../../hud-store";
import { WorkspaceContext, createWorkspaceStore, useWorkspace } from "../../workspace-store";
import { ToastProvider } from "@axe-os/ui";
import { LinkDispatchProvider } from "../link-context";
import { contextLabel, runCounts, RunsPreset } from "./runs-preset";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

const NOW = Date.parse("2026-12-21T10:00:00Z");

function taskRun(id: number, over: Partial<TaskRun> = {}): TaskRun {
  return {
    id,
    task_id: 4262,
    agent: "claude-1",
    mode: "fresh",
    session_id: null,
    claim: "dispatch:x",
    started_at: "2026-12-21T09:00:00Z",
    ended_at: "2026-12-21T09:20:00Z",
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
    agent: "codex-1",
    mode: "resume",
    session_id: null,
    claim: "bot:x",
    started_at: "2026-12-21T09:30:00Z",
    ended_at: "2026-12-21T09:31:00Z",
    exit_code: 0,
    stop_reason: "exit",
    log_path: "/l",
    current_activity: null,
    last_activity_at: null,
    live: false,
    dispatcher: "node-1",
    context: "axe_chat:12",
    ...over,
  };
}

const TASK_RUNS = [
  taskRun(7694, { started_at: "2026-12-21T09:55:00Z", ended_at: null, exit_code: null, end_reason: null, live: true, current_activity: "Bash: npm test" }),
  taskRun(7690, { task_id: 4100, started_at: "2026-12-21T08:00:00Z", exit_code: 1 }),
  taskRun(7680, { task_id: 4101, started_at: "2026-12-21T07:00:00Z", exit_code: null, end_reason: "reconciled" }),
];
const BOT_RUNS = [botRun(9554), botRun(9553, { bot: "tn-cos", context: "background", started_at: "2026-12-21T06:00:00Z" })];

function setup({ error }: { error?: string } = {}) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const api = new MockApi();
  const hud = createHud({ form: "side", chatId: 1 });
  const store = createWorkspaceStore();
  const opened = store.getState().openAutoSplitPane({ widgetId: "axe.runs", bindings: {} });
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
        if (spec.kind === "runs.list") {
          const snap: RunsListSnapshot = error
            ? { ...spec, status: "error", runs: [], error }
            : { ...spec, status: "ready", runs: mergeRuns(TASK_RUNS, BOT_RUNS, spec), error: null };
          cb(snap as ViewSnapshotFor<S>);
        }
        if (spec.kind === "refs.batch") {
          const refs: RefsBatchSnapshot["refs"] = {};
          for (const r of spec.refs) refs[r] = { ref: r, found: true, kind: "task", title: `Title of ${r}` };
          cb({ kind: "refs.batch", status: "ready", refs, error: null } as ViewSnapshotFor<S>);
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
    return pane ? <RunsPreset pane={pane} host={host} /> : null;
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
  return { ...utils, api, hud, store, paneId, specs, setTitle, touch };
}

afterEach(() => vi.useRealTimers());

describe("axe.runs preset", () => {
  it("names contexts and counts running, task, bot and failed runs", () => {
    expect(contextLabel("background")).toBe("Background");
    expect(contextLabel("axe_chat:12")).toBe("Chat 12");
    expect(contextLabel("telegram:-100")).toBe("Telegram");
    const all = mergeRuns(TASK_RUNS, BOT_RUNS, { kind: "runs.list" });
    expect(runCounts(all)).toEqual({ running: 1, task: 1, bot: 0, failed: 1 });
  });

  it("shows task and bot runs newest first with titles, outcomes as text tone and a live activity line", () => {
    const { paneId, specs, setTitle } = setup();
    const rows = within(screen.getByTestId(`runs-list-${paneId}`)).getAllByRole("button");
    expect(rows.map((r) => r.getAttribute("data-testid"))).toEqual([
      "runs-row-task-7694",
      "runs-row-bot-9554",
      "runs-row-task-7690",
      "runs-row-task-7680",
      "runs-row-bot-9553",
    ]);
    expect(rows[0]!.textContent).toContain("#4262");
    expect(rows[0]!.textContent).toContain("Title of task:4262");
    expect(rows[0]!.textContent).toContain("Bash: npm test");
    expect(rows[0]!.textContent).toContain("Running");
    expect(rows[0]!.textContent).toContain("5m 00s");
    expect(rows[1]!.textContent).toContain("cos");
    expect(rows[1]!.textContent).toContain("Chat 12");
    expect(rows[2]!.getAttribute("data-outcome")).toBe("failed");
    expect(rows[3]!.getAttribute("data-outcome")).toBe("interrupted");
    // Status is text, a dot and tone, never a colored left border (no inline styles at all).
    for (const r of rows) expect(r.getAttribute("style")).toBeNull();

    expect(screen.getByTestId(`runs-strip-${paneId}`).textContent).toBe("Running1In tasks1In bots0Failed1");
    expect(setTitle).toHaveBeenLastCalledWith("All", { text: "1 running", tone: "info" });
    expect(specs).toContainEqual({ kind: "runs.list", limit: 100 });
    expect(specs).toContainEqual({ kind: "refs.batch", refs: ["task:4100", "task:4101", "task:4262"] });
    // No action buttons and no CLI hints in the read-only view.
    expect(screen.queryByText(/axe (task|bot) /)).toBeNull();
  });

  it("filters through pane config: running, failed and one source", () => {
    const { store, paneId, setTitle } = setup();
    const ids = () => screen.queryAllByTestId(/^runs-row-/).map((r) => r.getAttribute("data-testid"));
    fireEvent.click(screen.getByRole("radio", { name: "Running" }));
    expect(store.getState().panes[paneId]!.config.filter).toBe("running");
    expect(ids()).toEqual(["runs-row-task-7694"]);
    fireEvent.click(screen.getByRole("radio", { name: "Failed" }));
    expect(ids()).toEqual(["runs-row-task-7690"]);
    act(() => {
      store.getState().configurePane(paneId, { mode: "patch", config: { filter: "all", source: "bot" } });
    });
    expect(ids()).toEqual(["runs-row-bot-9554", "runs-row-bot-9553"]);
    expect(setTitle).toHaveBeenLastCalledWith("All · Bot runs", { text: "1 running", tone: "info" });
    act(() => {
      store.getState().configurePane(paneId, { mode: "patch", config: { filter: "running" } });
    });
    expect(screen.getByRole("status").textContent).toContain("Nothing is running.");
    fireEvent.click(screen.getByRole("button", { name: "Show all runs" }));
    expect(store.getState().panes[paneId]!.config).toMatchObject({ filter: "all", source: "all" });
  });

  it("previews a task run on its Runs tab with the run selected; ⌘-click opens that in a sibling pane, then reuses it", async () => {
    const { store, hud, paneId } = setup();
    fireEvent.click(screen.getByTestId("runs-row-task-7694"));
    await act(async () => {});
    expect(hud.getState().preview).toMatchObject({
      kind: "task",
      taskId: 4262,
      view: { config: { tab: "runs" }, uiState: { selectedRunId: 7694, selectedRunTaskId: 4262 } },
    });
    expect(Object.keys(store.getState().panes)).toEqual([paneId]);
    act(() => hud.getState().setPreview(null));

    fireEvent.click(screen.getByTestId("runs-row-task-7694"), { metaKey: true });
    await act(async () => {});
    const taskPanes = () => Object.values(store.getState().panes).filter((p) => p.widgetId === "axe.task");
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 4262 });
    expect(taskPanes()[0]!.config).toMatchObject({ tab: "runs" });
    expect(taskPanes()[0]!.uiState).toEqual({ selectedRunId: 7694, selectedRunTaskId: 4262 });
    expect(store.getState().panes[paneId]!.uiState).toMatchObject({ linkedPaneId: taskPanes()[0]!.paneId });
    expect(screen.getByTestId("runs-row-task-7694").hasAttribute("data-selected")).toBe(true);

    fireEvent.click(screen.getByTestId("runs-row-task-7690"), { metaKey: true });
    await act(async () => {});
    expect(taskPanes()).toHaveLength(1);
    expect(taskPanes()[0]!.bindings).toEqual({ taskId: 4100 });
    expect(taskPanes()[0]!.uiState).toEqual({ selectedRunId: 7690, selectedRunTaskId: 4100 });
    expect(screen.getByTestId("runs-row-task-7690").hasAttribute("data-selected")).toBe(true);
  });

  it("opens a task run in a new canvas tab on ⌘⇧-click, on its Runs tab", async () => {
    const { store } = setup();
    const before = store.getState().tabs.length;
    fireEvent.click(screen.getByTestId("runs-row-task-7690"), { metaKey: true, shiftKey: true });
    await act(async () => {});
    expect(store.getState().tabs).toHaveLength(before + 1);
    const pane = Object.values(store.getState().panes)[0]!;
    expect([pane.widgetId, pane.bindings, pane.config.tab]).toEqual(["axe.task", { taskId: 4100 }, "runs"]);
    expect(pane.uiState).toEqual({ selectedRunId: 7690, selectedRunTaskId: 4100 });
  });

  it("opens a bot run in the main chat with that bot, shown again when hidden", async () => {
    const { api, store, hud } = setup();
    act(() => {
      hud.getState().setChat(2);
      hud.getState().setForm("hidden");
    });
    const hubAction = vi.spyOn(api, "hubAction");
    fireEvent.click(screen.getByTestId("runs-row-bot-9554"));
    await act(async () => {});
    expect(hubAction).toHaveBeenCalledWith({ type: "pairChat", bot: "cos" });
    expect(hud.getState().form).toBe("side");
    expect(hud.getState().chatId).toBe(1);
    expect(Object.values(store.getState().panes).some((p) => p.widgetId === "axe.chat")).toBe(false);
  });

  it("shows an error with a retry", () => {
    const { touch, setTitle } = setup({ error: "403 forbidden" });
    expect(screen.getByText(/Unable to load runs: 403 forbidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("runs", { force: true });
    expect(setTitle).toHaveBeenLastCalledWith("All", { text: "Error", tone: "danger" });
  });
});
