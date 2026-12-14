// @vitest-environment jsdom
/**
 * Model-based test of the useOptimisticAction hook itself (rendered, fake
 * timers), on top of the reducer model (optimistic.mbt.test.ts): run() is
 * refused while a write is in flight, even twice in one tick; `pending`
 * turns on only after 250ms; the hook's own timeout rolls back and reports;
 * replies are the mocked boundary (ok, 409, 500, malformed, and a late reply
 * to a request that already timed out); the server's value moves by props.
 * The model predicts value, busy, pending, error, run()'s answers and every
 * onError call.
 */
import { act, render } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, runMbt } from "../testing";
import { COMMAND, deferred, finish, timeoutFor, SEED } from "../test/dom";
import { PENDING_DELAY_MS } from "./optimistic";
import { useOptimisticAction } from "./use-optimistic-action";

const TIMEOUT = 1000;
type Hook = ReturnType<typeof useOptimisticAction<number>>;
type Model = {
  server: number;
  shown: number;
  busy: boolean;
  pending: boolean;
  error: string | null;
  moved: boolean;
  elapsed: number;
  errors: string[];
  answers: boolean[];
  stale: number;
};
type Real = {
  hook: { current?: Hook };
  /** Every write the hook started: in flight, timed out (stale) or settled. */
  writes: { resolve: () => void; reject: (e: unknown) => void; status: "live" | "stale" | "settled" }[];
  errors: string[];
  answers: boolean[];
  rerender: (server: number) => void;
};

const config = mbtConfig({ seed: SEED });
const cov = new Coverage("useOptimisticAction (hook)", {
  states: ["idle", "optimistic", "in_flight", "pending", "failed"],
  transitions: ["submit", "double_submit", "time", "reply", "late_reply", "server"],
  guards: ["run:accepted", "time:pending_due", "time:timeout_due"],
  invariants: ["value", "busy", "pending_after_delay", "error", "on_error_calls", "run_answers"],
  faults: ["ok", "conflict", "server_error", "malformed", "timeout", "late"],
});
const stateOf = (m: Model) =>
  m.busy ? (m.pending ? "pending" : "in_flight") : m.error ? "failed" : m.shown !== m.server ? "optimistic" : "idle";

function check(m: Model, r: Real) {
  const h = r.hook.current!;
  expect(h.value).toBe(m.shown);
  cov.invariant("value");
  expect(h.busy).toBe(m.busy);
  cov.invariant("busy");
  expect(h.pending).toBe(m.pending);
  cov.invariant("pending_after_delay");
  expect(h.error).toBe(m.error);
  cov.invariant("error");
  expect(r.errors).toEqual(m.errors);
  cov.invariant("on_error_calls");
  expect(r.answers).toEqual(m.answers);
  cov.invariant("run_answers");
}

function submit(m: Model, v: number) {
  const ok = !m.busy;
  cov.guard("run:accepted", ok);
  m.answers.push(ok);
  if (ok) Object.assign(m, { shown: v, busy: true, pending: false, error: null, moved: false, elapsed: 0 });
}
function fail(m: Model, error: string) {
  Object.assign(m, { shown: m.server, busy: false, pending: false, moved: false, error });
  m.errors.push(error);
}

