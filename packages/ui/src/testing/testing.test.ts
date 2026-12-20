/**
 * The shared MBT helpers apps build on: a failure prints a replay command
 * that reproduces the same shrunk sequence (seed, run path and the
 * commands' own replay path), the same seed gives the same sequence
 * fingerprint, coverage counts a guard only once both branches ran, and an
 * exploring seed also runs the suite's pinned seed into the same coverage.
 */
import { describe, expect, it } from "vitest";
import { Coverage, fc, mbtCommands, mbtConfig, mbtSeeds, runMbt, type MbtConfig } from ".";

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
  it("run the pinned seed after an exploring one, into the same coverage", () => {
    const withEnv = (vars: Record<string, string | undefined>, f: () => void) => {
      const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
      for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
      try {
        f();
      } finally {
        for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    withEnv({ AXE_MBT_SEED: undefined, AXE_MBT_CASES: undefined, AXE_MBT_PATH: undefined }, () => {
      const pinned = mbtConfig({ seed: 11 });
      expect(pinned.coverageSeed).toBeUndefined();
      expect(mbtSeeds(pinned)).toEqual([11]);
    });
    withEnv({ AXE_MBT_SEED: "99", AXE_MBT_CASES: undefined, AXE_MBT_PATH: undefined }, () => {
      const exploring = mbtConfig({ seed: 11 });
      expect(mbtSeeds(exploring)).toEqual([99, 11]);
      // No pinned seed (a fresh-seed suite) or the pinned seed itself: one run.
      expect(mbtSeeds(mbtConfig())).toEqual([99]);
      expect(mbtSeeds(mbtConfig({ seed: 99 }))).toEqual([99]);
    });
    withEnv({ AXE_MBT_SEED: "99", AXE_MBT_CASES: undefined, AXE_MBT_PATH: "3:1" }, () => {
      // Replaying one shrunk case runs only that seed.
      expect(mbtSeeds(mbtConfig({ seed: 11 }))).toEqual([99]);
    });

    // Both seeds' sequences land in one coverage; a failure still names its seed.
    const seen: number[] = [];
    const cov = new Coverage("seeds");
    runMbt(
      fc.property(fc.nat(), (n) => {
        cov.sequence();
        seen.push(n);
      }),
      { seed: 99, cases: 5, coverageSeed: 11 },
    );
    expect(cov.json({ seed: 99, cases: 5, coverageSeed: 11 }).sequences).toBe(10);
    const one: number[] = [];
    runMbt(fc.property(fc.nat(), (n) => void one.push(n)), { seed: 11, cases: 5 });
    expect(seen.slice(5)).toEqual(one);
    expect(() =>
      runMbt(
        fc.property(fc.constant(0), () => {
          throw new Error("planted");
        }),
        { seed: 99, cases: 1, coverageSeed: 11 },
      ),
    ).toThrow(/AXE_MBT_SEED=99 /);
  });
});
