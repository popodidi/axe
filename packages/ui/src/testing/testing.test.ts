/**
 * The shared MBT helpers apps build on: a failure prints a replay command
 * that reproduces the same shrunk sequence (seed, run path and the
 * commands' own replay path), the same seed gives the same sequence
 * fingerprint, and coverage counts a guard only once both branches ran.
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, runMbt, type MbtConfig } from ".";

type M = { n: number };
const inc = (cov: Coverage): fc.Command<M, M> => ({
  check: () => true,
  run(m, r) {
    cov.transition(String(m.n), "inc", String(m.n + 1));
    m.n++;
    r.n++;
    // The planted bug: the real counter skips 3.
    if (r.n === 3) r.n++;
    expect(r.n).toBe(m.n);
  },
  toString: () => "inc",
});
const dec = (cov: Coverage): fc.Command<M, M> => ({
  check: (m) => m.n > 0,
  run(m, r) {
    cov.transition(String(m.n), "dec", String(m.n - 1));
    m.n--;
    r.n--;
  },
  toString: () => "dec",
});

function run(config: MbtConfig, cov = new Coverage("counter")) {
  try {
    runMbt(
      fc.property(mbtCommands(config, [fc.constant(inc(cov)), fc.constant(dec(cov))], { maxCommands: 12 }), (cmds) => {
        cov.sequence();
        fc.modelRun(() => ({ model: { n: 0 }, real: { n: 0 } }), cmds);
      }),
      config,
      "npm test",
    );
  } catch (e) {
    return { error: (e as Error).message, cov };
  }
  return { error: null, cov };
}

describe("MBT helpers", () => {
  it("print a replay command that reproduces the shrunk failure", () => {
    const first = run({ seed: 42, cases: 100 });
    expect(first.error).toMatch(/Counterexample: \[inc,inc,inc /);
    const replay = /Replay: AXE_MBT_SEED=(\d+) AXE_MBT_CASES=(\d+) AXE_MBT_PATH=(\S+) AXE_MBT_REPLAY=(\S+) npm test/.exec(first.error!);
    expect(replay).not.toBeNull();
    const [, seed, cases, path, commands] = replay!;
    const again = run({ seed: Number(seed), cases: Number(cases), path, replay: commands });
    // One run, straight to the same minimal sequence.
    expect(again.error).toMatch(/Property failed after 1 tests/);
    expect(again.error).toMatch(/Counterexample: \[inc,inc,inc /);
  });

  it("give the same sequence fingerprint for the same seed", () => {
    const pass = (seed: number) => {
      const cov = new Coverage("walk");
      runMbt(
        fc.property(mbtCommands({ seed, cases: 50 }, [fc.constant(dec(cov))], { maxCommands: 5 }), fc.nat(9), (cmds, n) => {
          cov.sequence();
          fc.modelRun(() => ({ model: { n }, real: { n } }), cmds);
        }),
        { seed, cases: 50 },
      );
      return cov.fingerprint();
    };
    expect(pass(7)).toBe(pass(7));
    expect(pass(7)).not.toBe(pass(8));
  });

  it("count a guard once both branches ran", () => {
    const cov = new Coverage("g", { guards: ["g"], faults: ["f"] });
    cov.guard("g", true);
    cov.fault("f", false);
    expect(cov.missing().guards).toEqual(["g"]);
    expect(cov.missing().faults).toEqual(["f"]);
    cov.guard("g", false);
    cov.fault("f", true);
    expect(cov.missing()).toEqual({ states: [], transitions: [], guards: [], invariants: [], faults: [] });
  });
});
