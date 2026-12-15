/**
 * Shared TypeScript model-based testing helpers (axe-mbt.md; plan §6, D6):
 * seeded fast-check runs with shrinking and deterministic replay, fault
 * classes for the mocked dependency boundary, and a behavioral coverage
 * report (states, transitions, guards, invariants, faults, sequences and
 * depth). Apps bring their own models, commands and drivers.
 *
 * Environment: AXE_MBT_CASES (generated sequences, default 100),
 * AXE_MBT_SEED (replay a run), AXE_MBT_PATH (replay one shrunk case) and
 * AXE_MBT_REPORT (a directory: each run writes <name>.json and <name>.md).
 */
import * as fc from "fast-check";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export { fc };

type Env = Record<string, string | undefined>;
const env = (): Env =>
  (globalThis as { process?: { env: Env } }).process?.env ?? {};

export type MbtConfig = { cases: number; seed: number; path?: string; reportDir?: string };

/** The run's cases and seed: from the environment, else a fresh seed. */
export function mbtConfig(defaults: { cases?: number } = {}): MbtConfig {
  const e = env();
  const cases = Number(e.AXE_MBT_CASES) || defaults.cases || 100;
  const seed = e.AXE_MBT_SEED ? Number(e.AXE_MBT_SEED) : (Date.now() ^ (Math.random() * 0x7fffffff)) | 0;
  return { cases, seed, path: e.AXE_MBT_PATH || undefined, reportDir: e.AXE_MBT_REPORT || undefined };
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
  }
  state(name: string) {
    this.bump(this.states, name);
  }
  transition(from: string, action: string, to: string) {
    this.steps++;
    this.depth++;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    this.bump(this.transitions, `${from} --${action}--> ${to}`);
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
      cases: config.cases,
      sequences: this.sequences,
      steps: this.steps,
      maxDepth: this.maxDepth,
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
      `| Seed | \`${j.seed}\` |`,
      `| Sequences (cases) | ${j.sequences} (${j.cases} requested) |`,
      `| Steps / max depth | ${j.steps} / ${j.maxDepth} |`,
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
export function replayCommand(config: MbtConfig, path?: string, command = "npm test") {
  const p = path ?? config.path;
  return `AXE_MBT_SEED=${config.seed} AXE_MBT_CASES=${config.cases}${p ? ` AXE_MBT_PATH=${p}` : ""} ${command}`;
}

/**
 * Run a seeded fast-check property with the run's config: shrinking on, the
 * seed always printed, and on failure the replay command for the shrunk case.
 */
export function runMbt<T>(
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
    const replay = replayCommand(config, details.counterexamplePath ?? undefined, command);
    throw new Error(`${fc.defaultReportMessage(details) ?? "MBT failed"}\nReplay: ${replay}`);
  };
  const out = fc.check(property as fc.IProperty<T>, params) as fc.RunDetails<T> | Promise<fc.RunDetails<T>>;
  if (out instanceof Promise) return out.then(fail);
  fail(out);
}
