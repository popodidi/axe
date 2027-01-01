import { labelsOf, matchesScope, scopeOf } from "./scope";
export type Task = {
  id: number;
  title: string;
  detail: string;
  state: string;
  created_at: string;
  updated_at: string;
  runs: number;
  /** API-derived: `blocked` also includes pending timers and dependency waits. */
  status?: string;
  not_before?: string | null;
  /** Derived: prerequisites that are not done yet. */
  waiting_on?: number[];
  deps?: { blocked_by: DepRef[]; blocks: DepRef[] };
  /** Who follows the task up: `bot:<name>` or a person; none: null. */
  owner?: string | null;
  /** Free-form labels: what the task is about. */
  labels?: string[];
  /** The node it was asked to run on before its first run (`node:<id>`, v60). */
  requested_node?: string;
  /** The node its first run stamped (`node:<id>`, v60): it runs only there. */
  pinned_node?: string;
  /** Derived: why it waits for its wake time, as plain text; a list row has the start of it. */
  wait_reason?: string;
};
/**
 * A row of the task list (`GET /api/tasks?all=1&fields=list`): a task without
 * its detail, which only the open task reads (task 3549).
 */
export type TaskRow = Omit<Task, "detail">;
/** `GET /api/tasks?all=1&fields=list`; `since=<cursor>` sends only changed rows. */
export type TaskList = { cursor: number; full: boolean; tasks: TaskRow[] };
/**
 * Applies a list response to the rows held: a full list replaces them, a
 * delta replaces its tasks by id and keeps the rest in id order. The same
 * array comes back when a delta changes nothing.
 */
export function mergeTaskList(held: TaskRow[] | null, list: TaskList): TaskRow[] {
  if (list.full || !held) return list.tasks;
  if (!list.tasks.length) return held;
  const byId = new Map(held.map((t) => [t.id, t]));
  for (const t of list.tasks) byId.set(t.id, t);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}
/** A task's owner and labels for the Owner and Label filters. */
export const taskScope = (t: Pick<Task, "owner" | "labels">) =>
  scopeOf(t.owner, labelsOf(t.labels));
/** The other end of a dependency edge, with its own status. */
export type DepRef = {
  id: number;
  title: string;
  state: string;
  status: string;
};
export type Event = {
  id: number;
  at: string;
  actor: string;
  kind: string;
  body: string | null;
  from_value: string | null;
  to_value: string | null;
};
export type Run = {
  id: number;
  task_id: number;
  agent: string;
  mode: string;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  /** Why it ended (exit, signal, drain, kill, node_stopped, reconciled, spawn_failed, settled); absent before schema v54. */
  end_reason?: string | null;
  current_activity: string | null;
  last_activity_at: string | null;
  log_path: string;
  session_id: string | null;
};
export const states = ["pending", "waiting", "in_progress", "blocked", "escalated", "done"];
type TaskStatus = Pick<Task, "state" | "status" | "waiting_on" | "not_before">;
/** Stable display category for filters, counts and styling; deps take priority. */
export function taskStatus(t: TaskStatus) {
  if (t.state !== "pending") return t.status || t.state;
  if (t.waiting_on?.length) return "blocked";
  if (t.not_before && Date.parse(t.not_before) > Date.now()) return "waiting";
  // Expired wake times must not retain the API's stale derived blocked status.
  if (t.not_before) return "pending";
  return t.status || t.state;
}
export function taskStatusTitle(t: TaskStatus) {
  return taskStatus(t) === "waiting" ? new Date(t.not_before!).toISOString() : undefined;
}
export function taskStatusLabel(t: TaskStatus) {
  const status = taskStatus(t);
  if (status === "waiting")
    return "waiting until " + new Date(t.not_before!).toLocaleString(undefined, {
      month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    });
  if (status === "blocked" && t.waiting_on?.length)
    return `blocked (${t.state === "blocked" ? "hold+deps" : "deps"} ${idList(t.waiting_on)})`;
  return status.replace("_", " ");
}
/** Why a task waits for its wake time, or undefined when it waits for anything else. */
export function timedWaitReason(t: TaskStatus & Pick<Task, "wait_reason">) {
  return taskStatus(t) === "waiting" ? t.wait_reason : undefined;
}
const idList = (ids: number[]) => ids.map((i) => "#" + i).join(", ");
/** Why the task cannot be claimed, or null when it is ready, running, or done. */
export function waitReason(t: Task) {
  const w = t.waiting_on || [];
  const deps = w.length ? "waiting on prerequisites " + idList(w) : "";
  if (t.state === "escalated")
    return "Escalated: ops/human intervention required; explicitly resume" + (deps ? "; " + deps + "; both must clear" : "");
  if (t.state === "blocked")
    return deps
      ? `Hold (resolve it explicitly) and ${deps}; both must clear`
      : "Hold: resolve it explicitly, then set pending";
  if (taskStatus(t) === "waiting")
    return `${taskStatusLabel(t).replace(/^waiting/, "Waiting")}; becomes ready automatically`;
  if (!deps) return null;
  return t.state === "pending"
    ? `${deps[0].toUpperCase() + deps.slice(1)}; becomes ready automatically`
    : `${deps[0].toUpperCase() + deps.slice(1)} (prerequisite reopened; not cancelled)`;
}
/** Shared desk/history filters; state is only a task-table filter. */
/**
 * Whether the search `q` matches the task's id, title or detail. List rows
 * have no detail: `hits` are the ids the server found it in
 * (`GET /api/tasks?all=1&fields=id&q=`), when known.
 */
