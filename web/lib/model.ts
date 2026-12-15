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
  /** Derived: why a sleeping task waits for `not_before` (`db::WaitWhy`). */
  wait?: WaitWhy | null;
};
/** Why a task waits for its wake time, from the events that set it. */
export type WaitWhy = {
  /** `wait` (axe task wait), `retry` (model API error), `held` (no healthy runtime), `other`. */
  kind: string;
  /** The waiter's own words for `wait`; the error or runtime note otherwise. */
  reason: string;
  /** Model API failure class for `retry`, e.g. `quota_exhausted`. */
  class?: string;
  /** Who set the wake time. */
  by: string;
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
  current_activity: string | null;
  last_activity_at: string | null;
  log_path: string;
  session_id: string | null;
};
export const states = ["pending", "waiting", "in_progress", "blocked", "escalated", "done"];
type TaskStatus = Pick<Task, "state" | "status" | "waiting_on" | "not_before">;
type TaskWait = TaskStatus & Pick<Task, "wait">;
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
const idList = (ids: number[]) => ids.map((i) => "#" + i).join(", ");
/** `in 12 min`, `in 2 h 5 min`, `in 3 days` until `at`; `now` once it passed. */
export function relativeTime(at: string, now = Date.now()) {
  const min = Math.round((Date.parse(at) - now) / 60_000);
  if (!Number.isFinite(min)) return "";
  if (min <= 0) return "now";
  if (min < 60) return `in ${min} min`;
  if (min < 48 * 60) {
    const h = Math.floor(min / 60), m = min % 60;
    return `in ${h} h` + (m ? ` ${m} min` : "");
  }
  return `in ${Math.round(min / (24 * 60))} days`;
}
/** Plain words for a model API failure class; mirrors `dispatch::retry_cause`. */
export function retryCause(cls?: string) {
  switch (cls) {
    case "quota_exhausted": return "quota limit";
    case "out_of_credit": return "out of credit";
    case "auth_invalid": return "login failure";
    case "provider_unavailable": return "provider outage";
    default: return "model API error";
  }
}
/** Cuts `text` to one line of at most `max` characters, with `…`. */
export function clip(text: string, max: number) {
  const line = text.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length > max ? chars.slice(0, max - 1).join("").trimEnd() + "…" : line;
}
/**
 * Why a sleeping task waits, in plain words without its time, or null when
 * it is not waiting or the reason is unknown. The waiter's reason is verbatim
 * (cut to `max`); mirrors `dispatch::wait_why`.
 */
export function waitWhy(t: TaskWait, max = Infinity) {
  const w = t.wait;
  if (!w || taskStatus(t) !== "waiting") return null;
  if (w.kind === "retry")
    return `after ${retryCause(w.class)}` + (w.class ? ` (${w.class})` : "");
  if (w.kind === "held")
    return "held for a healthy runtime" + (w.reason ? ": " + clip(w.reason, max) : "");
  return w.reason ? clip(w.reason, max) : `set by ${w.by}`;
}
/**
 * The wait in one sentence: `Waiting until <time> (in 12 min): <reason>` or
 * `Retry at <time> (in 1 h) after quota limit (quota_exhausted)`; times in
 * the browser's zone. Null when the task is not waiting on a wake time.
 */
export function waitSentence(t: TaskWait, max = Infinity, now = Date.now()) {
  if (taskStatus(t) !== "waiting") return null;
  const when = taskStatusLabel(t).replace(/^waiting until /, "");
  const rel = relativeTime(t.not_before!, now);
  const why = waitWhy(t, max);
  if (t.wait?.kind === "retry") return `Retry at ${when} (${rel}) ${why}`;
  return `Waiting until ${when} (${rel})` + (why ? `: ${why}` : "");
}
/** Longest waiter's reason shown inline; the whole note stays in the task log. */
export const WAIT_REASON_MAX = 160;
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
    return `${waitSentence(t, WAIT_REASON_MAX)}; becomes ready automatically`;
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
