// @vitest-environment jsdom
/**
 * Model-based test of CopyButton: the clipboard is the mocked boundary (a
 * generated outcome per click: accepted, returned false, returned nothing,
 * threw); the model predicts when "Copied" shows (only after success, for
 * 1.5s from the last success) and that both labels always stay in the box,
 * so the width never moves.
 */
import { act, fireEvent, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, finish, mount, timeoutFor, SEED } from "../test/dom";
import { CopyButton } from "./command";

const RESET_MS = 1500;
type Outcome = "accepted" | "refused" | "void" | "threw";
type Model = { copied: boolean; until: number; now: number; calls: number };
type Real = { calls: () => number; outcome: { next: Outcome } };

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("CopyButton", {
  states: ["copy", "copied"],
  transitions: ["click", "time"],
  guards: ["click:clipboard_ok", "time:reset_due"],
  invariants: ["copied_label", "both_labels_kept", "accessible_name", "handler_calls"],
  faults: ["refused", "threw"],
});
const stateOf = (m: Model) => (m.copied ? "copied" : "copy");
const flush = () => act(async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
});

function check(m: Model, r: Real) {
  const b = screen.getByRole("button", { name: "Copy task link" });
  cov.invariant("accessible_name");
  const [copy, copied] = b.querySelectorAll("[data-hidden]");
  expect(copy && copied).toBeTruthy();
  cov.invariant("both_labels_kept");
  expect(copied.getAttribute("data-hidden")).toBe(String(!m.copied));
  expect(copy.getAttribute("data-hidden")).toBe(String(m.copied));
  cov.invariant("copied_label");
  expect(r.calls()).toBe(m.calls);
  cov.invariant("handler_calls");
}

type Cmd = fc.AsyncCommand<Model, Real>;
const click = (outcome: Outcome): Cmd => ({
  check: () => true,
  async run(m, r) {
    const from = stateOf(m);
    r.outcome.next = outcome;
    const ok = outcome === "accepted" || outcome === "void";
    cov.guard("click:clipboard_ok", ok);
    m.calls++;
    if (ok) Object.assign(m, { copied: true, until: m.now + RESET_MS });
    else m.copied = false;
    fireEvent.click(screen.getByRole("button", { name: "Copy task link" }));
    await flush();
    cov.transition(from, "click", stateOf(m));
    check(m, r);
    if (!ok) cov.fault(outcome, !m.copied);
  },
  toString: () => `click(${outcome})`,
});
const time = (ms: number): Cmd => ({
  check: () => true,
  async run(m, r) {
    const from = stateOf(m);
    m.now += ms;
    const due = m.copied && m.now >= m.until;
    cov.guard("time:reset_due", due);
    if (due) m.copied = false;
    await act(async () => void vi.advanceTimersByTime(ms));
    cov.transition(from, "time", stateOf(m));
    check(m, r);
  },
  toString: () => `wait(${ms}ms)`,
});
const cmds = [
  fc.constantFrom<Outcome>("accepted", "refused", "void", "threw").map(click),
  fc.constantFrom(400, 1000, 1600).map(time),
];

beforeAll(() => vi.useFakeTimers());
afterAll(() => vi.useRealTimers());

describe("CopyButton model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(mbtCommands(config, cmds, { maxCommands: 20 }), async (seq) => {
          cov.sequence();
          const outcome = { next: "accepted" as Outcome };
          let calls = 0;
          const onCopy = (text: string) => {
            calls++;
            expect(text).toBe("https://axe.test/tasks/3");
            switch (outcome.next) {
              case "accepted":
                return Promise.resolve(true);
              case "refused":
                return Promise.resolve(false);
              case "void":
                return undefined;
              case "threw":
                return Promise.reject(new Error("denied"));
            }
          };
          mount(<CopyButton text="https://axe.test/tasks/3" label="Copy task link" onCopy={onCopy} />);
          const m: Model = { copied: false, until: 0, now: 0, calls: 0 };
          const r: Real = { calls: () => calls, outcome };
          cov.state(stateOf(m));
          check(m, r);
          await fc.asyncModelRun(() => ({ model: m, real: r }), seq);
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});
