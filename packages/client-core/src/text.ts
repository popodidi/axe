/** Short words every client uses for times and states. */

const pad = (n: number) => String(n).padStart(2, "0");

/** `850ms`, `12s`, `3m 05s`, `1h 02m`. */
export function duration(ms: number) {
  if (!(ms >= 0)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
}

/** `in 18m`, `3h ago`: a coarse distance from `now` (ms). */
export function relTime(at: string | number, now: number): string {
  const t = typeof at === "number" ? at * 1000 : Date.parse(at);
  if (!Number.isFinite(t)) return "";
  const d = Math.round((t - now) / 60_000);
  const abs = Math.abs(d);
  const span = abs < 1 ? "now" : abs < 60 ? `${abs}m` : abs < 48 * 60 ? `${Math.round(abs / 60)}h` : `${Math.round(abs / 1440)}d`;
  if (span === "now") return "now";
  return d > 0 ? `in ${span}` : `${span} ago`;
}

const TASK_STATE_LABELS: Record<string, string> = {
  pending: "Pending",
  in_progress: "In progress",
  blocked: "Blocked",
  waiting: "Waiting",
  escalated: "Escalated",
  done: "Done",
};

/**
 * Format a raw axe task state enum (`in_progress`, `pending`, `blocked`,
 * `waiting`, `escalated`, `done`) into a human-readable display label
 * (`In progress`, `Pending`, `Blocked`, `Waiting`, `Escalated`, `Done`).
 *
 * Raw API/storage enums remain unchanged; unknown states have underscores
 * replaced with spaces and sentence-cased without conflating distinct states.
 */
export function formatTaskStateLabel(state: string): string {
  const trimmed = state.trim();
  if (!trimmed) return "";
  const known = TASK_STATE_LABELS[trimmed];
  if (known) return known;
  const spaced = trimmed.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
