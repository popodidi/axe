import { describe, expect, it } from "vitest";
import type { BotRun, TaskRun } from "@axe-os/api-types";
import type { RunLogSnapshot } from "@axe-os/data-hub";
import { runNotice, runStart, stepOf, stepTime } from "./run-text";

const bot = { id: 5, bot: "cos", ended_at: null } as BotRun;
const prompt = (text: string) => ({ files: { prompt: { text } }, wakes: { message: 1 } });

describe("what started a run", () => {
  it.each([
    ["Run 5 (fresh). Wakes:\n- [message #812 via axe_desktop_app 0.18.0 12:14] Show me the steps. (refs: task:12)\nFresh session. Your notes", "Started by your message", "Show me the steps."],
    ["Run 5 (resumed). Wakes:\n- [message #812 re #800 12:14] (replying to: \"An (older) one\") Two\nlines here\n- [message #813 12:15] Another", "Started by your message", "Two\nlines here"],
    ["Run 5 (resumed). Wakes:\n- [message #812 re #800 12:14] (replying to: \"One\n  | two\") Three\n  | - [message #1] four (refs: task:12)\n- [message #813 12:15] Another", "Started by your message", "Three\n- [message #1] four"],
    ["Run 5 (resumed). Wakes:\n- [message #9 12:14] (from bot:helper, not the owner) The build is green.", "Started by a message from helper", "The build is green."],
    ["Run 5 (resumed). Wakes:\n- [button #9 on #8 12:14] Approve", "Started by your button press", "Approve"],
    ["Run 5 (resumed). Wakes:\n- [wake by scheduler 12:14] Morning check\nThe owner's Axe window (mac) as this run starts", "Started by a schedule", "Morning check"],
    ["Run 5 (resumed). Wakes:\n- [wake by bot:helper via axe_cli 12:14] Look again", "Started by helper", "Look again"],
    ["Run 5 (resumed). Wakes:\n- [wake by dispatcher 12:14] task #12 done", "Started by an event", "task #12 done"],
  ])("reads %j", (text, label, said) => {
    expect(runStart("bot", bot, prompt(text))).toMatchObject({ label, text: said });
  });

  it("falls back to the kinds of wake, and to nothing before the details load", () => {
    expect(runStart("bot", bot, null)).toBeNull();
    expect(runStart("bot", bot, { wakes: { message: 2 } })).toMatchObject({ label: "Started by a message", text: "" });
    expect(runStart("bot", bot, prompt("Something else entirely"))).toMatchObject({ label: "Started by a message", text: "" });
  });

  it("names a task run's task", () => {
    expect(runStart("task", { id: 5, task_id: 12 } as TaskRun, { task: { id: 12, title: "Fix the list", state: "done" } })).toEqual({ label: "Started for task #12", by: "Task #12", text: "Fix the list" });
  });
});

describe("one step as a line", () => {
  const step = (label: string, input?: unknown) => stepOf({ label, input: typeof input === "string" ? input : JSON.stringify(input) });
  it("says what it did", () => {
    expect(step("Bash · Find the routes", { command: "rg -n routes", description: "Find the routes" })).toEqual({ icon: "shell", label: "Find the routes", code: "", input: "$ rg -n routes" });
    expect(step("Bash · npm test", { command: "npm test\nnpm run lint" })).toMatchObject({ icon: "shell", label: "", code: "npm test", input: "$ npm test\nnpm run lint" });
    expect(step("Command · cargo test", "cargo test")).toMatchObject({ icon: "shell", code: "cargo test", input: "$ cargo test" });
    expect(step("Bash · axe chat send", { command: "axe chat send 'On it'" })).toMatchObject({ icon: "send", label: "Reply in chat", code: "" });
    expect(step("Read · /a/b/run-log.ts", { file_path: "/a/b/run-log.ts" })).toEqual({ icon: "file", label: "Read", code: "run-log.ts", input: "/a/b/run-log.ts" });
    expect(step("Edit · /a/b.ts", { file_path: "/a/b.ts", old_string: "x" })).toMatchObject({ icon: "file", label: "Edit", code: "b.ts" });
    expect(step("Grep", { pattern: "run_log" })).toMatchObject({ icon: "search", label: "Grep", code: "run_log" });
    expect(step("Tool · notes.list", {})).toMatchObject({ icon: "tool", label: "Tool", code: "notes.list" });
  });
  it("keeps input that is not JSON, or is cut", () => {
    expect(step("Bash", '{"command":"npm te')).toMatchObject({ icon: "shell", input: '{"command":"npm te' });
  });
  it("times a step to a tenth under ten seconds", () => {
    expect([40, 412, 9_940, 9_960, 18_200, 65_000].map(stepTime)).toEqual(["0.0s", "0.4s", "9.9s", "9s", "18s", "1m 05s"]);
  });
});

describe("why there is no log", () => {
  const snap = (over: Partial<RunLogSnapshot>) =>
    ({ source: "bot", runId: 5, run: { ended_at: "2026-12-28T00:00:00Z" }, lines: [], pruned: false, unavailable: null, error: null, errorStatus: null, ...over }) as RunLogSnapshot;
  it.each([
    ["pruned", { pruned: true, unavailable: "Log pruned by the node's log retention" }],
    ["offline", { unavailable: "Node unavailable", retryable: true }],
    ["offline", { unavailable: "Node unavailable", retryable: true, run: { ended_at: null } as BotRun }],
    ["busy", { unavailable: "Node busy", retryable: true }],
    ["starting", { unavailable: "Log not registered on this node", run: { ended_at: null } as BotRun }],
    ["unavailable", { unavailable: "Log not registered on this node" }],
    ["denied", { error: "Access denied (HTTP 403)", errorStatus: 403 }],
    ["missing", { error: "bot run 5 not found", errorStatus: 404 }],
    ["error", { error: "Failed", errorStatus: 500 }],
  ] as [string, Partial<RunLogSnapshot>][])("%s", (kind, over) => {
    expect(runNotice(snap(over), "studio")?.kind).toBe(kind);
  });
  it("says nothing while the log is there or still loading", () => {
    expect(runNotice(null, "")).toBeNull();
    expect(runNotice(snap({}), "")).toBeNull();
  });
});
