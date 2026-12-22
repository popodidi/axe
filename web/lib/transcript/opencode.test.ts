import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseOpencodeTranscript as opencode } from "@axe-os/ui";
import { fixture, lines } from "./test-lines";
// ds-trial run 4488 plus a failed read from task run 2442, strings trimmed.
const run = fixture(
  readFileSync(`${__dirname}/fixtures/opencode.jsonl`, "utf8"),
);
test("OpenCode parts read as tool calls, the reply and its usage", () => {
  const all = opencode(run);
  expect(all.map((e) => `${e.kind} ${e.label.split(" · ")[0]}`)).toEqual([
    "tool write",
    "tool shell",
    "tool read",
    "tool shell",
    "tool write",
    "tool shell",
    "message Assistant",
    "system Finished",
  ]);
  expect(all[1]).toMatchObject({
    label: "shell · axe bot show ds-trial --notes",
    status: "Completed",
    at: 1796178609701,
    endAt: 1796178610031,
  });
  expect(all[2]).toMatchObject({ status: "Failed", error: true });
  expect(all[2].body).toMatch(/^File not found/);
  expect(all[6].body).toMatch(/^Done\./);
  expect(all[7].body).toBe("5 steps · 127k in · 667 out tokens · $0.01");
});
test("OpenCode text slices merge; errors and unknown records stay visible", () => {
  const all = opencode(
    lines([
      { type: "text", part: { id: "p", type: "text", text: "Hel" } },
      { type: "text", part: { id: "p", type: "text", text: "lo" } },
      { type: "error", error: { type: "unknown", message: "Session failed" } },
      { type: "new_protocol", sessionID: "ses_x" },
    ]),
  );
  expect(all.map((e) => e.body.slice(0, 14))).toEqual([
    "Hello",
    "Session failed",
    expect.stringContaining("{"),
  ]);
  expect(all[1].error).toBe(true);
  expect(all[2]).toMatchObject({ kind: "event", label: "new_protocol" });
});
