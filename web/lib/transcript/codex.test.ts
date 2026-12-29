import { expect, test } from "vitest";
import { parseCodexTranscript as buildTranscript } from "@axe-os/ui";
import { lines } from "./test-lines";
test("Codex snapshots merge by id with honest status and available reasoning", () => {
  const records = lines([
    { type: "thread.started", thread_id: "x" },
    {
      type: "item.started",
      item: { type: "command_execution", id: "c", command: "ls" },
    },
    {
      type: "item.updated",
      item: { type: "agent_message", id: "a", text: "partial" },
    },
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        id: "c",
        command: "ls",
        aggregated_output: "failed",
        exit_code: 2,
      },
    },
    {
      type: "item.completed",
      item: { type: "agent_message", id: "a", text: "final" },
    },
    {
      type: "item.completed",
      item: { type: "reasoning", id: "r", text: "Available summary" },
    },
    {
      type: "item.completed",
      item: {
        type: "mcp_tool_call",
        id: "m",
        server: "docs",
        tool: "read",
        arguments: {},
        result: { text: "ok" },
      },
    },
    { type: "turn.failed", error: { message: "Authentication required" } },
  ]);
  expect(buildTranscript(records.slice(0, 2))[1].status).toBe("Started");
  const all = buildTranscript(records);
  expect(all.map((e) => e.kind)).toEqual([
    "system",
    "tool",
    "message",
    "thinking",
    "tool",
    "event",
  ]);
  expect(all[0]).toMatchObject({ label: "Session started", body: "thread x" });
  expect(all[1]).toMatchObject({
    error: true,
    status: "Failed",
    body: "failed",
  });
  expect(all[2].body).toBe("final");
  expect(all[5].error).toBe(true);
});
test("Codex error items surface their actionable message without asserting run failure", () => {
  const entries = buildTranscript(
    lines([
      {
        type: "item.completed",
        item: {
          id: "e",
          type: "error",
          message: "Credentials expired; sign in again",
        },
      },
    ]),
  );
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    kind: "event",
    label: "Error",
    body: "Credentials expired; sign in again",
    error: true,
  });
  expect(entries[0].status).toBeUndefined();
});
test("Codex hook-trust startup advisory is preserved as a non-error notice while unrelated hook errors stay errors", () => {
  const notice =
    "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.";
  const entries = buildTranscript(
    lines([
      {
        type: "item.completed",
        item: {
          id: "item_0",
          type: "error",
          message: notice,
        },
      },
      {
        type: "item.completed",
        item: {
          id: "item_1",
          type: "error",
          message: "Hook PostToolUse failed with exit code 1",
        },
      },
      {
        type: "turn.failed",
        error: { message: "Selected model is at capacity." },
      },
    ]),
  );
  expect(entries).toHaveLength(3);
  expect(entries[0]).toMatchObject({
    kind: "system",
    label: "Notice",
    body: notice,
  });
  expect(entries[0].error).toBeUndefined();
  expect(entries[1]).toMatchObject({
    kind: "event",
    label: "Error",
    body: "Hook PostToolUse failed with exit code 1",
    error: true,
  });
  expect(entries[2]).toMatchObject({
    kind: "event",
    label: "Error",
    body: "Selected model is at capacity.",
    error: true,
  });
});
test("Codex config warnings show once each as a notice, and real problems stay errors", () => {
  const item = (id: number, message: string, severity?: string) => ({
    type: "item.completed",
    item: { id: `item_${id}`, type: "error", message, severity },
  });
  const deprecated =
    "`[features].multi_agent` is deprecated. It still controls the V1 fallback. `[agents].enabled = false` disables subagent tools even when the model selects a subagent version, unless `[features].multi_agent_v2` is enabled.";
  const notices = [
    deprecated,
    "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation.",
    "`[features].web_search` is deprecated because web search is enabled by default. (Remove it.)",
    "Under-development features enabled: foo. Under-development features are incomplete and may behave unpredictably.",
    "Ignored unsupported project-local config keys in /w/.codex/config.toml: notify.",
  ];
  const shown = buildTranscript(
    lines([...notices, ...notices].map((text, i) => item(i, text))),
  );
  expect(shown.map((e) => [e.kind, e.label, e.body])).toEqual(
    notices.map((text) => ["system", "Notice", text]),
  );
  expect(shown.filter((e) => e.error)).toEqual([]);

  // Codex marks these as warnings too.
  const problems = [
    "Falling back from WebSockets to HTTPS transport. request timed out",
    "Hook PostToolUse failed: `foo` is deprecated",
    "`--dangerously-bypass-hook-trust` is enabled. Hook execution failed.",
  ];
  const failed = buildTranscript(
    lines([
      item(0, deprecated),
      item(1, deprecated),
      ...problems.map((text, i) => item(i + 2, text, "warning")),
    ]),
  );
  expect(failed.filter((e) => e.error).map((e) => e.body)).toEqual(problems);
  expect(failed).toHaveLength(problems.length + 1);
});
test("Codex turns and tool completions are timed from when lines were seen", () => {
  const records = lines([
    { type: "thread.started", thread_id: "x" },
    {
      type: "item.started",
      item: { type: "command_execution", id: "c", command: "ls" },
    },
    {
      type: "item.completed",
      item: { type: "command_execution", id: "c", command: "ls", exit_code: 0 },
    },
    {
      type: "turn.completed",
      usage: { input_tokens: 12000, output_tokens: 300 },
    },
  ]).map((l, i) => ({ ...l, at: 5_000 + i * 1_000 }));
  const all = buildTranscript(records);
  expect(all[1]).toMatchObject({ kind: "tool", at: 6_000, endAt: 7_000 });
  expect(all[2]).toMatchObject({
    label: "Turn complete",
    body: "12k in · 300 out tokens",
    at: 8_000,
  });
});