export function matchesQuery(
  t: TaskRow & { detail?: string },
  q: string,
  hits?: ReadonlySet<number> | null,
) {
  const want = q.toLowerCase();
  return (
    `${t.id} ${t.title} ${t.detail ?? ""}`.toLowerCase().includes(want) ||
    !!hits?.has(t.id)
  );
}
export function matchesTask(
  t: TaskRow,
  p: URLSearchParams,
  hits?: ReadonlySet<number> | null,
) {
  return matchesScope(taskScope(t), p) && matchesQuery(t, p.get("q") || "", hits);
}
export const taskSortColumns = [
  { key: "id", label: "ID" },
  { key: "title", label: "Task" },
  { key: "owner", label: "Owner" },
  { key: "state", label: "State" },
  { key: "created_at", label: "Created" },
] as const;
export function taskSort(value: string | null) {
  if (value === "oldest" || value === "newest")
    return { key: "created_at", direction: value === "oldest" ? "asc" : "desc" };
  const [key, direction] = (value || "").split(":");
  return taskSortColumns.some((column) => column.key === key) &&
    (direction === "asc" || direction === "desc")
    ? { key, direction }
    : null;
}
function compareTasks(a: TaskRow, b: TaskRow, value: string | null) {
  const sort = taskSort(value);
  // Preserve the original default order and legacy URL aliases exactly.
  if (!sort || value === "oldest" || value === "newest")
    return (value === "oldest" ? 1 : -1) *
      (a.created_at.localeCompare(b.created_at) || a.id - b.id);
  const read = (task: TaskRow): string | number | null => {
    if (sort.key === "id") return task.id;
    if (sort.key === "created_at") {
      const time = Date.parse(task.created_at);
      return Number.isFinite(time) ? time : null;
    }
    return (sort.key === "state" ? taskStatus(task).replace("_", " ") :
      sort.key === "owner" ? task.owner || "" : task[sort.key as "title"]).trim() || null;
  };
  const left = read(a), right = read(b);
  // Empty values always trail populated values; ties always use ascending ID.
  if (left === null || right === null)
    return left === right ? a.id - b.id : left === null ? 1 : -1;
  const order = typeof left === "number" && typeof right === "number"
    ? left - right
    : String(left).localeCompare(String(right), "en", { sensitivity: "base" });
  return order * (sort.direction === "asc" ? 1 : -1) || a.id - b.id;
}
export function selectTasks<T extends TaskRow>(
  tasks: T[],
  p: URLSearchParams,
  hits?: ReadonlySet<number> | null,
) {
  return tasks
    .filter(
      (t) =>
        matchesScope(taskScope(t), p) &&
        (p.get("state")
          ? p.get("state") === "all" ||
            (p.get("state") === "active"
              ? t.state !== "done"
              : taskStatus(t) === p.get("state"))
          : true) &&
        matchesQuery(t, p.get("q") || "", hits),
    )
    .sort((a, b) => compareTasks(a, b, p.get("sort")));
}
export function pageNumber(p: URLSearchParams) {
  return Math.max(1, Math.floor(Number(p.get("page")) || 1));
}
export function isDiff(e: Event) {
  return (
    e.kind === "edit" && /^--- detail\r?\n\+\+\+ detail/.test(e.body || "")
  );
}
export function safeLink(s: string) {
  try {
    const u = new URL(s);
    return ["http:", "https:"].includes(u.protocol) ? u.href : undefined;
  } catch {
    return undefined;
  }
}
export function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Artifacts are unique by displayed value; the audit events stay untouched. */
export function selectArtifacts(events: readonly Event[]) {
  const seen = new Set<string>();
  return events.filter((event) => {
    if (event.kind !== "artifact") return false;
    const value = event.body || event.to_value || "";
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}
