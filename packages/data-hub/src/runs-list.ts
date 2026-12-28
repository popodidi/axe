/**
 * `runs.list` and `asks.list` shaping (pure, no I/O).
 *
 * `runs.list` merges task runs (`GET /api/runs`) and bot runs
 * (`GET /api/bot-runs`) into one feed, newest start first. `asks.list` keeps
 * the server's asks (`GET /api/asks`), newest first.
 */
import type { Ask, BotRun, TaskRun } from "@axe-os/api-types";
import type { RunsListItem, ViewSpec } from "./types";

type RunsListSpec = Extract<ViewSpec, { kind: "runs.list" }>;
type AsksListSpec = Extract<ViewSpec, { kind: "asks.list" }>;

/** Rows a `runs.list` fetches from each source when the spec gives no limit. */
export const DEFAULT_RUNS_LIMIT = 100;

/** Why a run ended that counts as a failure (`exit` counts only with a non-zero code). */
const FAILED_REASONS = new Set(["spawn_failed", "signal", "kill"]);

/** Whether an ended run failed: a non-zero exit code, or it was killed or never spawned. */
export function runFailed(run: RunsListItem): boolean {
  if (run.live || !run.ended_at) return false;
  const reason = run.source === "task" ? run.end_reason : run.stop_reason;
  if (reason && FAILED_REASONS.has(reason)) return true;
  return run.exit_code !== null && run.exit_code !== 0;
}

/** Task and bot runs in one list, newest start first (ties: live first, then the higher id). */
export function mergeRuns(taskRuns: readonly TaskRun[], botRuns: readonly BotRun[], spec: RunsListSpec): RunsListItem[] {
  const out: RunsListItem[] = [];
  if (spec.source !== "bot") for (const r of taskRuns) out.push({ ...r, source: "task" });
  if (spec.source !== "task") for (const r of botRuns) out.push({ ...r, source: "bot" });
  const at = (r: RunsListItem) => {
    const t = Date.parse(r.started_at);
    return Number.isFinite(t) ? t : 0;
  };
  out.sort((a, b) => at(b) - at(a) || Number(b.live) - Number(a.live) || b.id - a.id);
  const live = spec.live ? out.filter((r) => r.live) : out;
  return live.slice(0, spec.limit ?? DEFAULT_RUNS_LIMIT);
}

/** Key of a `runs.list` fetch. */
export function runsListKey(spec: RunsListSpec): string {
  return `runs.list:${spec.source ?? ""}:${spec.bot ?? ""}:${spec.context ?? ""}:${spec.live ? 1 : 0}:${spec.limit ?? ""}`;
}

/** Key of an `asks.list` fetch. */
export function asksListKey(spec: AsksListSpec): string {
  return `asks.list:${spec.since ?? ""}:${spec.unrated ? 1 : 0}:${spec.bot ?? ""}:${spec.label ?? ""}`;
}

/** Asks newest first; with `unrated`, only those with no rating (an older server may ignore the flag). */
export function sortAsks(asks: readonly Ask[], spec: AsksListSpec): Ask[] {
  const kept = spec.unrated ? asks.filter((a) => !a.rating) : [...asks];
  const at = (a: Ask) => {
    const t = Date.parse(a.at);
    return Number.isFinite(t) ? t : 0;
  };
  return kept.sort((a, b) => at(b) - at(a) || b.id.localeCompare(a.id));
}
