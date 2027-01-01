// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectTasks, sortAsks, type AsksListSnapshot, type TasksListSnapshot, type ViewSnapshotFor, type ViewSpec } from "@axe-os/data-hub";
import type { Ask, TaskSummary } from "@axe-os/api-types";
import type { CanvasBoxHost, PaneBadge } from "@axe-os/client-core";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { HudContext, createHud } from "../../hud-store";
import { WorkspaceContext, createWorkspaceStore, useWorkspace } from "../../workspace-store";
import { ToastProvider } from "@axe-os/ui";
import { LinkDispatchProvider } from "../link-context";
import { attentionQueue } from "@axe-os/client-core/overviews";
import { AttentionPreset } from "./attention-preset";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

afterEach(cleanup);

const NOW = Date.parse("2026-12-21T10:00:00Z");

function task(id: number, over: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    title: `Task ${id}`,
    state: "escalated",
    agent: null,
    claimed_by: null,
    runs: 1,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-21T00:00:00Z",
    not_before: null,
    status: "escalated",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    owner: "bot:axe-os",
    repos: [],
    labels: [],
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
    at: "2026-12-21T08:00:00Z",
    summary: `Summary ${id}`,
    question: `Question ${id}`,
    rating: null,
    rated_by: null,
    rated_at: null,
    ...over,
  };
}

const TASKS = [
  task(4300, { title: "Pick a database", updated_at: "2026-12-21T09:00:00Z" }),
  task(4301, { title: "Runtime login broke", updated_at: "2026-12-19T09:00:00Z" }),
  task(4302, { title: "Merge the canvas PR", updated_at: "2026-12-21T07:00:00Z" }),
  task(4303, { title: "Shipped", state: "done" }),
];

const ASKS = [
  ask("t4300.1", { kind: "escalation", task: 4300, category: "decision", question: "Postgres or SQLite?", at: "2026-12-21T09:00:00Z" }),
  ask("t4301.1", { kind: "escalation", task: 4301, category: "stuck", question: "Old ask", at: "2026-12-19T09:00:00Z" }),
  ask("t4301.2", { kind: "escalation", task: 4301, category: "access", question: "Needs a login", at: "2026-12-20T09:00:00Z" }),
  ask("t4302.1", { kind: "escalation", task: 4302, category: "approval", question: "Merge at abc123?", at: "2026-12-21T07:00:00Z" }),
  ask("m1", { at: "2026-12-21T09:30:00Z", category: "choice", question: "Pick a name" }),
  ask("m2", { at: "2026-12-21T09:40:00Z", task: 4300, question: "About an escalated task" }),
  ask("m3", { at: "2026-12-21T09:50:00Z", rating: "needed" }),
  ask("m4", { at: "2026-12-20T09:50:00Z", task: 4303, bot: "tn-cos", category: "digest", question: "Done task card" }),
];

