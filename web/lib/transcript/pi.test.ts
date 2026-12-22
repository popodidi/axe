import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parsePiTranscript as pi } from "@axe-os/ui";
import { fixture, lines } from "./test-lines";
// pi-trial run 5399 (owner screenshot msg #7955), long strings trimmed.
const run = fixture(readFileSync(`${__dirname}/fixtures/pi.jsonl`, "utf8"));
test("Pi merges message_update deltas into one block per message", () => {
  const all = pi(run);
  expect(all.map((e) => `${e.kind} ${e.label.split(" · ")[0]}`)).toEqual([
    "event Output",
    "system Session started",
    "message User",
    "tool bash",
    "thinking Thinking",
    "tool write",
    "tool bash",
    "tool bash",
    "thinking Thinking",
    "message Assistant",
    "system Finished",
  ]);
  expect(all[3]).toMatchObject({
    label: "bash · axe bot show pi-trial --notes",
    body: "next: 9\ntask: 2797\n",
    status: "Completed",
    at: 1796563805314,
    endAt: 1796563807334,
  });
  expect(JSON.parse(all[3].input!)).toEqual({
    command: "axe bot show pi-trial --notes",
    timeout: 120,
  });
  expect(all[9].body).toMatch(/^Done\. Run 5399:\n\n- Notes read/);
  expect(all[10].body).toBe("5 turns · 11s · 102k in · 687 out tokens · $0.01");
});
test("a Pi message still streaming shows its deltas so far", () => {
  const end = run.findIndex((l) => l.text.includes('"text_end"'));
  const all = pi(run.slice(0, end));
  const last = all[all.length - 1];
  expect(last).toMatchObject({ kind: "message", label: "Assistant" });
  expect(last.body).toMatch(/^Done\. Run 5399:/);
  // The window may start mid-message: its deltas wait for the message's end.
  const tail = run.slice(run.findIndex((l) => l.text.includes('"text_delta"')));
  const late = pi(tail);
  expect(late.map((e) => e.label)).toEqual([
    "Thinking",
    "Assistant",
    "Finished",
  ]);
  expect(late[1].body).toBe(pi(run)[9].body);
});
test("Pi failed replies and unknown records stay visible", () => {
  const all = pi(
    lines([
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "402 Insufficient credits",
          timestamp: 1,
        },
      },
      { type: "compaction_start", reason: "threshold" },
    ]),
  );
  expect(all[0]).toMatchObject({
    label: "Error",
    body: "402 Insufficient credits",
    error: true,
  });
  expect(all[1]).toMatchObject({ kind: "event", label: "compaction_start" });
});
