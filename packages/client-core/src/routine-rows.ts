/** A schedule in a list. Only a routine that has fired can open a task. */
import type { RoutineSummary } from "@axe-os/api-types";
import type { Row } from "./blocks";
import { ownerKey } from "./pulse";
import { when } from "./runtime-rows";

export function routineRows(routines: readonly RoutineSummary[], now: number): Row[] {
  const next = (r: RoutineSummary) => r.enabled && !r.archived && r.next_at > 0 ? r.next_at : Infinity;
  return [...routines]
    .sort((a, b) => next(a) - next(b) || a.name.localeCompare(b.name))
    .map((r) => ({
      key: `routine-${r.id}`,
      title: r.name || r.title,
      whole: true,
      mark: { tone: r.archived || !r.enabled ? "idle" : "ok" },
      state: r.archived ? "Archived" : r.enabled ? "On" : "Paused",
      by: [ownerKey(r.owner), [r.cron, r.timezone].filter(Boolean).join(" ")].filter(Boolean).join(" · "),
      where: Number.isFinite(next(r)) ? `Next ${when(r.next_at, now)}` : undefined,
      took: r.latest_task ? `Last task #${r.latest_task}` : "No task yet",
      detail: r.name ? r.title : undefined,
      action: r.latest_task ? { open: `task:${r.latest_task}` } : undefined,
    }));
}
