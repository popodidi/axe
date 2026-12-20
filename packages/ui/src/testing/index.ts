/**
 * Shared TypeScript model-based testing helpers (axe-mbt.md; plan §6, D6):
 * seeded fast-check runs with shrinking and deterministic replay, fault
 * classes for the mocked dependency boundary, and a behavioral coverage
 * report (states, transitions, guards, invariants, faults, sequences and
 * depth). Apps bring their own models, commands and drivers.
 *
 * Environment: AXE_MBT_CASES (generated sequences, default 100),
 * AXE_MBT_SEED (explore or replay a run), AXE_MBT_PATH (replay one shrunk
 * case) and AXE_MBT_REPORT (a directory: each run writes <name>.json and
 * <name>.md).
 *
 * An exploring run (AXE_MBT_SEED other than the suite's pinned seed) also
 * runs the pinned seed after it, into the same coverage (`mbtSeeds`): a
 * fresh seed still fails on any model or invariant violation, while the
 * rare branches the pinned seed is known to reach keep counting toward the
 * full coverage every run asserts.
 */
import * as fc from "fast-check";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export { fc };

type Env = Record<string, string | undefined>;
const env = (): Env =>
  (globalThis as { process?: { env: Env } }).process?.env ?? {};

export type MbtConfig = {
  cases: number;
  seed: number;
  /** The suite's pinned default seed and cases ran (no AXE_MBT_SEED or
   * AXE_MBT_CASES): a bounded deterministic run, as on pull requests. */
  pinned?: boolean;
  /** The suite's pinned seed, run after an exploring `seed` into the same
   * coverage (see `mbtSeeds`); unset when the run is pinned or replays one
   * shrunk case. */
  coverageSeed?: number;
  path?: string;
  replay?: string;
  reportDir?: string;
};

/**
 * The run's cases and seed: from the environment, else the suite's defaults.
 * A suite that passes `seed` is pinned by default (axe-mbt.md rollout:
 * bounded deterministic suites on pull requests, broader randomized runs on
 * schedule via AXE_MBT_SEED/AXE_MBT_CASES); without one, a fresh seed.
 */
export function mbtConfig(defaults: { cases?: number; seed?: number } = {}): MbtConfig {
  const e = env();
  const cases = Number(e.AXE_MBT_CASES) || defaults.cases || 100;
  const fresh = (Date.now() ^ (Math.random() * 0x7fffffff)) | 0;
  const seed = e.AXE_MBT_SEED ? Number(e.AXE_MBT_SEED) : (defaults.seed ?? fresh);
  const path = e.AXE_MBT_PATH || undefined;
  return {
    cases,
    seed,
    pinned: !e.AXE_MBT_SEED && !e.AXE_MBT_CASES && defaults.seed !== undefined,
    coverageSeed: defaults.seed !== undefined && seed !== defaults.seed && !path ? defaults.seed : undefined,
    path,
    replay: e.AXE_MBT_REPLAY || undefined,
    reportDir: e.AXE_MBT_REPORT || undefined,
  };
}

/**
 * `fc.commands` that can replay a shrunk sequence: fast-check needs the
 * commands' own replay path (AXE_MBT_REPLAY, printed by runMbt on failure)
 * beside the run's path (AXE_MBT_PATH).
 */
export function mbtCommands<M extends object, R>(
  config: MbtConfig,
  arbs: fc.Arbitrary<fc.AsyncCommand<M, R>>[],
  constraints?: Omit<fc.CommandsContraints, "replayPath">,
): fc.Arbitrary<Iterable<fc.AsyncCommand<M, R>>>;
export function mbtCommands<M extends object, R>(
  config: MbtConfig,
  arbs: fc.Arbitrary<fc.Command<M, R>>[],
  constraints?: Omit<fc.CommandsContraints, "replayPath">,
): fc.Arbitrary<Iterable<fc.Command<M, R>>>;
export function mbtCommands<M extends object, R>(
  config: MbtConfig,
  arbs: fc.Arbitrary<fc.AsyncCommand<M, R>>[] | fc.Arbitrary<fc.Command<M, R>>[],
  constraints: Omit<fc.CommandsContraints, "replayPath"> = {},
) {
  return fc.commands(arbs as fc.Arbitrary<fc.AsyncCommand<M, R>>[], {
    size: "+1",
    ...constraints,
    replayPath: config.replay,
  });
}

/**
 * Faults the mocked boundary (an HTTP API, an event stream) injects, as a
 * dimension of the generated sequence rather than a fixture.
 */
export const FAULTS = ["ok", "conflict", "server_error", "timeout", "malformed", "late"] as const;
export type Fault = (typeof FAULTS)[number];
export const faultArb = (weights: Partial<Record<Fault, number>> = {}) =>
  fc.oneof(
    ...FAULTS.map((f) => ({ arbitrary: fc.constant(f), weight: weights[f] ?? (f === "ok" ? 4 : 1) })),
  );

