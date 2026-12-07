import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { buildTranscript } from "./index";
import { fixture, lines } from "./test-lines";
const read = (h: string) =>
  fixture(readFileSync(`${__dirname}/fixtures/${h}.jsonl`, "utf8"));
test("the run's harness picks its parser, else the log's shape does", () => {
  for (const h of ["pi", "opencode", "antigravity"]) {
    const named = buildTranscript(read(h), h);
    expect(named.some((e) => e.label === "Finished")).toBe(true);
    expect(buildTranscript(read(h))).toEqual(named);
  }
  const codex = lines([
    "plain text",
    { type: "thread.started", thread_id: "t" },
  ]);
  expect(buildTranscript(codex)[1].label).toBe("Session started");
  const claude = lines([{ type: "system", subtype: "init", model: "m" }]);
  expect(buildTranscript(claude)[0].label).toBe("Session started");
});
test("an unknown harness lists every record as an inspectable event", () => {
  const all = buildTranscript(read("pi"), "some-new-harness");
  expect(all).toHaveLength(read("pi").length);
  expect(all.every((e) => e.kind === "event")).toBe(true);
});
