// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ToastProvider } from "@axe-os/ui";
import type { BotRun, RunLogLine, RunLogReply, RunMeta, TaskRun } from "@axe-os/api-types";
import type { RunSource } from "@axe-os/data-hub";
import type { PaneInstance } from "../../../shared/canvas/contract";
import { MockApi } from "../../../test/mock-api";
import { AxeContext } from "../../api";
import { createWorkspaceStore, useWorkspace, WorkspaceContext } from "../../workspace-store";
import { useCanvasBoxHost } from "../box-host";
import { PaneHeaderSlotContext } from "../pane-header-slot";
import { RunPreset } from "./run-preset";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterEach(cleanup);

const T0 = Date.parse("2026-12-28T10:00:00Z");
const common = { agent: "claude-1", mode: "fresh", session_id: null, claim: "c", started_at: "2026-12-28T10:00:00Z", ended_at: "2026-12-28T10:02:14Z", exit_code: 0, log_path: "/l", current_activity: null, last_activity_at: null, live: false };
const botRun = (id: number, over: Partial<BotRun> = {}): BotRun => ({ ...common, id, bot: "helper", stop_reason: "exit", dispatcher: "node:studio", context: "background", ...over });
const taskRun = (id: number, over: Partial<TaskRun> = {}): TaskRun => ({ ...common, id, task_id: 12, end_reason: "exit", ...over });
const LIVE = { ended_at: null, exit_code: null, live: true };

let offset = 0;
const line = (rec: unknown, at = 0): RunLogLine => {
  const text = JSON.stringify(rec);
  const start = offset;
  offset += text.length + 1;
  return { start, end: offset, text, fragment: false, at: T0 + at };
};
const says = (text: string, at = 0) => line({ type: "assistant", message: { id: `m${offset}`, content: [{ type: "text", text }] } }, at);
const calls = (id: string, name: string, input: unknown, at = 0) => line({ type: "assistant", message: { id: `m${offset}`, content: [{ type: "tool_use", id, name, input }] } }, at);
const result = (id: string, content: string, at = 0, is_error = false) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } }, at);
const reply = (run: TaskRun | BotRun, lines: RunLogLine[]): RunLogReply => ({
  run,
  page: { generation: "g", start: lines[0]?.start ?? 0, end: lines.at(-1)?.end ?? 0, size: lines.at(-1)?.end ?? 0, lines },
  log_complete: !!run.ended_at,
});

const META: RunMeta = {
  usage: { status: "ok", models: [{ model: "model-a", input: 1200, output: 350, cache_read: 40_000, cache_write: 0, cost: 0.42 }] },
  start: { runtime: "claude-1", harness: "claude-code", use: "claude-code:model-a:high" },
  files: {
    prompt: { text: "Run 7 (fresh). Wakes:\n- [message #3 10:00] Tidy the list.\nFresh session. Your notes", bytes: 14_336 },
    system_prompt: { text: "# Rules\nBe brief.", bytes: 65_536 },
  },
};

function pane(source: RunSource, runId: number, paneId = `p-${source}`): PaneInstance {
  return { paneId, widgetId: "axe.run", version: "1.0.0", configRev: 1, bindings: { source, runId }, config: {} };
}

function Harness({ pane: given }: { pane: PaneInstance }) {
  const p = useWorkspace((w) => w.panes[given.paneId]) ?? given;
  const ref = useRef<HTMLDivElement>(null);
  const [head, setHead] = useState<HTMLElement | null>(null);
  const host = useCanvasBoxHost({ pane: p, theme: "dark", reducedMotion: true, focused: true, visible: true, containerRef: ref });
  return (
    <div ref={ref}>
      <div ref={setHead} />
      <PaneHeaderSlotContext.Provider value={{ primaryEl: head as HTMLDivElement, extraActionsEl: head as HTMLDivElement, setHasCustomPrimary: () => {}, setHasExtraActions: () => {} }}>
        <RunPreset pane={p} host={host} />
      </PaneHeaderSlotContext.Provider>
    </div>
  );
}

function show(api: MockApi, ...panes: PaneInstance[]) {
  const workspace = createWorkspaceStore();
  const byId = Object.fromEntries(panes.map((p) => [p.paneId, p]));
  workspace.setState((s) => ({ panes: byId, tabs: s.tabs.map((t) => (t.id === s.activeTabId ? { ...t, panes: byId } : t)) }));
  const view = render(
    <AxeContext.Provider value={api}>
      <WorkspaceContext.Provider value={workspace}>
        <ToastProvider>
          {panes.map((p) => (
            <Harness key={p.paneId} pane={p} />
          ))}
        </ToastProvider>
      </WorkspaceContext.Provider>
    </AxeContext.Provider>,
  );
  return { ...view, workspace };
}
const kinds = () => [...document.querySelectorAll("li[data-kind]")].map((e) => e.getAttribute("data-kind"));

