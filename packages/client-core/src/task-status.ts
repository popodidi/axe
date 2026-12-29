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
