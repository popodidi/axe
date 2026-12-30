import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, test } from "vitest";
import { apiTimers, noApiTimer } from "./no-api-timer.mjs";
import { timerAllowlist } from "./timer-allowlist.mjs";

const root = resolve(import.meta.dirname, "../../..");
/** The rule's findings in `code` as file `file`, with allowlist `allowed`. */
function lint(code: string, file = "web/x.tsx") {
  return new Linter({ cwd: root })
    .verify(
      code,
      [
        {
          files: ["**/*.{ts,tsx}"],
          linterOptions: { reportUnusedDisableDirectives: "off" },
          languageOptions: {
            parser: tseslint.parser as Linter.Parser,
            parserOptions: { ecmaFeatures: { jsx: true } },
          },
          plugins: { axe: { rules: { "no-api-timer": noApiTimer } } },
          rules: { "axe/no-api-timer": "error" },
        } as Linter.Config,
      ],
      { filename: resolve(root, file), allowInlineConfig: false },
    )
    .map((m) => (m.ruleId ? m.line : m.message));
}

describe("no-api-timer rejects", () => {
  test.each([
    ["an interval that loads", "const load = () => fetch('/api/x'); setInterval(load, 5000);"],
    ["one it cannot follow", "export const f = (load: () => void) => setInterval(load, 60000);"],
    ["window.setInterval", "window.setInterval(() => void refresh(), 1000);"],
    ["a tick that is a refetch key", "setInterval(() => setTick((n) => n + 1), 10000);"],
    ["a clock that also loads", "setInterval(() => { setNow(Date.now()); reload(); }, 1000);"],
    [
      "a timeout that starts itself again",
      "async function tick() { await load(); setTimeout(tick, 1000); } async function load() { await fetch('/api/x'); }",
    ],
    [
      "one in a class, on an injected clock",
      "class H { plan() { this.clock.setTimeout(() => { void this.read(); }, 9); } async read() { await this.transport.get(); this.plan(); } }",
    ],
  ])("%s", (_, code) => expect(lint(code)).toEqual([1]));
});

describe("no-api-timer allows", () => {
  test.each([
    ["a clock", "setInterval(() => setNow(Date.now()), 1000);"],
    ["a named clock", "const tick = () => setNow(new Date()); setInterval(tick, 1000);"],
    ["a single timeout", "setTimeout(() => void fetch('/api/x'), 300);"],
    ["a timeout that rearms without a read", "function blink() { flip(); setTimeout(blink, 500); }"],
    ["poll()", "poll({ up: () => live, read: () => void refresh() });"],
  ])("%s", (_, code) => expect(lint(code)).toEqual([]));
});

test("every allowlist entry has a reason and names exactly one timer", () => {
  const all = [...timerAllowlist];
  for (const entry of all) {
    expect(entry.why.length, entry.file).toBeGreaterThan(20);
    const path = resolve(root, entry.file);
    expect(existsSync(path), entry.file).toBe(true);
    const code = readFileSync(path, "utf8");
    expect(lint(code, entry.file), `${entry.file}: a timer not in the allowlist`).toEqual([]);
    timerAllowlist.splice(timerAllowlist.indexOf(entry), 1);
    try {
      expect(lint(code, entry.file).length, `${entry.file} (${entry.in}): timers it allows`).toBe(1);
    } finally {
      timerAllowlist.splice(0, timerAllowlist.length, ...all);
    }
  }
});

test("the shared config block turns the rule on", () => {
  expect(apiTimers.rules).toEqual({ "axe/no-api-timer": "error" });
});
