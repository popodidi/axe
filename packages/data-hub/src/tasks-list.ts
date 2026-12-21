/**
 * `tasks.list` filtering and ordering (pure, no I/O).
 *
 * The server filters by state, owner, label, node and repo
 * (`GET /api/tasks`); the hub applies the same filters again (so an older
 * server that ignores one still gets the right rows), then the free-text
 * search, sort and limit, which never trigger a refetch.
 */
import type { TaskSummary } from "@axe-os/api-types";
import type { TasksListSort, ViewSpec } from "./types";

type TasksListSpec = Extract<ViewSpec, { kind: "tasks.list" }>;

/** The pseudo state for every task that is not done (the server's default list). */
export const ACTIVE_TASKS = "active";

/** Key of the fetched list: only the server-side filters. */
export function tasksListFetchKey(spec: TasksListSpec): string {
  return `tasks.list:${spec.state ?? ""}:${spec.owner ?? ""}:${spec.label ?? ""}:${spec.node ?? ""}:${spec.repo ?? ""}`;
}

function nodeId(node: string | null | undefined): string | null {
  if (!node) return null;
  const id = node.startsWith("node:") ? node.slice("node:".length) : node;
  return id && id !== "default" && id !== "none" ? id : null;
}

/** Whether `task` matches every token of `q` (`#id`, id, title, owner or label; case-insensitive). */
export function taskMatches(task: TaskSummary, q: string): boolean {
  const tokens = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = [task.title, task.owner ?? "", ...task.labels, ...(task.repos ?? [])].join("\n").toLowerCase();
  return tokens.every((tok) => {
    const id = /^#?(\d+)$/.exec(tok);
    if (id && String(task.id) === id[1]) return true;
    return hay.includes(tok.replace(/^#/, ""));
  });
}

function stamp(at: string): number {
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : 0;
}

const COMPARE: Record<TasksListSort, (a: TaskSummary, b: TaskSummary) => number> = {
  updated: (a, b) => stamp(b.updated_at) - stamp(a.updated_at) || b.id - a.id,
  created: (a, b) => stamp(b.created_at) - stamp(a.created_at) || b.id - a.id,
  id: (a, b) => b.id - a.id,
};

/**
 * Filters, searches, sorts (newest `updated` first by default) and caps
 * `tasks` for `spec`; `total` counts the matches before the limit.
 */
export function selectTasks(tasks: readonly TaskSummary[], spec: TasksListSpec): { tasks: TaskSummary[]; total: number } {
  const node = nodeId(spec.node);
  const matched = tasks.filter((t) => {
    if (spec.state === ACTIVE_TASKS ? t.state === "done" : spec.state && t.state !== spec.state) return false;
    if (spec.owner && t.owner !== spec.owner) return false;
    if (spec.label && !t.labels.includes(spec.label)) return false;
    if (spec.repo && !(t.repos ?? []).includes(spec.repo)) return false;
    if (node && (nodeId(t.pinned_node) ?? nodeId(t.requested_node)) !== node) return false;
    return spec.q ? taskMatches(t, spec.q) : true;
  });
  matched.sort(COMPARE[spec.sort ?? "updated"]);
  const limit = spec.limit !== undefined && Number.isSafeInteger(spec.limit) && spec.limit > 0 ? spec.limit : null;
  return { tasks: limit !== null ? matched.slice(0, limit) : matched, total: matched.length };
}
