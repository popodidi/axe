import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseAntigravityTranscript as antigravity } from "@axe-os/ui";
import { fixture, lines } from "./test-lines";
// agy-trial run 5331 plus a denied tool step (tt-ceo run 5236) and a
// plain-text line agy printed, strings trimmed.
const run = fixture(
  readFileSync(`${__dirname}/fixtures/antigravity.jsonl`, "utf8"),
);
test("Antigravity steps read as tool calls, the reply and its usage", () => {
  const all = antigravity(run);
  expect(all.map((e) => `${e.kind} ${e.label.split(" · ")[0]}`)).toEqual([
    "system Session started",
    "tool run_command",
    "tool write_file",
    "tool run_command",
    "tool write_file",
    "tool run_command",
    "tool run_command",
    "message Assistant",
    "event Output",
    "system Finished",
  ]);
  expect(all[0].body).toBe("gemini-4-neon-high · always-proceed");
  expect(all[1]).toMatchObject({
    label: "run_command · axe bot show agy-trial --notes",
    status: "Completed",
  });
  expect(all[5]).toMatchObject({
    status: "Failed",
    error: true,
    body: "tool call denied by pre-tool hook",
  });
  // One message from many text_delta slices, not one row per slice.
  expect(all[7].body).toBe(
    "Queued task 2798 (`agy-trial: check docs/user/concepts/runtimes.md references`) and updated `agy-trial` notes to `next: 6` (`last_task: 2798`).\n",
  );
  expect(all[9].body).toBe("6 turns · 736k in · 7.1k out tokens");
});
test("Antigravity tools in flight, failed runs and unknown records", () => {
  const all = antigravity(
    lines([
      {
        event: "step_update",
        step_update: {
          conversation_id: "c",
          step_index: 1,
          state: "ACTIVE",
          step_type: "tool",
          tool_info: { name: "read_file", parameters: { Path: "a.md" } },
        },
      },
      { event: "result", result: { status: "ERROR", response: "Quota hit" } },
      { event: "new_protocol" },
    ]),
  );
  expect(all[0]).toMatchObject({
    label: "read_file · a.md",
    status: "Started",
  });
  expect(all[1]).toMatchObject({
    label: "Failed",
    body: "Quota hit",
    error: true,
  });
  expect(all[2]).toMatchObject({ kind: "event" });
});
