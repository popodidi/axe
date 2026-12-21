/** Each profile's last seen server range, kept across launches. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ServerRanges } from "./server-ranges";

const dir = mkdtempSync(join(tmpdir(), "axe-ranges-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const R = { min: "0.15.0", max: "0.17.0", recommended: "0.16.2" };
const names: Record<string, string> = { a: "cloud", b: "pilot" };

describe("ServerRanges", () => {
  it("records, says when it changed, survives a restart and splits active from the rest", () => {
    const file = join(dir, "server-ranges.json");
    const r = new ServerRanges(file);
    expect(r.record("a", "cloud.example", R)).toBe(true);
    expect(r.record("a", "cloud.example", { ...R })).toBe(false);
    expect(r.record("b", "pilot.example", { ...R, max: "0.16.0" })).toBe(true);
    // A server with no range is unbounded: dropped.
    expect(r.record("c", "edge.example", null)).toBe(false);
    const again = new ServerRanges(file);
    expect(again.view("a", (id) => names[id])).toEqual({
      active: { profile: "cloud", host: "cloud.example", range: R },
      others: [{ profile: "pilot", host: "pilot.example", range: { ...R, max: "0.16.0" } }],
    });
    expect(again.record("b", "pilot.example", null)).toBe(true);
    // A deleted profile is left out.
    expect(again.view("b", (id) => (id === "a" ? undefined : names[id]))).toEqual({ active: null, others: [] });
  });

  it("an unreadable file starts empty", () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, "{nope");
    expect(new ServerRanges(file).view(null, () => "x")).toEqual({ active: null, others: [] });
  });
});
