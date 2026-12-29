/** `axe.tasks`: the task board, with counts of the active states, filters and one row per task. */
import type { TaskSummary } from "@axe-os/api-types";
import type { TasksListSnapshot, TasksListSort } from "@axe-os/data-hub";
import type { Block, Choice, Row } from "./blocks";
import { formatTaskStateLabel, relTime } from "./text";
import { botName, described, NO_VALUES, text, waiting, type Values } from "./widget";

/** Rows shown at once; a notice says how many more match. */
export const TASKS_ROW_LIMIT = 200;

const FILTERS: readonly Choice[] = [
  { value: "active", label: "Active" },
  { value: "escalated", label: "Escalated" },
  { value: "done", label: "Done" },
  { value: "all", label: "All" },
];

const SORTS: readonly (Choice & { value: TasksListSort })[] = [
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Newest" },
  { value: "id", label: "Task id" },
];

/** Counts of the not-done states, for the summary strip. */
export function stateCounts(tasks: readonly TaskSummary[]) {
  const c = { in_progress: 0, escalated: 0, waiting: 0, pending: 0 };
  for (const t of tasks) {
    if (t.state === "in_progress") c.in_progress++;
    else if (t.state === "escalated") c.escalated++;
    else if (t.state === "waiting" || t.state === "blocked") c.waiting++;
    else if (t.state === "pending") c.pending++;
  }
  return c;
}

export type TasksData = {
  list?: TasksListSnapshot;
  /** Every active task (one shared fetch): the summary counts and the owner and label choices. */
  active?: TasksListSnapshot;
};

const read = (s: Values) => ({
  filter: FILTERS.find((f) => f.value === s.filter) ?? FILTERS[0]!,
  sort: SORTS.find((f) => f.value === s.sort) ?? SORTS[0]!,
  owner: text(s.owner),
  label: text(s.label),
  q: text(s.q),
});

function countsOf(d: TasksData, s: Values) {
  const { owner, label } = read(s);
  if (d.active?.status !== "ready") return null;
  return stateCounts(d.active.tasks.filter((t) => (!owner || t.owner === owner) && (!label || t.labels.includes(label))));
}

function choicesOf(all: string, names: Iterable<string>, picked: string, say: (name: string) => string): Choice[] {
  const set = new Set(names);
  if (picked) set.add(picked);
  return [{ value: "", label: all }, ...[...set].sort().map((n) => ({ value: n, label: say(n) }))];
}

export const tasks = described<TasksData>()({
  id: "axe.tasks",
  title: "Tasks",
  icon: [{ path: "M6.5 4.25h6.75M6.5 8h6.75M6.5 11.75h6.75" }, { path: "M2.75 4.25 3.5 5l1.25-1.5M2.75 8l.75.75L4.75 7.25M2.75 11.75l.75.75 1.25-1.5" }],
  search: { hint: "Task board", words: "tasks task board progress overview" },
  overview: true,
  heading: () => "Overview",
  inputs: NO_VALUES,
  settings: {
    type: "object",
    additionalProperties: false,
    properties: {
      filter: { type: "string", enum: ["active", "escalated", "done", "all"] },
      owner: { type: "string", maxLength: 128 },
      label: { type: "string", maxLength: 128 },
      sort: { type: "string", enum: ["updated", "created", "id"] },
    },
  },
  defaults: { filter: "active", sort: "updated" },
  views: ["tasks.list"],

  reads: (s) => {
    const { filter, sort, owner, label, q } = read(s);
    return {
      list: {
        kind: "tasks.list",
        // `all` reads every task.
        ...(filter.value !== "all" ? { state: filter.value } : {}),
        ...(owner ? { owner } : {}),
        ...(label ? { label } : {}),
        ...(q.trim() ? { q: q.trim() } : {}),
        sort: sort.value,
        limit: TASKS_ROW_LIMIT,
      },
      active: { kind: "tasks.list", state: "active" },
    };
  },

  tick: () => 60_000,

  // The title names the scope: "Active", "Escalated · cos · axe-os".
  head: (d, s) => {
    const { filter, owner, label } = read(s);
    const title = [filter.label, botName(owner), label].filter(Boolean).join(" · ");
    const snap = d.list;
    const spoken = snap?.status === "ready" ? `${snap.total} tasks` : "";
    if (waiting(snap, snap?.tasks.length ?? 0)) return { title, state: "loading", spoken };
    if (snap?.status === "error") return { title, state: "error", error: snap.error ?? "Failed to load tasks", badge: { text: "Error", tone: "danger" }, spoken };
    const escalated = countsOf(d, s)?.escalated ?? 0;
    return { title, state: "ready", spoken, ...(escalated > 0 ? { badge: { text: `${escalated} escalated`, tone: "danger" } } : {}) };
  },

  describe: (d, s, now) => {
    const { filter, sort, owner, label, q } = read(s);
    const counts = countsOf(d, s);
    const active = d.active?.tasks ?? [];
    const stat = (name: string, state: keyof ReturnType<typeof stateCounts>) => ({ label: name, value: counts?.[state] ?? null, mark: { task: state } });
    const out: Block[] = [
      {
        type: "stats",
        label: "Active tasks",
        items: [stat("In progress", "in_progress"), stat("Escalated", "escalated"), stat("Waiting", "waiting"), stat("Pending", "pending")],
      },
      {
        type: "filters",
        items: [
          { kind: "pills", key: "filter", label: "Show", value: filter.value, options: FILTERS },
          { kind: "search", key: "q", label: "Search tasks", value: q, placeholder: "Search tasks or #id" },
          {
            kind: "select",
            key: "owner",
            label: "Owner",
            value: owner,
            options: choicesOf("All owners", active.flatMap((t) => (t.owner ? [t.owner] : [])), owner, botName),
          },
          { kind: "select", key: "label", label: "Label", value: label, options: choicesOf("All labels", active.flatMap((t) => t.labels), label, (l) => l) },
          { kind: "select", key: "sort", label: "Sort", value: sort.value, options: SORTS },
        ],
      },
    ];
    const snap = d.list;
    const narrowed = Boolean(owner || label || q.trim() || filter.value !== "active");
    if (!snap || waiting(snap, snap.tasks.length)) out.push({ type: "loading", label: "Loading tasks…", rows: 4 });
    else if (snap.status === "error")
      out.push({
        type: "notice",
        kind: "error",
        text: `Unable to load tasks: ${snap.error ?? "unknown error"}`,
        action: { label: "Retry", action: { reload: "tasks" } },
      });
    else if (snap.tasks.length === 0)
      out.push({
        type: "notice",
        kind: "empty",
        text: narrowed ? "No tasks match these filters." : "No active tasks.",
        ...(narrowed ? { action: { label: "Clear filters", action: { set: { filter: "active", owner: "", label: "", q: "" } } } } : {}),
      });
    else {
      out.push({
        type: "list",
        label: "Tasks",
        rows: snap.tasks.map(
          (t): Row => ({
            key: String(t.id),
            mark: { task: t.state },
            state: formatTaskStateLabel(t.state),
            id: `#${t.id}`,
            title: t.title,
            where: botName(t.owner),
            time: { text: relTime(t.updated_at, now), at: t.updated_at },
            about: `#${t.id} · ${formatTaskStateLabel(t.state)}`,
            action: { open: `task:${t.id}` },
          }),
        ),
      });
      if (snap.total > snap.tasks.length)
        out.push({ type: "notice", kind: "partial", text: `Showing ${snap.tasks.length} of ${snap.total}. Narrow the filters or search to see the rest.` });
    }
    return out;
  },
});