function setup({ error, asks = ASKS }: { error?: string; asks?: Ask[] } = {}) {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  const api = new MockApi();
  const hud = createHud({ form: "side", chatId: 1 });
  const store = createWorkspaceStore();
  const opened = store.getState().openAutoSplitPane({ widgetId: "axe.attention", bindings: {} });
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
        if (spec.kind === "asks.list") {
          const snap: AsksListSnapshot = { ...spec, status: "ready", asks: sortAsks(asks, spec), error: null };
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
    return pane ? <AttentionPreset pane={pane} host={host} /> : null;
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

describe("axe.attention preset", () => {
  it("queues decisions and approvals first, then the longest waiting; cards exclude rated ones and escalated tasks", () => {
    const { escalated, cards } = attentionQueue(TASKS, ASKS);
    expect(escalated.map((e) => [e.task.id, e.ask?.id])).toEqual([
      [4302, "t4302.1"],
      [4300, "t4300.1"],
      [4301, "t4301.2"],
    ]);
    expect(cards.map((c) => c.id)).toEqual(["m1", "m4"]);
    // With no asks, escalated tasks still show, by how long they waited.
    expect(attentionQueue(TASKS, []).escalated.map((e) => e.task.id)).toEqual([4301, 4302, 4300]);
  });

  it("shows the escalated queue with what each asked, the unrated cards, counts and a header badge", () => {
    const { paneId, specs, setTitle } = setup();
    const esc = within(screen.getByTestId(`attention-escalated-${paneId}`)).getAllByRole("button");
    expect(esc.map((r) => r.getAttribute("data-testid"))).toEqual(["attention-task-4302", "attention-task-4300", "attention-task-4301"]);
    expect(esc[0]!.textContent).toContain("Merge the canvas PR");
    expect(esc[0]!.textContent).toContain("Merge at abc123?");
    expect(esc[0]!.textContent).toContain("Approval");
    expect(esc[0]!.textContent).toContain("axe-os");
    expect(esc[2]!.textContent).toContain("Needs a login");
    for (const r of esc) expect(r.getAttribute("style")).toBeNull();
    const cards = within(screen.getByTestId(`attention-cards-${paneId}`)).getAllByRole("button");
    expect(cards.map((r) => r.getAttribute("data-testid"))).toEqual(["attention-card-m1", "attention-card-m4"]);
    expect(cards[0]!.textContent).toContain("Pick a name");
    expect(cards[0]!.textContent).toContain("Choice");

    expect(screen.getByTestId(`attention-strip-${paneId}`).textContent).toBe("Escalated3Decisions2Cards2Oldest25h ago");
    expect(setTitle).toHaveBeenLastCalledWith("Asks · 7d", { text: "3 escalated", tone: "danger" });
    expect(specs).toContainEqual({ kind: "tasks.list", state: "escalated" });
    expect(specs).toContainEqual({ kind: "asks.list", since: "7d" });
    expect(screen.queryByText(/axe (task|ask) /)).toBeNull();
  });

  it("changes the asks window through pane config", () => {
    const { store, paneId, specs } = setup();
    fireEvent.click(screen.getByRole("radio", { name: "30d" }));
    expect(store.getState().panes[paneId]!.config.since).toBe("30d");
    expect(specs).toContainEqual({ kind: "asks.list", since: "30d" });
  });

  it("previews an escalated task on click, opens it beside the view on ⌘-click and reuses that pane; a card opens its task or its bot's chat", async () => {
    const { api, store, hud } = setup();
    const taskPanes = () => Object.values(store.getState().panes).filter((p) => p.widgetId === "axe.task");
    fireEvent.click(screen.getByTestId("attention-task-4300"));
    await act(async () => {});
    expect(hud.getState().preview).toMatchObject({ kind: "task", taskId: 4300 });
    expect(taskPanes()).toHaveLength(0);
    act(() => hud.getState().setPreview(null));

    fireEvent.click(screen.getByTestId("attention-task-4300"), { metaKey: true });
    await act(async () => {});
    expect(taskPanes().map((p) => p.bindings)).toEqual([{ taskId: 4300 }]);
    expect(screen.getByTestId("attention-task-4300").getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByTestId("attention-card-m4"), { metaKey: true });
    await act(async () => {});
    expect(taskPanes().map((p) => p.bindings)).toEqual([{ taskId: 4303 }]);

    const hubAction = vi.spyOn(api, "hubAction");
    fireEvent.click(screen.getByTestId("attention-card-m1"));
    await act(async () => {});
    expect(hubAction).toHaveBeenCalledWith({ type: "pairChat", bot: "cos" });
  });

  it("says when nothing waits, and shows an error with a retry", () => {
    setup({ asks: [] });
    expect(screen.getByText("No unrated cards in the last 7d.")).toBeTruthy();
    cleanup();
    const { touch, setTitle } = setup({ error: "403 forbidden" });
    expect(screen.getByText(/Unable to load escalated tasks: 403 forbidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(touch).toHaveBeenCalledWith("tasks", { force: true });
    expect(touch).toHaveBeenCalledWith("asks", { force: true });
    expect(setTitle).toHaveBeenLastCalledWith("Asks · 7d", { text: "Error", tone: "danger" });
  });
});
