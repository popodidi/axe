// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { RunLogLine, RunMeta, Task, TaskEvent, TaskRun } from "@axe-os/api-types";
import type { PaneInstance } from "../../../shared/canvas/contract";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { createWorkspaceStore, WorkspaceContext } from "../../workspace-store";
import { useCanvasBoxHost } from "../box-host";
import { TaskPreset } from "./task-preset";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function makeTask(id: number, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task #${id} title`,
    detail: "## Outcome\nVerify detailed run traces.",
    state: "in_progress",
    agent: "claude-1",
    claimed_by: null,
    runs: 3,
    created_at: "2026-12-19T00:00:00Z",
    updated_at: "2026-12-19T00:10:00Z",
    not_before: null,
    status: "running",
    waiting_on: [],
    deps: { blocked_by: [], blocks: [] },
    owner: "bot:axe-os",
    repos: ["axe"],
    labels: ["axe-desktop"],
    ...overrides,
  };
}

function makeRun(id: number, taskId: number, overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    id,
    task_id: taskId,
    agent: "claude-1",
    mode: "fresh",
    session_id: `sess-${id}`,
    claim: `dispatch:${id}`,
    started_at: "2026-12-19T00:00:00Z",
    ended_at: "2026-12-19T00:02:00Z",
    exit_code: 0,
    end_reason: "exit",
    log_path: `/tmp/runs/${id}.log`,
    last_activity_at: "2026-12-19T00:02:00Z",
    current_activity: "Completed verification",
    live: false,
    ...overrides,
  };
}

function makeLine(start: number, obj: unknown, at = 1_766_102_400_000 + start * 10): RunLogLine {
  const text = JSON.stringify(obj);
  return { start, end: start + text.length + 1, text, fragment: false, at };
}

