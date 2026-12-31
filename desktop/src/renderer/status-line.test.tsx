// @vitest-environment jsdom
/**
 * The chat's status line as the way to a run: the live step and time, the
 * last run when idle, and what each click opens. Synthetic runs only.
 */
import { act, fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { BotRun } from "@axe-os/api-types";
import { chatOf, MockApi } from "../test/mock-api";
import { eventually, mountApp } from "../test/render";

const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const runOf = (id: number, over: Partial<BotRun> = {}): BotRun => ({
  id, bot: "cos", agent: "claude-1", mode: "fresh", session_id: null, claim: "c", started_at: at(134_500), ended_at: null, exit_code: null, stop_reason: null,
  log_path: "/l", current_activity: "Reading the chat status line", last_activity_at: null, live: true, dispatcher: "node:mac", context: "axe_chat:1", ...over,
});
const ENDED = { live: false, exit_code: 0, stop_reason: "exit", started_at: "2026-12-20T10:00:00Z", ended_at: "2026-12-20T10:03:02Z" };

const line = () => screen.getByTestId("bot-status");
const button = () => within(line()).getByRole("button");
const logReads = (api: MockApi) => [...api.resourceReads.keys()].filter((k) => k.startsWith("run.log") || k.startsWith("run.meta"));
const changed = (api: MockApi, chat = 1) => act(async () => api.emit({ type: "context_state_changed", chat_id: chat, bot: "cos", context: `axe_chat:${chat}` }));
const setRuns = async (api: MockApi, status: string, ...runs: BotRun[]) => {
  api.chats[0] = { ...api.chats[0], status };
  api.botRuns = runs;
  await changed(api);
};

function open(status: string, ...runs: BotRun[]) {
  const api = new MockApi();
  api.chats[0] = { ...api.chats[0], status };
  api.botRuns = runs;
  return { api, ...mountApp(api) };
}

describe("the status line", () => {
  it("shows the live step and the time so far, and reads no log", async () => {
    const { api } = open("working", runOf(7));
    await eventually(() => expect(button().textContent).toMatch(/^cosWorking…Reading the chat status line2m 1[4-9]s$/));
    // Only the state is told, not each step or second.
    expect(within(line()).getByRole("status").textContent).toBe("cos Working…");
    expect(button().getAttribute("aria-label")).toBe("cos Working…, open this run");
    expect(button().closest('[role="status"],[aria-live]')).toBeNull();
    expect(logReads(api)).toEqual([]);
  });

  it("holds a step long enough to read, then shows the newest", async () => {
    const { api } = open("working", runOf(7, { current_activity: "Step one" }));
    await eventually(() => expect(line().textContent).toContain("Step one"));
    await setRuns(api, "working", runOf(7, { current_activity: "Step two" }));
    await eventually(() => expect(line().textContent).toContain("Step two"));
    const since = Date.now();
    const seen = new Set<string>();
    for (const step of ["Step three", "Step four", "Step five"]) {
      await setRuns(api, "working", runOf(7, { current_activity: step }));
      await act(() => new Promise((r) => setTimeout(r, 60)));
      seen.add(/Step \w+?(?=\d)/.exec(button().textContent!)![0]);
    }
    expect([...seen]).toEqual(["Step two"]);
    await act(() => new Promise((r) => setTimeout(r, 1550 - (Date.now() - since))));
    expect(line().textContent).toContain("Step five");
  });

  it("names the last run when idle", async () => {
    open("idle", runOf(7, ENDED));
    await eventually(() => expect(button().getAttribute("aria-label")).toBe("cos Idle, open the last run, 3m 02s"));
    expect(button().textContent).toBe("cosIdleLast run, 3m 02s");
  });

  it("is not a button before the first run, nor when the server refuses the list", async () => {
    const { api } = open("idle");
    await eventually(() => expect(api.resourceReads.get("bot-runs.list")).toBeGreaterThan(0));
    expect(within(line()).queryByRole("button")).toBeNull();
    expect(line().textContent).toContain("Idle");
  });

  it("does not open the last run while the new one is not known yet", async () => {
    const { api, hud } = open("idle", runOf(7, ENDED));
    await eventually(() => expect(button()).toBeTruthy());
    await setRuns(api, "working", runOf(7, ENDED));
    await eventually(() => expect(button().getAttribute("aria-disabled")).toBe("true"));
    fireEvent.click(button());
    expect(hud.getState().preview).toBeNull();
    await setRuns(api, "working", runOf(8), runOf(7, ENDED));
    await eventually(() => expect(button().getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(button());
    await eventually(() => expect(hud.getState().preview).toMatchObject({ kind: "run", source: "bot", runId: 8 }));
  });

  it("a thread's line opens the thread's run", async () => {
    const api = new MockApi();
    api.chats[0] = { ...api.chats[0], status: "working" };
    const root = api.messages.get(1)![0];
    const thread = chatOf(40, ["owner", "bot:cos"], { kind: "thread", parent_chat_id: 1, root_message_id: root.id, title: "Thread", status: "working" });
    api.chats.push(thread);
    api.botRuns = [runOf(9, { context: "axe_chat:40", current_activity: "In the thread" }), runOf(7, { current_activity: "In the chat" })];
    const { hud } = mountApp(api);
    await eventually(() => expect(line().textContent).toContain("In the chat"));
    act(() => hud.getState().openThread(40));
    await eventually(() => expect(screen.getAllByTestId("bot-status").some((l) => l.textContent?.includes("In the thread"))).toBe(true));
    const own = screen.getAllByTestId("bot-status").find((l) => l.textContent?.includes("In the thread"))!;
    fireEvent.click(within(own).getByRole("button"));
    await eventually(() => expect(hud.getState().preview).toMatchObject({ runId: 9 }));
  });

  it("two bots at work in one chat have a line each, and each opens its own run", async () => {
    const api = new MockApi();
    api.chats[0] = chatOf(1, ["owner", "bot:cos", "bot:ops"], { kind: "group", title: "Team", status: "working" });
    // The newest start comes first, so each run has its own.
    api.botRuns = [runOf(12, { bot: "ops", started_at: at(60_000), current_activity: "Checking the disks" }), runOf(11)];
    const { hud } = mountApp(api);
    await eventually(() => expect(screen.getAllByTestId("bot-status")).toHaveLength(2));
    const [ops, cos] = screen.getAllByTestId("bot-status");
    await eventually(() => expect(ops!.textContent).toContain("Checking the disks"));
    fireEvent.click(within(cos!).getByRole("button"));
    await eventually(() => expect(hud.getState().preview).toMatchObject({ runId: 11 }));
  });

  it("opens a modal that keeps its run; from there or with ⌘ comes a pane that follows the chat", async () => {
    const { api } = open("working", runOf(7));
    const empty = { generation: "g", start: 0, end: 0, size: 0, lines: [] };
    for (const id of [7, 8, 9]) api.runLogs.set(`bot:${id}`, () => ({ ok: true, value: { run: api.botRuns.find((r) => r.id === id)!, page: empty, log_complete: false } }));
    await eventually(() => expect(button()).toBeTruthy());
    const pane = () => document.querySelectorAll('[data-widget-id="axe.run"]');
    const view = (id: number) => screen.queryAllByTestId(`run-view-bot-${id}`).length;
    fireEvent.click(button());
    await eventually(() => expect(view(7)).toBe(1));
    expect(pane()).toHaveLength(0);
    // The next run starts: the modal stays, and so does the pane made of it.
    await setRuns(api, "working", runOf(8, { started_at: at(1000) }), runOf(7, ENDED));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(view(7)).toBe(1);
    await eventually(() => expect(screen.getByRole("button", { name: "Newer run" }).getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Newer run" }));
    await eventually(() => expect(view(8)).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Older run" }));
    await eventually(() => expect(view(7)).toBe(1));
    fireEvent.click(screen.getByTestId("preview-open-pane"));
    await eventually(() => expect(pane()).toHaveLength(1));
    expect(view(7)).toBe(1);

    fireEvent.click(button(), { metaKey: true });
    await eventually(() => expect(pane()).toHaveLength(2));
    expect([view(7), view(8)]).toEqual([1, 1]);
    await setRuns(api, "working", runOf(9, { started_at: at(500) }), runOf(8, ENDED), runOf(7, ENDED));
    await eventually(() => expect(view(9)).toBe(1));
    expect([view(7), view(8)]).toEqual([1, 0]);
  });
});
