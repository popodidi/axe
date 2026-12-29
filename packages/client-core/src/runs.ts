/** Which run, and how it ended: what every list and view of runs shares. */
import type { BotRun, TaskRun } from "@axe-os/api-types";

/** Which list of runs an id is from: task runs and bot runs are numbered separately. */
export type RunSource = "task" | "bot";

/** One run. An id alone does not name it. */
export type RunKey = { source: RunSource; runId: number };

/** One row of `runs.list`: a task run or a bot run, tagged by `source`. */
export type RunsListItem = (TaskRun & { source: "task" }) | (BotRun & { source: "bot" });

/** Why a run ended that counts as a failure (`exit` counts only with a non-zero code). */
const FAILED_REASONS = new Set(["spawn_failed", "signal", "kill"]);

/** Whether an ended run failed: a non-zero exit code, or it was killed or never spawned. */
export function runFailed(run: RunsListItem): boolean {
  if (run.live || !run.ended_at) return false;
  const reason = run.source === "task" ? run.end_reason : run.stop_reason;
  if (reason && FAILED_REASONS.has(reason)) return true;
  return run.exit_code !== null && run.exit_code !== 0;
}

/** Which runs a list asks for; `bot` and `context` name bot runs only. */
export type RunsQuery = { live?: boolean; limit?: number; bot?: string; context?: string };
