/**
 * Model-based test of the optimistic write state machine (optimistic.ts,
 * behind useOptimisticAction): the real reducer is the system under test;
 * the server's replies are the mocked boundary, a generated dimension of
 * each sequence (ok, 409, 500, timeout, malformed body, a late reply after a
 * timeout). A small reference model, written from the contract in
 * use-optimistic-action.ts, predicts what the UI shows after every step.
 */
import { describe, expect, it } from "vitest";
import { Coverage, FAULTS, faultArb, fc, mbtConfig, runMbt, type Fault } from "../testing";
import { initialOptimistic, optimisticReducer, shown, type OptimisticState } from "./optimistic";

type Model = { server: number; shown: number; busy: boolean; pending: boolean; error: boolean; moved: boolean };
type Real = { s: OptimisticState<number> };

// Pinned like the rendered suites (src/test/dom.tsx SEED); AXE_MBT_SEED explores.
const config = mbtConfig({ cases: 200, seed: 20261214 });
const cov = new Coverage("useOptimisticAction", {
  states: ["idle", "optimistic", "in_flight", "pending", "failed"],
  transitions: ["submit", "pending", "reply", "server"],
  guards: ["submit:not_in_flight", "server:value_moved"],
  invariants: ["shown_matches_model", "busy_matches_model", "pending_implies_busy", "error_matches_model"],
  faults: [...FAULTS],
});

const stateOf = (m: Model) =>
  m.busy ? (m.pending ? "pending" : "in_flight") : m.error ? "failed" : m.shown !== m.server ? "optimistic" : "idle";

function check(m: Model, r: Real) {
  expect(shown(r.s)).toBe(m.shown);
  cov.invariant("shown_matches_model");
  expect(r.s.inflight !== null).toBe(m.busy);
  cov.invariant("busy_matches_model");
  expect(!r.s.pending || r.s.inflight !== null).toBe(true);
  cov.invariant("pending_implies_busy");
  expect(r.s.error !== null).toBe(m.error);
  cov.invariant("error_matches_model");
}

class Submit implements fc.Command<Model, Real> {
  constructor(readonly value: number) {}
  check = () => true;
  run(m: Model, r: Real) {
    const from = stateOf(m);
    cov.guard("submit:not_in_flight", !m.busy);
    r.s = optimisticReducer(r.s, { type: "submit", value: this.value });
    if (!m.busy) Object.assign(m, { shown: this.value, busy: true, pending: false, error: false, moved: false });
    cov.transition(from, "submit", stateOf(m));
    check(m, r);
  }
  toString = () => `submit(${this.value})`;
}

class PendingTick implements fc.Command<Model, Real> {
  check = (m: Readonly<Model>) => m.busy;
  run(m: Model, r: Real) {
    const from = stateOf(m);
    r.s = optimisticReducer(r.s, { type: "pending", seq: r.s.seq });
    m.pending = true;
    cov.transition(from, "pending", stateOf(m));
    check(m, r);
  }
  toString = () => "pending(250ms)";
}

/** The server answers the request in flight with `fault`. */
class Reply implements fc.Command<Model, Real> {
  constructor(readonly fault: Fault) {}
  check = (m: Readonly<Model>) => m.busy;
  run(m: Model, r: Real) {
    const from = stateOf(m);
    const seq = r.s.inflight!;
    const ok = (x: OptimisticState<number>) => optimisticReducer(x, { type: "settle", seq, ok: true });
    switch (this.fault) {
      case "ok":
        r.s = ok(r.s);
        break;
      case "conflict":
      case "server_error":
      case "malformed":
        r.s = optimisticReducer(r.s, { type: "settle", seq, ok: false, error: this.fault });
        break;
      case "timeout":
        r.s = optimisticReducer(r.s, { type: "timeout", seq });
        break;
      case "late":
        // Times out, then the old reply arrives: it must change nothing.
        r.s = optimisticReducer(r.s, { type: "timeout", seq });
        r.s = ok(r.s);
        break;
    }
    if (this.fault === "ok") {
      if (m.moved || m.shown === m.server) m.shown = m.server;
      m.error = false;
    } else {
      m.shown = m.server;
      m.error = true;
    }
    Object.assign(m, { busy: false, pending: false, moved: false });
    cov.transition(from, "reply", stateOf(m));
    check(m, r);
    // Recovered: idle again, nothing stuck in flight, the UI matches the model.
    cov.fault(this.fault, r.s.inflight === null && !r.s.pending);
  }
  toString = () => `reply(${this.fault})`;
}

/** A new revision of the server's value arrives (SSE or poll). */
class Server implements fc.Command<Model, Real> {
  constructor(readonly value: number) {}
  check = () => true;
  run(m: Model, r: Real) {
    const from = stateOf(m);
    const moved = this.value !== m.server;
    cov.guard("server:value_moved", moved);
    r.s = optimisticReducer(r.s, { type: "server", value: this.value });
    if (m.busy) {
      m.server = this.value;
      m.moved = true;
    } else if (moved) {
      m.server = this.value;
      m.shown = this.value;
    }
    cov.transition(from, "server", stateOf(m));
    check(m, r);
  }
  toString = () => `server(${this.value})`;
}

const value = fc.integer({ min: 0, max: 3 });
const commands = [
  value.map((v) => new Submit(v)),
  fc.constant(new PendingTick()),
  faultArb().map((f) => new Reply(f)),
  value.map((v) => new Server(v)),
];

describe("useOptimisticAction model", () => {
  it(`matches the model over ${config.cases} seeded sequences (seed ${config.seed})`, () => {
    runMbt(
      fc.property(value, fc.commands(commands, { maxCommands: 40, size: "+1" }), (start, cmds) => {
        cov.sequence();
        const m: Model = { server: start, shown: start, busy: false, pending: false, error: false, moved: false };
        const r: Real = { s: initialOptimistic(start) };
        cov.state(stateOf(m));
        fc.modelRun(() => ({ model: m, real: r }), cmds);
      }),
      config,
      "npm -w @axe-os/ui test",
    );
    cov.write(config, "npm -w @axe-os/ui test");
    console.log(cov.markdown(config, "npm -w @axe-os/ui test"));
    expect(cov.missing()).toEqual({ states: [], transitions: [], guards: [], invariants: [], faults: [] });
  });
});