type Cmd = fc.AsyncCommand<Model, Real>;
const cmd = (name: string, label: string, when: (m: Readonly<Model>) => boolean, run: (m: Model, r: Real) => Promise<void>): Cmd => ({
  check: when,
  async run(m, r) {
    const from = stateOf(m);
    await run(m, r);
    cov.transition(from, name, stateOf(m));
    check(m, r);
  },
  toString: () => label,
});
const flush = () => act(async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
});
const live = (r: Real) => r.writes.find((w) => w.status === "live")!;
const cmds = [
  fc.integer({ min: 0, max: 3 }).map((v) =>
    cmd("submit", `run(${v})`, () => true, async (m, r) => {
      submit(m, v);
      act(() => void r.answers.push(r.hook.current!.run(v)));
    }),
  ),
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 })).map(([a, b]) =>
    cmd("double_submit", `run(${a}); run(${b}) in one tick`, () => true, async (m, r) => {
      submit(m, a);
      // The second call comes before React re-renders: refused by the ref.
      m.answers.push(false);
      cov.guard("run:accepted", false);
      act(() => {
        const run = r.hook.current!.run;
        r.answers.push(run(a), run(b));
      });
    }),
  ),
  fc.constantFrom(100, 300, 1200).map((ms) =>
    cmd("time", `wait(${ms}ms)`, () => true, async (m, r) => {
      if (m.busy) {
        const before = m.elapsed;
        m.elapsed += ms;
        cov.guard("time:pending_due", before < PENDING_DELAY_MS && m.elapsed >= PENDING_DELAY_MS);
        const timedOut = m.elapsed >= TIMEOUT;
        cov.guard("time:timeout_due", timedOut);
        if (timedOut) {
          fail(m, "The request timed out.");
          m.stale++;
          live(r).status = "stale";
          cov.fault("timeout", !m.busy);
        } else if (m.elapsed >= PENDING_DELAY_MS) m.pending = true;
      }
      await act(async () => void vi.advanceTimersByTime(ms));
    }),
  ),
  fc.constantFrom("ok", "conflict", "server_error", "malformed").map((fault) =>
    cmd("reply", `reply(${fault})`, (m) => m.busy, async (m, r) => {
      if (fault === "ok") {
        if (m.moved || m.shown === m.server) m.shown = m.server;
        Object.assign(m, { busy: false, pending: false, moved: false, error: null });
      } else fail(m, fault);
      const w = live(r);
      w.status = "settled";
      if (fault === "ok") w.resolve();
      else w.reject(new Error(fault));
      await flush();
      cov.fault(fault, !m.busy);
    }),
  ),
  fc.boolean().map((ok) =>
    cmd("late_reply", `late reply(${ok ? "ok" : "500"})`, (m) => m.stale > 0, async (m, r) => {
      // A reply to a request that already timed out changes nothing.
      m.stale--;
      const w = r.writes.find((x) => x.status === "stale")!;
      w.status = "settled";
      if (ok) w.resolve();
      else w.reject(new Error("server_error"));
      await flush();
      cov.fault("late", true);
    }),
  ),
  fc.integer({ min: 0, max: 3 }).map((v) =>
    cmd("server", `server(${v})`, () => true, async (m, r) => {
      // A prop that did not change is no new revision (no effect runs).
      if (v === m.server) return void act(() => r.rerender(v));
      if (m.busy) Object.assign(m, { server: v, moved: true });
      else Object.assign(m, { server: v, shown: v });
      act(() => r.rerender(v));
    }),
  ),
];

function Probe({ value, real }: { value: number; real: Real }) {
  real.hook.current = useOptimisticAction<number>({
    value,
    timeoutMs: TIMEOUT,
    action: () => {
      const d = deferred();
      real.writes.push({ resolve: () => d.resolve(), reject: d.reject, status: "live" });
      return d.promise;
    },
    onError: (e) => real.errors.push(e),
  });
  return null;
}

beforeAll(() => vi.useFakeTimers());
afterAll(() => vi.useRealTimers());

describe("useOptimisticAction hook model", () => {
  it(
    `matches the model over ${config.cases} seeded sequences (seed ${config.seed})`,
    async () => {
      await runMbt(
        fc.asyncProperty(fc.integer({ min: 0, max: 3 }), mbtCommands(config, cmds, { maxCommands: 25 }), async (start, seq) => {
          cov.sequence();
          const real = { hook: {}, writes: [], errors: [], answers: [] } as unknown as Real;
          const view = render(<Probe value={start} real={real} />);
          real.rerender = (v) => view.rerender(<Probe value={v} real={real} />);
          const m: Model = {
            server: start,
            shown: start,
            busy: false,
            pending: false,
            error: null,
            moved: false,
            elapsed: 0,
            errors: [],
            answers: [],
            stale: 0,
          };
          cov.state(stateOf(m));
          check(m, real);
          await fc.asyncModelRun(() => ({ model: m, real }), seq);
          view.unmount();
        }),
        config,
        COMMAND,
      );
      finish(cov, config);
    },
    timeoutFor(config),
  );
});