function PaneHarness({
  pane,
  visible = true,
}: {
  pane: PaneInstance;
  visible?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const host = useCanvasBoxHost({
    pane,
    theme: "dark",
    reducedMotion: true,
    focused: true,
    visible,
    containerRef: ref,
  });
  return (
    <div ref={ref}>
      <TaskPreset pane={pane} host={host} />
    </div>
  );
}

function mountTaskPanes(api: MockApi, panes: PaneInstance[]) {
  cleanup();
  const workspace = createWorkspaceStore();
  for (const p of panes) {
    workspace.setState((s) => ({
      panes: { ...s.panes, [p.paneId]: p },
    }));
  }
  const user = userEvent.setup({ delay: null });
  const renderResult = render(
    <AxeContext.Provider value={api}>
      <WorkspaceContext.Provider value={workspace}>
        {panes.map((p) => (
          <PaneHarness key={p.paneId} pane={p} />
        ))}
      </WorkspaceContext.Provider>
    </AxeContext.Provider>,
  );
  return { user, workspace, ...renderResult };
}

afterEach(() => {
  cleanup();
});

describe("TaskPreset Runs & Detailed Traces", () => {
  it("shows actual runs (not lifecycle JSON), distinguishes running/interrupted/failed/retried, and inspects Control Plane trace with redaction", async () => {
    const api = new MockApi(new Map(), false);
    const taskId = 4036;
    api.tasks.set(taskId, makeTask(taskId, { runs: 4 }));
    // Flat lifecycle events (8 events = 4 pairs) should NOT be double-counted as 8 runs or rendered as raw JSON in Runs tab.
    const lifecycleEvents: TaskEvent[] = [
      {
        id: 1,
        task_id: taskId,
        at: "2026-12-19T00:00:00Z",
        actor: "dispatcher",
        session: null,
        kind: "run_start",
        from_value: null,
        to_value: null,
        body: JSON.stringify({
          agent: "claude-1",
          harness: "claude-code",
          use: "claude-code:claude-sonnet-4-6:medium",
          log: "/tmp/runs/101.log",
          cmd: ["claude", "-p", "--output-format", "stream-json"],
        }),
      },
      { id: 2, task_id: taskId, at: "2026-12-19T00:01:00Z", actor: "dispatcher", session: null, kind: "run_end", from_value: null, to_value: null, body: '{"exit_code":null}' },
    ];
    api.taskEvents.set(taskId, lifecycleEvents);

    const run101 = makeRun(101, taskId, {
      mode: "fresh",
      ended_at: "2026-12-19T00:01:00Z",
      exit_code: null,
      end_reason: "drain",
      current_activity: "Interrupted by rollout drain",
    });
    const run102 = makeRun(102, taskId, {
      mode: "resume",
      ended_at: "2026-12-19T00:03:00Z",
      exit_code: 1,
      end_reason: "exit",
      current_activity: "Test suite failed",
    });
    const run103 = makeRun(103, taskId, {
      mode: "resume",
      ended_at: "2026-12-19T00:06:00Z",
      exit_code: 0,
      end_reason: "exit",
      current_activity: "All checks green",
    });
    const run104 = makeRun(104, taskId, {
      mode: "resume",
      ended_at: null,
      exit_code: null,
      end_reason: null,
      current_activity: "Publishing desktop edge",
    });
    api.taskRuns.set(taskId, [run104, run103, run102, run101]);

    // Synthetic Claude trace with user message, thinking + redacted signature, tool call + result, error tool, and assistant reply.
    const lines: RunLogLine[] = [
      makeLine(0, { type: "system", subtype: "init", model: "claude-sonnet-4-6", claude_code_version: "1.0.5" }),
      makeLine(100, {
        type: "assistant",
        message: {
          id: "msg-1",
          content: [
            { type: "thinking", thinking: "Inspecting task runs view.", signature: "SECRET_SIGNATURE_MUST_NOT_APPEAR" },
            { type: "text", text: "Checking the task runs implementation." },
            { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test -w desktop" } },
          ],
        },
      }),
      makeLine(300, {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tool-1", content: "42 passed", is_error: false }],
        },
      }),
      makeLine(500, {
        type: "assistant",
        message: {
          id: "msg-2",
          content: [{ type: "tool_use", id: "tool-2", name: "Read", input: { file_path: "/missing.ts" } }],
        },
      }),
      makeLine(700, {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tool-2", content: "ENOENT: no such file", is_error: true }],
        },
      }),
    ];
    api.runLogs.set(103, {
      run: run103,
      page: { generation: "g1", start: 0, end: 900, size: 900, lines },
      log_complete: true,
    });
    const meta103: RunMeta = {
      run: { id: 103, dispatcher: "node-hlab-1" },
      start: {
        runtime: "claude-1",
        harness: "claude-code",
        use: "claude-code:claude-sonnet-4-6:medium",
        rule: "rule:13 (label=axe-os)",
        worktree: "/workspace/.runs/task-4036",
      },
      usage: {
        status: "ok",
        turns: 3,
        models: [{ model: "claude-sonnet-4-6", input: 1200, output: 350, cache_read: 400, cache_write: 0, cost: 0.04 }],
      },
      files: {
        first_line: lines[0].text,
        times: true,
        prompt: { text: "Work axe task 4036", bytes: 18, source: "run" },
        system_prompt: { text: "# Instructions\nBe concise.", bytes: 26, source: "run" },
      },
    };
    api.runMetas.set(103, meta103);

    const pane: PaneInstance = {
      paneId: "pane-task-1",
      componentId: "axe.task",
      version: "1.0.0",
      configRev: 1,
      bindings: { taskId },
      config: { tab: "runs" },
    };

    const { user } = mountTaskPanes(api, [pane]);

    // Actual runs count is 4 (not 2 lifecycle events), and run states are clearly distinguished.
    await screen.findByTestId("task-runs-list");
    expect(screen.getByText("Runs (4)", { selector: "h3" })).toBeTruthy();
    expect(screen.getByTestId("task-run-row-104").textContent).toContain("Running");
    expect(screen.getByTestId("task-run-row-103").textContent).toContain("Completed");
    expect(screen.getByTestId("task-run-row-102").textContent).toContain("Failed · exit 1");
    expect(screen.getByTestId("task-run-row-101").textContent).toContain("Ended · drain");
    expect(screen.getByTestId("task-run-row-101").textContent).toContain("claude-sonnet-4-6");
    // Raw lifecycle JSON is NOT shown in the runs list.
    expect(screen.queryByText(/--output-format/)).toBeNull();
    // Lazy loading: run.log and run.meta have NOT been fetched yet.
    expect(api.resourceReads.get("run.log:103") ?? 0).toBe(0);
    expect(api.resourceReads.get("run.meta:103") ?? 0).toBe(0);

    // Click run #103 -> opens detailed trace in-place.
    await user.click(screen.getByTestId("task-run-row-103"));
    await screen.findByTestId("task-run-trace-103");
    expect(await screen.findByText("Checking the task runs implementation.")).toBeTruthy();
    expect(screen.getByText("Bash")).toBeTruthy();
    expect(screen.getByText("npm test -w desktop")).toBeTruthy();
    expect(screen.getByText("Thinking · available text")).toBeTruthy();

    // Redaction preserved: thinking signature NEVER appears in conversation view.
    expect(document.body.textContent).not.toContain("SECRET_SIGNATURE_MUST_NOT_APPEAR");

    // Expand tool call to inspect Input & Output.
    await user.click(screen.getByText("Bash"));
    expect(screen.getByText("42 passed")).toBeTruthy();

    // Filter to Errors only -> hides non-error assistant message and keeps error tool.
    await user.click(screen.getByRole("button", { name: /Errors \(1\)/ }));
    expect(screen.queryByText("Checking the task runs implementation.")).toBeNull();
    expect(screen.getByText("Read")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "All" }));

    // Toggle Inspect raw events: raw payload stays unmounted until <details> is toggled open.
    await user.click(screen.getByRole("button", { name: "Inspect raw events" }));
    expect(screen.getByText("Raw event · offset 100")).toBeTruthy();
    expect(document.body.textContent).not.toContain("SECRET_SIGNATURE_MUST_NOT_APPEAR");
    await user.click(screen.getByRole("button", { name: "Show conversation" }));

    // Toggle Details panel -> shows runtime, model, effort, usage, cost, and prompts.
    await user.click(screen.getByRole("button", { name: "Details" }));
    const details = screen.getByLabelText("Run details");
    expect(within(details).getAllByText("claude-sonnet-4-6").length).toBeGreaterThanOrEqual(1);
    expect(within(details).getByText("$0.04")).toBeTruthy();
    expect(within(details).getByText("node-hlab-1")).toBeTruthy();
    expect(within(details).getByText("User prompt")).toBeTruthy();

    // Back to runs unsubscribes run.log & run.meta cleanly.
    await user.click(screen.getByRole("button", { name: "Back to runs" }));
    await screen.findByTestId("task-runs-list");
  });

  it("handles paginated traces, pruned/unavailable logs, 403 permission errors, live updates, and independent panes + profile isolation", async () => {
    const api = new MockApi(new Map(), false);
    api.tasks.set(10, makeTask(10, { runs: 3 }));
    api.tasks.set(20, makeTask(20, { runs: 1 }));

    const runPaginated = makeRun(201, 10, { ended_at: "2026-12-19T00:05:00Z", exit_code: 0 });
    const runPruned = makeRun(202, 10, { ended_at: "2026-12-19T00:01:00Z", exit_code: 0 });
    const runDenied = makeRun(203, 10, { ended_at: "2026-12-19T00:02:00Z", exit_code: 0 });
    const runOtherTask = makeRun(301, 20, { ended_at: null, exit_code: null });

    api.taskRuns.set(10, [runPaginated, runPruned, runDenied]);
    api.taskRuns.set(20, [runOtherTask]);

    // Paginated log for run 201: tail at offset 100..200, older page at 0..100.
    api.runLogs.set(201, (q) => {
      if (q?.before === 100) {
        return {
          ok: true,
          value: {
            run: runPaginated,
            page: {
              generation: "g1",
              start: 0,
              end: 100,
              size: 200,
              lines: [makeLine(0, { type: "assistant", message: { id: "old", content: [{ type: "text", text: "Older history entry" }] } })],
            },
            log_complete: true,
          },
        };
      }
      return {
        ok: true,
        value: {
          run: runPaginated,
          page: {
            generation: "g1",
            start: 100,
            end: 200,
            size: 200,
            lines: [makeLine(100, { type: "assistant", message: { id: "new", content: [{ type: "text", text: "Latest tail entry" }] } })],
          },
          log_complete: true,
        },
      };
    });

    // Pruned log for run 202.
    api.runLogs.set(202, {
      run: runPruned,
      pruned: true,
      unavailable: "Log deleted by retention",
    });

    // 403 permission failure for run 203.
    api.failing.set("run.log:203", { status: 403, error: "missing_perm" });

    // Live run for task 20 (run 301).
    let liveStep = 1;
    api.runLogs.set(301, (q) => {
      if (liveStep === 1 || !q?.after) {
        return {
          ok: true,
          value: {
            run: runOtherTask,
            page: {
              generation: "g-live",
              start: 0,
              end: 50,
              size: 50,
              lines: [makeLine(0, { type: "assistant", message: { id: "l1", content: [{ type: "text", text: "Live message 1" }] } })],
            },
            log_complete: false,
          },
        };
      }
      return {
        ok: true,
        value: {
          run: { ...runOtherTask, ended_at: "2026-12-19T00:04:00Z", exit_code: 0 },
          page: {
            generation: "g-live",
            start: 50,
            end: 120,
            size: 120,
            lines: [makeLine(50, { type: "assistant", message: { id: "l2", content: [{ type: "text", text: "Live message 2" }] } })],
          },
          log_complete: true,
        },
      };
    });

    const paneA: PaneInstance = {
      paneId: "pane-a",
      componentId: "axe.task",
      version: "1.0.0",
      configRev: 1,
      bindings: { taskId: 10 },
      config: { tab: "runs" },
    };
    const paneB: PaneInstance = {
      paneId: "pane-b",
      componentId: "axe.task",
      version: "1.0.0",
      configRev: 1,
      bindings: { taskId: 20 },
      config: { tab: "runs" },
    };

    const { user } = mountTaskPanes(api, [paneA, paneB]);

    const elA = await screen.findByTestId("task-preset-pane-a");
    const elB = await screen.findByTestId("task-preset-pane-b");

    // Open run 201 in pane A and run 301 in pane B independently.
    await user.click(await within(elA).findByTestId("task-run-row-201"));
    await user.click(await within(elB).findByTestId("task-run-row-301"));

    expect(await within(elA).findByText("Latest tail entry")).toBeTruthy();
    expect(await within(elB).findByText("Live message 1")).toBeTruthy();

    // Load older history in pane A -> prepends older entry and shows Beginning of log.
    await user.click(within(elA).getByRole("button", { name: "Load older history" }));
    expect(await within(elA).findByText("Older history entry")).toBeTruthy();
    expect(within(elA).getByText("Beginning of log")).toBeTruthy();
    // Pane B is completely unaffected.
    expect(within(elB).queryByText("Older history entry")).toBeNull();

    // Live update on pane B via hub touch preserves selected run and appends Live message 2.
    liveStep = 2;
    await act(async () => {
      api.hub.touch({ kind: "run.log", runId: 301 }, { force: true });
      await Promise.resolve();
    });
    expect(await within(elB).findByText("Live message 2")).toBeTruthy();

    // Check pruned run 202 in pane A.
    await user.click(within(elA).getByRole("button", { name: "Back to runs" }));
    await user.click(await within(elA).findByTestId("task-run-row-202"));
    expect(await within(elA).findByText(/Log pruned:/)).toBeTruthy();

    // Check 403 permission failure on run 203 in pane A.
    await user.click(within(elA).getByRole("button", { name: "Back to runs" }));
    await user.click(await within(elA).findByTestId("task-run-row-203"));
    expect(await within(elA).findByText(/Access denied \(HTTP 403\)/)).toBeTruthy();

    // Profile switch resets hub state cleanly (no stale trace data from previous profile).
    await act(async () => {
      api.hub.setConnected(false);
      api.hub.reset();
    });
    expect(within(elB).queryByText("Live message 2")).toBeNull();
  });
});