/** What a mocked fetch answers for a fault (`late` answers ok, after the caller gave up). */
export function faultResponse(fault: Fault): { status: number; body: string } | "hang" {
  switch (fault) {
    case "ok":
    case "late":
      return { status: 200, body: "{}" };
    case "conflict":
      return { status: 409, body: '{"error":"conflict"}' };
    case "server_error":
      return { status: 500, body: '{"error":"internal"}' };
    case "malformed":
      return { status: 200, body: "{not json" };
    case "timeout":
      return "hang";
  }
}

/** Behavioral coverage of one model, filled in by commands as they run. */
export class Coverage {
  readonly states = new Map<string, number>();
  readonly transitions = new Map<string, number>();
  readonly guards = new Map<string, { allowed: number; blocked: number }>();
  readonly invariants = new Map<string, number>();
  readonly faults = new Map<string, { injected: number; recovered: number }>();
  sequences = 0;
  steps = 0;
  maxDepth = 0;
  private depth = 0;
  private trace = createHash("sha256");

  constructor(
    readonly name: string,
    readonly expected: {
      states?: string[];
      transitions?: string[];
      guards?: string[];
      invariants?: string[];
      faults?: string[];
    } = {},
  ) {}

  private bump(m: Map<string, number>, k: string) {
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  /** Call at the start of every generated sequence. */
  sequence() {
    this.sequences++;
    this.depth = 0;
    this.trace.update("#");
  }
  state(name: string) {
    this.bump(this.states, name);
  }
  transition(from: string, action: string, to: string) {
    this.steps++;
    this.depth++;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    this.bump(this.transitions, `${from} --${action}--> ${to}`);
    this.trace.update(`${from}|${action}|${to};`);
    this.state(to);
  }
  guard(name: string, allowed: boolean) {
    const g = this.guards.get(name) ?? { allowed: 0, blocked: 0 };
    if (allowed) g.allowed++;
    else g.blocked++;
    this.guards.set(name, g);
  }
  invariant(name: string) {
    this.bump(this.invariants, name);
  }
  fault(name: string, recovered: boolean) {
    const f = this.faults.get(name) ?? { injected: 0, recovered: 0 };
    f.injected++;
    if (recovered) f.recovered++;
    this.faults.set(name, f);
  }

  /**
   * A digest of every sequence's transitions in order: the same seed (and
   * cases) gives the same fingerprint, so a replay can be shown identical.
   */
  fingerprint() {
    return this.trace.copy().digest("hex").slice(0, 16);
  }

  /** Expected items never seen (a guard counts once both branches ran). */
  missing() {
    const e = this.expected;
    const transitions = new Set([...this.transitions.keys()].map((t) => t.split(" --")[1]?.split("-->")[0]));
    return {
      states: (e.states ?? []).filter((s) => !this.states.has(s)),
      transitions: (e.transitions ?? []).filter((t) => !this.transitions.has(t) && !transitions.has(t)),
      guards: (e.guards ?? []).filter((g) => {
        const x = this.guards.get(g);
        return !x || !x.allowed || !x.blocked;
      }),
      invariants: (e.invariants ?? []).filter((i) => !this.invariants.has(i)),
      faults: (e.faults ?? []).filter((f) => !this.faults.get(f)?.recovered),
    };
  }

  json(config: MbtConfig, command?: string) {
    return {
      model: this.name,
      seed: config.seed,
      coverageSeed: config.coverageSeed ?? null,
      cases: config.cases,
      sequences: this.sequences,
      steps: this.steps,
      maxDepth: this.maxDepth,
      fingerprint: this.fingerprint(),
      states: Object.fromEntries(this.states),
      transitions: Object.fromEntries(this.transitions),
      guards: Object.fromEntries(this.guards),
      invariants: Object.fromEntries(this.invariants),
      faults: Object.fromEntries(this.faults),
      missing: this.missing(),
      replay: replayCommand(config, undefined, command),
    };
  }

  markdown(config: MbtConfig, command?: string) {
    const j = this.json(config, command);
    const pct = (seen: number, all: number) => (all ? `${seen}/${all}` : `${seen}`);
    const e = this.expected;
    const m = j.missing;
    const lines = [
      `## MBT: ${this.name}`,
      "",
      `| Metric | Value |`,
      `|---|---|`,
      `| Seed | \`${j.seed}\`${j.coverageSeed === null ? "" : ` (+ pinned \`${j.coverageSeed}\`)`} |`,
      `| Sequences (cases) | ${j.sequences} (${j.cases} requested) |`,
      `| Steps / max depth | ${j.steps} / ${j.maxDepth} |`,
      `| Sequence fingerprint | \`${j.fingerprint}\` |`,
      `| States | ${pct((e.states?.length ?? this.states.size) - m.states.length, e.states?.length ?? 0)} |`,
      `| Transitions (distinct) | ${this.transitions.size} |`,
      `| Actions | ${pct((e.transitions?.length ?? 0) - m.transitions.length, e.transitions?.length ?? 0)} |`,
      `| Guards (both branches) | ${pct((e.guards?.length ?? this.guards.size) - m.guards.length, e.guards?.length ?? 0)} |`,
      `| Invariants checked | ${pct((e.invariants?.length ?? this.invariants.size) - m.invariants.length, e.invariants?.length ?? 0)} (${[...this.invariants.values()].reduce((a, b) => a + b, 0)} checks) |`,
      `| Faults recovered | ${pct((e.faults?.length ?? this.faults.size) - m.faults.length, e.faults?.length ?? 0)} |`,
      `| Replay | \`${j.replay}\` |`,
      "",
      "| Guard | allowed | blocked |",
      "|---|---|---|",
      ...[...this.guards].map(([k, v]) => `| ${k} | ${v.allowed} | ${v.blocked} |`),
      "",
      "| Fault | injected | recovered |",
      "|---|---|---|",
      ...[...this.faults].map(([k, v]) => `| ${k} | ${v.injected} | ${v.recovered} |`),
      "",
    ];
    return lines.join("\n");
  }

  /** Write <name>.json and <name>.md to AXE_MBT_REPORT, if set. */
  write(config: MbtConfig, command?: string) {
    if (!config.reportDir) return;
    mkdirSync(config.reportDir, { recursive: true });
    const file = this.name.replace(/[^a-z0-9_-]+/gi, "-");
    writeFileSync(join(config.reportDir, `${file}.json`), JSON.stringify(this.json(config, command), null, 2));
    writeFileSync(join(config.reportDir, `${file}.md`), this.markdown(config, command));
  }
}

/** The command that replays this run (with `path`: one shrunk case). */
export function replayCommand(config: MbtConfig, path?: string, command = "npm test", replay?: string) {
  const p = path ?? config.path;
  const r = replay ?? (p ? config.replay : undefined);
  return `AXE_MBT_SEED=${config.seed} AXE_MBT_CASES=${config.cases}${p ? ` AXE_MBT_PATH=${p}` : ""}${r ? ` AXE_MBT_REPLAY=${r}` : ""} ${command}`;
}

/**
 * The seeds a run checks, in order: its own, then the suite's pinned
 * `coverageSeed` when the run explores. For suites that call `fc.assert`
 * themselves; `runMbt` uses it already.
 */
export function mbtSeeds(config: MbtConfig): number[] {
  return config.coverageSeed === undefined || config.coverageSeed === config.seed
    ? [config.seed]
    : [config.seed, config.coverageSeed];
}

/**
 * Run a seeded fast-check property with the run's config (and, on an
 * exploring run, the suite's pinned seed after it: `mbtSeeds`): shrinking
 * on, the seed always printed, and on failure the replay command for the
 * shrunk case.
 */
export function runMbt<T>(
  property: fc.IProperty<T> | fc.IAsyncProperty<T>,
  config: MbtConfig,
  command?: string,
): Promise<void> | void {
  const [first, ...rest] = mbtSeeds(config).map((seed) => ({ ...config, seed, coverageSeed: undefined }));
  const out = runOne(property, first!, command);
  if (!rest.length) return out;
  // An async property checks asynchronously on every seed, a sync one synchronously.
  if (out instanceof Promise) return rest.reduce((p, c) => p.then(() => runOne(property, c, command)), out);
  for (const c of rest) void runOne(property, c, command);
}

function runOne<T>(
  property: fc.IProperty<T> | fc.IAsyncProperty<T>,
  config: MbtConfig,
  command?: string,
): Promise<void> | void {
  const params: fc.Parameters<T> = {
    seed: config.seed,
    numRuns: config.cases,
    path: config.path,
    endOnFailure: false,
  };
  const fail = (details: fc.RunDetails<T>) => {
    if (!details.failed) return;
    // A shrunk fc.commands value names its own replay path (mbtCommands).
    const replayPath = /replayPath="([^"]*)"/.exec(fc.stringify(details.counterexample))?.[1];
    const replay = replayCommand(config, details.counterexamplePath ?? undefined, command, replayPath);
    const cause = details.errorInstance instanceof Error ? `\nCause: ${details.errorInstance.message}` : "";
    throw new Error(`${fc.defaultReportMessage(details) ?? "MBT failed"}${cause}\nReplay: ${replay}`, {
      cause: details.errorInstance,
    });
  };
  const out = fc.check(property as fc.IProperty<T>, params) as fc.RunDetails<T> | Promise<fc.RunDetails<T>>;
  if (out instanceof Promise) return out.then(fail);
  fail(out);
}

export * from "./transport";