describe("the run view", () => {
  it("shows a bot run: what started it, then words and steps in order; a step opens to its input and output", async () => {
    const api = new MockApi(new Map(), false);
    api.runLogs.set("bot:7", reply(botRun(7), [
      says("Checking the list first.", 1000),
      calls("t1", "Bash", { command: "ls -la", description: "List the files" }, 2000),
      result("t1", "a.txt\nb.txt", 2400),
      line({ type: "assistant", message: { id: "th", content: [{ type: "thinking", thinking: "Two files.", signature: "SIG" }] } }, 3000),
      calls("t2", "Read", { file_path: "/w/missing.ts" }, 4000),
      result("t2", "no such file", 4100, true),
      says("Done.", 5000),
    ]));
    api.runMetas.set("bot:7", META);
    const { workspace } = show(api, pane("bot", 7));
    expect(await screen.findByText("Checking the list first.")).toBeTruthy();
    expect((await screen.findByTestId("run-start")).textContent).toBe("Started by your messageTidy the list.");
    expect(kinds()).toEqual(["start", "message", "tool", "thinking", "tool", "message"]);

    const step = screen.getByRole("button", { name: /List the files/ });
    expect(step.textContent).toContain("0.4s");
    expect(screen.queryByText(/a\.txt/)).toBeNull();
    fireEvent.click(step);
    expect(screen.getByText(/ls -la/).textContent).toBe("$ ls -la\na.txt\nb.txt");
    fireEvent.click(step);
    expect(screen.queryByText(/a\.txt/)).toBeNull();
    expect(document.body.textContent).not.toContain("SIG");
    expect(workspace.getState().titles["p-bot"]).toMatchObject({ title: "helper · run #7", badge: { text: "Done" } });

    // View only: no control of the run anywhere.
    expect(screen.queryByRole("button", { name: /stop|cancel|kill|pause/i })).toBeNull();
  });

  it("filters to messages, tools and errors", async () => {
    const api = new MockApi(new Map(), false);
    api.runLogs.set("task:7", reply(taskRun(7), [says("Hello."), calls("t1", "Grep", { pattern: "x" }), result("t1", "none"), calls("t2", "Grep", { pattern: "y" }), result("t2", "bad", 0, true)]));
    show(api, pane("task", 7));
    await screen.findByText("Hello.");
    const pick = (name: RegExp) => fireEvent.click(within(screen.getByRole("group", { name: "Show" })).getByRole("button", { name }));
    pick(/Messages/);
    expect(kinds()).toEqual(["start", "message"]);
    pick(/Tools/);
    expect(kinds()).toEqual(["tool", "tool"]);
    pick(/Errors\s*1/);
    expect(kinds()).toEqual(["tool"]);
    pick(/All/);
    expect(kinds()).toHaveLength(4);
  });

  it("shows details: run, runtime, usage and prompts, and a prompt in full", async () => {
    const api = new MockApi(new Map(), false);
    api.runLogs.set("bot:7", reply(botRun(7), [says("Hi.")]));
    api.runMetas.set("bot:7", META);
    show(api, pane("bot", 7));
    await screen.findByText("Hi.");
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = screen.getByLabelText("Run details");
    for (const t of ["Your message", "Fresh session", "2m 14s", "claude-1", "model-a", "high", "studio", "$0.42", "1.2k", "350", "40k", "64 KB", "14 KB"]) {
      expect(within(details).getByText(t), t).toBeTruthy();
    }
    fireEvent.click(within(details).getByRole("button", { name: /System prompt/ }));
    expect(screen.getByRole("heading", { name: "Rules" })).toBeTruthy();
    expect(screen.queryByText("Hi.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to the run" }));
    expect(screen.getByText("Hi.")).toBeTruthy();
  });

  it("keeps a task run and a bot run with the same id apart", async () => {
    const api = new MockApi(new Map(), false);
    api.runLogs.set("task:7", reply(taskRun(7), [says("From the task.")]));
    api.runLogs.set("bot:7", reply(botRun(7, LIVE), [says("From the bot.")]));
    api.runMetas.set("task:7", { task: { id: 12, title: "Fix the list", state: "done" } });
    api.runMetas.set("bot:7", META);
    show(api, pane("task", 7), pane("bot", 7));
    const task = await screen.findByTestId("run-view-task-7");
    const bot = screen.getByTestId("run-view-bot-7");
    expect(await within(task).findByText("From the task.")).toBeTruthy();
    expect(await within(bot).findByText("From the bot.")).toBeTruthy();
    expect(within(task).queryByText("From the bot.")).toBeNull();
    expect(within(bot).queryByText("From the task.")).toBeNull();
    expect((await within(task).findByTestId("run-start")).textContent).toBe("Started for task #12Fix the list");
    expect((await within(bot).findByTestId("run-start")).textContent).toContain("Started by your message");
    expect([api.resourceReads.get("run.log:task:7"), api.resourceReads.get("run.log:bot:7")]).toEqual([1, 1]);
  });

  it("follows a live run: the running step is marked, new steps arrive, cost shows when it ends", async () => {
    const api = new MockApi(new Map(), false);
    const first = [says("Starting."), calls("t1", "Bash", { command: "sleep 9", description: "Wait a little" })];
    const more = [result("t1", "ok", 9000), says("All done.", 9500)];
    let ended = false;
    const live = botRun(7, LIVE);
    api.runLogs.set("bot:7", (q) => ({
      ok: true,
      value: q?.after === undefined ? reply(live, first) : { ...reply(ended ? botRun(7) : live, ended ? more : []), page: { generation: "g", start: q.after, end: ended ? more[1]!.end : q.after, size: more[1]!.end, lines: ended ? more : [] } },
    }));
    api.runMetas.set("bot:7", { ...META, usage: null });
    show(api, pane("bot", 7));
    const step = await screen.findByRole("button", { name: /Wait a little/ });
    expect(step.hasAttribute("data-live")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(within(await screen.findByLabelText("Run details")).getAllByText("When it ends")).toHaveLength(2);

    ended = true;
    api.runMetas.set("bot:7", META);
    await act(async () => api.hub.touch({ kind: "run.log", source: "bot", runId: 7 }, { force: true }));
    expect(await screen.findByText("All done.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Wait a little/ }).hasAttribute("data-live")).toBe(false);
    expect(await screen.findByText("$0.42")).toBeTruthy();
    expect(screen.queryByText("When it ends")).toBeNull();
  });

  it.each([
    ["pruned", "Log deleted", { run: botRun(7), pruned: true, unavailable: "Log pruned by the node's log retention" }],
    ["offline", "Machine offline", { run: botRun(7), unavailable: "Node unavailable", retryable: true }],
    ["starting", "Still starting", { run: botRun(7, LIVE), unavailable: "Log not registered on this node" }],
  ] as [string, string, RunLogReply][])("says when the log is %s", async (state, title, r) => {
    const api = new MockApi(new Map(), false);
    api.runLogs.set("bot:7", r);
    show(api, pane("bot", 7));
    const notice = await screen.findByTestId("run-notice");
    expect(notice.getAttribute("data-state")).toBe(state);
    expect(within(notice).getByText(title)).toBeTruthy();
  });

  it.each([
    ["denied", 403, "No access to this run"],
    ["missing", 404, "Run not found"],
  ] as const)("says when a run is %s", async (state, status, title) => {
    const api = new MockApi(new Map(), false);
    api.failing.set("run.log:bot:7", { status, error: "refused" });
    api.failing.set("run.meta:bot:7", { status, error: "refused" });
    const { workspace } = show(api, pane("bot", 7));
    const notice = await screen.findByTestId("run-notice");
    expect(notice.getAttribute("data-state")).toBe(state);
    expect(within(notice).getByText(title)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Details" }) as HTMLButtonElement).disabled).toBe(true);
    expect(workspace.getState().titles["p-bot"]?.badge?.text).toBe(title);
  });

  /** Runs 7 to 9 of one chat, 9 the latest. */
  const inChat = () => {
    const api = new MockApi(new Map(), false);
    const context = "axe_chat:12";
    for (const id of [7, 8, 9]) {
      const run = botRun(id, { context, started_at: `2026-12-28T0${id}:00:00Z` });
      api.botRuns.unshift(run);
      api.runLogs.set(`bot:${id}`, reply(run, [says(`Words of run ${id}.`)]));
    }
    api.botRuns.unshift(botRun(20, { context: "axe_chat:13", started_at: "2026-12-28T11:00:00Z" }));
    return { api, context };
  };
  const arrow = (name: "Older run" | "Newer run") => screen.getByRole("button", { name });
  const next = async (api: MockApi, context: string, id: number) => {
    const run = botRun(id, { context, started_at: "2026-12-28T12:00:00Z", ...LIVE });
    api.botRuns.unshift(run);
    api.runLogs.set(`bot:${id}`, reply(run, [says(`Words of run ${id}.`)]));
    await act(async () => api.emit({ type: "context_state_changed", chat_id: 12, bot: "helper", context }));
  };

  it("has arrows to the older and newer runs of its chat, and none for a run of no chat", async () => {
    const { api } = inChat();
    const { workspace, unmount } = show(api, pane("bot", 9));
    await screen.findByText("Words of run 9.");
    await waitFor(() => expect(arrow("Older run").getAttribute("aria-disabled")).toBeNull());
    expect(arrow("Newer run").getAttribute("aria-disabled")).toBe("true");
    const older = arrow("Older run");
    older.focus();
    fireEvent.click(older);
    fireEvent.click(await waitFor(() => (expect(screen.getByText("Words of run 8.")).toBeTruthy(), arrow("Older run"))));
    await screen.findByText("Words of run 7.");
    // The same buttons all along, so the keyboard stays on them.
    expect(document.activeElement).toBe(older);
    expect(older.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(older);
    expect(workspace.getState().panes["p-bot"]!.bindings).toEqual({ source: "bot", runId: 7 });
    // Not opened from its chat: the arrows do not make it follow.
    expect(workspace.getState().panes["p-bot"]!.config).toEqual({});
    fireEvent.click(arrow("Newer run"));
    await screen.findByText("Words of run 8.");
    unmount();

    api.runLogs.set("bot:5", reply(botRun(5), [says("In the background.")]));
    show(api, pane("bot", 5));
    await screen.findByText("In the background.");
    expect(screen.queryByRole("button", { name: "Older run" })).toBeNull();
  });

  it("a pane that follows its chat goes on to the next run, unless the reader went back", async () => {
    const { api, context } = inChat();
    const { workspace } = show(api, { ...pane("bot", 9), config: { follow: true } });
    await screen.findByText("Words of run 9.");
    await waitFor(() => expect(arrow("Older run").getAttribute("aria-disabled")).toBeNull());
    await next(api, context, 30);
    await screen.findByText("Words of run 30.");
    fireEvent.click(arrow("Older run"));
    await screen.findByText("Words of run 9.");
    expect(workspace.getState().panes["p-bot"]!.config).toEqual({ follow: false });
    await next(api, context, 31);
    await waitFor(() => expect(api.resourceReads.get("bot-runs.list")).toBeGreaterThan(2));
    expect(screen.getByText("Words of run 9.")).toBeTruthy();
    // Back at the latest it follows again.
    fireEvent.click(arrow("Newer run"));
    await screen.findByText("Words of run 30.");
    fireEvent.click(arrow("Newer run"));
    await screen.findByText("Words of run 31.");
    expect(workspace.getState().panes["p-bot"]!.config).toEqual({ follow: true });
    await next(api, context, 32);
    await screen.findByText("Words of run 32.");
  });

  it("loads earlier steps on request, and stops reading the log once closed", async () => {
    const api = new MockApi(new Map(), false);
    const run = taskRun(7, LIVE);
    const old = [says("The first words.")];
    const tail = [says("The last words.")];
    api.runLogs.set("task:7", (q) => ({ ok: true, value: q?.before !== undefined ? reply(run, old) : q?.after !== undefined ? { ...reply(run, []), page: { generation: "g", start: q.after, end: q.after, size: q.after, lines: [] } } : reply(run, tail) }));
    // `beginning` is known from the first line's offset, so the old page must start at 0.
    const shift = old[0]!.start;
    for (const l of [...old, ...tail]) {
      l.start -= shift;
      l.end -= shift;
    }
    const { unmount } = show(api, pane("task", 7));
    await screen.findByText("The last words.");
    expect(screen.queryByText("The first words.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier steps" }));
    expect(await screen.findByText("The first words.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load earlier steps" })).toBeNull();
    unmount();
    const reads = api.resourceReads.get("run.log:task:7");
    await act(() => new Promise((r) => setTimeout(r, 1300)));
    expect(api.resourceReads.get("run.log:task:7")).toBe(reads);
  });
});
