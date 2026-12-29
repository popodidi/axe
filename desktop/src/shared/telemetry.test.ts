/** The activity log's lists: what a field may hold, and the two generated files. */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { DescribedWidgetId } from "@axe-os/client-core";
import { EVENTS, LISTS, PROCESS_FIELDS, clean, eventsJson, type Kind } from "./telemetry";
import controls from "./telemetry-controls.json";
import { codePlace, controlName } from "./telemetry-note";

const src = join(import.meta.dirname, "..");
const repo = join(src, "../..");
const bless = process.env.AXE_BLESS === "1";

/** The ids `blocks.tsx` builds from a described widget's name: which widget, then which parts of it. */
const DRAWN: Record<DescribedWidgetId, string> = {
  "axe.tasks": "preset strip list row",
  "axe.runs": "preset strip list row",
  "axe.services": "preset strip list row log",
  "axe.fleet": "preset strip nodes node runtimes-on runtime",
};

/** `data-control`, `data-testid` and `testId` values in the window's code: whole ids, and the fixed start of those with a variable in them. */
function registered() {
  const exact = new Set<string>();
  const prefixes = new Set(Object.entries(DRAWN).flatMap(([id, parts]) => parts.split(" ").map((part) => `${id.slice("axe.".length)}-${part}-`)));
  for (const root of [join(src, "renderer"), join(repo, "packages/ui/src")])
    for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".tsx") || f.endsWith(".test.tsx")) continue;
      const text = readFileSync(join(root, f), "utf8");
      for (const [, plain, code] of text.matchAll(/\b(?:data-control|data-testid|testId)=(?:"([^"]+)"|\{((?:[^{}]|\{[^{}]*\})*)\})/g)) {
        if (plain) (plain.includes("${") ? prefixes : exact).add(plain.split("${")[0]);
        for (const [, id] of (code ?? "").matchAll(/"([\w-]+)"/g)) exact.add(id);
        for (const [, start] of (code ?? "").matchAll(/`([\w-]+-)\$\{/g)) prefixes.add(start);
      }
    }
  return { exact: [...exact].sort(), prefixes: [...prefixes].sort() };
}

const generated = (file: string, now: unknown) => {
  const path = join(import.meta.dirname, file);
  const text = `${JSON.stringify(now, null, 2)}\n`;
  if (bless) writeFileSync(path, text);
  expect(readFileSync(path, "utf8"), "refresh with AXE_BLESS=1 npx vitest run src/shared/telemetry.test.ts (twice: the event list holds the controls)").toBe(text);
};

describe("the event list", () => {
  it("knows every control the window's code names", () => generated("telemetry-controls.json", registered()));

  it("is the same in telemetry-events.json", () => generated("telemetry-events.json", eventsJson()));

  /** The rule the log rests on. Do not add a kind here to make a text field pass. */
  it("has no field that could hold text", () => {
    const fields = Object.values(EVENTS as Record<string, { key: Record<string, Kind>; single?: Record<string, Kind> }>).flatMap((e) => [...Object.entries(e.key), ...Object.entries(e.single ?? {})]);
    for (const [name, kind] of [...fields, ...Object.entries(PROCESS_FIELDS)]) {
      // `axe telemetry inspect` adds or reads these itself.
      expect(["at", "at_ms", "seq", "run", "event", "process", "count"]).not.toContain(name);
      const list = kind.startsWith("name:") ? LISTS[kind.slice(5) as keyof typeof LISTS] : null;
      expect(["count", "number", "bool"].includes(kind) || (list?.length ?? 0) > 0, `${name}: ${kind}`).toBe(true);
    }
    for (const [name, list] of Object.entries(LISTS)) for (const v of list) expect(v, name).toMatch(/^[\w-]+$/);
  });

  it("turns anything else into a fixed value", () => {
    expect(clean("name:channel", "send-message")).toBe("send-message");
    expect(clean("name:channel", "my secret")).toBe("other");
    expect(clean("name:control", "my secret")).toBe("unknown");
    expect(clean("name:control", undefined)).toBe("none");
    for (const kind of ["count", "number"] as const) for (const v of ["my secret", NaN, Infinity, {}, null]) expect(clean(kind, v)).toBe(0);
    expect(clean("count", -1)).toBe(0);
    expect(clean("bool", "my secret")).toBe(false);
  });

  it("keeps only the fixed part of an id", () => {
    expect(controls.prefixes).toContain("rc-allowed-");
    expect(controlName("rc-allowed-secret-bot")).toBe("rc-allowed");
    expect(controlName("canvas-tab-close-abc")).toBe("canvas-tab-close");
    expect(controlName("sidebar-chat")).toBe("sidebar-chat");
    expect(controlName("secret")).toBeNull();
  });

  it("keeps only a script's kind, line and column of an error", () => {
    const at = (file: string) => codePlace(`Error: my secret /home/me/x.js:1:2\n    at f (${file}:12:34)`.replace(" /home/me/x.js:1:2", ""));
    expect(at("file:///Applications/Axe.app/Contents/Resources/app.asar/out/main/index.js")).toEqual({ script: "main", line: 12, column: 34 });
    expect(at("file:///x/out/renderer/assets/index-Ab_1-c.js")).toEqual({ script: "window", line: 12, column: 34 });
    expect(at("file:///x/out/renderer/assets/mermaid-Ab1.js")).toEqual({ script: "window_part", line: 12, column: 34 });
    expect(at("https://secret.example/a.js")).toEqual({ script: "other", line: 0, column: 0 });
    expect(codePlace("Error: see /home/me/out/main/a.js:7:8\n    at f (file:///x/out/main/index.js:12:34)")).toEqual({ script: "main", line: 12, column: 34 });
    expect(codePlace(undefined)).toEqual({ script: "other", line: 0, column: 0 });
  });
});
