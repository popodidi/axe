/**
 * Bundled `axe.tasks` preset (`canvas.widget.v1`, Tier 1, read-only in v1).
 *
 * The task board: active-state counts, a filter row (state, owner, label,
 * search, sort) and a dense task list backed by the data hub's `tasks.list`
 * (server filters; search, sort and limit applied in the hub). A row opens
 * its task by the click rule (`useTaskPane`). No actions and no CLI hints:
 * chat stays the mutation surface.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Button, formatTaskStateLabel, relTime, Search, Select, Skeleton, StatusIcon, type Option } from "@axe-os/ui";
import type { TaskSummary } from "@axe-os/api-types";
import type { TasksListSnapshot, TasksListSort } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspaceStore } from "../../workspace-store";
import { useTaskPane } from "./overview-parts";
import styles from "./tasks-preset.module.css";

export type TasksFilter = "active" | "escalated" | "done" | "all";

/** Rows drawn at once; the footer says how many more match. */
export const TASKS_ROW_LIMIT = 200;
const SEARCH_DEBOUNCE_MS = 200;

const FILTERS: { id: TasksFilter; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "escalated", label: "Escalated" },
  { id: "done", label: "Done" },
  { id: "all", label: "All" },
];

const SORTS: Option[] = [
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Newest" },
  { value: "id", label: "Task id" },
];

/** The `tasks.list` state for a filter pill (`all` fetches every task). */
function stateOf(filter: TasksFilter): string | undefined {
  return filter === "all" ? undefined : filter;
}

function filterOf(v: unknown): TasksFilter {
  return v === "escalated" || v === "done" || v === "all" ? v : "active";
}

function sortOf(v: unknown): TasksListSort {
  return v === "created" || v === "id" ? v : "updated";
}

const str = (v: unknown) => (typeof v === "string" && v ? v : "");

/** `bot:cos` reads as `cos`; any other owner as written. */
function ownerName(owner: string | null | undefined): string {
  if (!owner) return "";
  return owner.startsWith("bot:") ? owner.slice(4) : owner;
}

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

function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

type TasksUiState = { linkedPaneId?: string; q?: string };

export function TasksPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const workspace = useWorkspaceStore();
  const filter = filterOf(pane.config.filter);
  const sort = sortOf(pane.config.sort);
  const owner = str(pane.config.owner);
  const label = str(pane.config.label);
  const now = useNow();

  const [q, setQState] = useState(() => str(host.getState<TasksUiState>()?.q));
  // Set from outside (remote control's `uiState`): the box follows.
  const savedQ = str((pane.uiState as TasksUiState | undefined)?.q);
  const [lastSavedQ, setLastSavedQ] = useState(savedQ);
  if (savedQ !== lastSavedQ) {
    setLastSavedQ(savedQ);
    if (savedQ !== q) setQState(savedQ);
  }
  const [debouncedQ, setDebouncedQ] = useState(q);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q]);

  const [list, setList] = useState<TasksListSnapshot | null>(null);
  // Every active task (one shared fetch): the summary counts and the owner/label options.
  const [activeAll, setActiveAll] = useState<TasksListSnapshot | null>(null);

  useEffect(() => {
    const state = stateOf(filter);
    return host.hub.subscribe(
      {
        kind: "tasks.list",
        ...(state ? { state } : {}),
        ...(owner ? { owner } : {}),
        ...(label ? { label } : {}),
        ...(debouncedQ.trim() ? { q: debouncedQ.trim() } : {}),
        sort,
        limit: TASKS_ROW_LIMIT,
      },
      (s) => setList(s),
    );
  }, [host, filter, sort, owner, label, debouncedQ]);
  useEffect(() => host.hub.subscribe({ kind: "tasks.list", state: "active" }, (s) => setActiveAll(s)), [host]);

  const counts = useMemo(() => {
    if (!activeAll || activeAll.status !== "ready") return null;
    const scoped = activeAll.tasks.filter((t) => (!owner || t.owner === owner) && (!label || t.labels.includes(label)));
    return stateCounts(scoped);
  }, [activeAll, owner, label]);

  const ownerOptions = useMemo<Option[]>(() => {
    const names = new Set<string>();
    for (const t of activeAll?.tasks ?? []) if (t.owner) names.add(t.owner);
    if (owner) names.add(owner);
    return [{ value: "", label: "All owners" }, ...[...names].sort().map((o) => ({ value: o, label: ownerName(o) }))];
  }, [activeAll, owner]);

  const labelOptions = useMemo<Option[]>(() => {
    const names = new Set<string>();
    for (const t of activeAll?.tasks ?? []) for (const l of t.labels) names.add(l);
    if (label) names.add(label);
    return [{ value: "", label: "All labels" }, ...[...names].sort().map((l) => ({ value: l, label: l }))];
  }, [activeAll, label]);

  // The header names the scope: "Active", "Escalated · cos · axe-os".
  const scopeTitle = [FILTERS.find((f) => f.id === filter)?.label ?? "Active", ownerName(owner), label].filter(Boolean).join(" · ");
  useEffect(() => {
    if (!list || list.status === "idle" || (list.status === "loading" && list.tasks.length === 0)) {
      host.setReadiness("loading");
      host.setTitle(scopeTitle);
    } else if (list.status === "error") {
      host.setReadiness("error", list.error ?? "Failed to load tasks");
      host.setTitle(scopeTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const escalated = counts?.escalated ?? 0;
      host.setTitle(scopeTitle, escalated > 0 ? { text: `${escalated} escalated`, tone: "danger" } : undefined);
    }
  }, [host, list, counts, scopeTitle]);

  const configure = useCallback(
    (config: Record<string, unknown>) => {
      const patch = { mode: "patch" as const, config };
      if (host.configurePane) host.configurePane(patch);
      else workspace.getState().configurePane(pane.paneId, patch);
    },
    [host, workspace, pane.paneId],
  );

  const setQ = (next: string) => {
    setQState(next);
    host.setState<TasksUiState>({ ...(host.getState<TasksUiState>() ?? {}), q: next });
  };

  // The `axe.task` pane this board opened, while it is still in the active tab, and the task it shows.
  const { openTask, shownTaskId } = useTaskPane(pane, host);

  const retry = () => host.hub.touch("tasks", { force: true });
  const clearFilters = () => {
    setQ("");
    configure({ filter: "active", owner: "", label: "" });
  };

  const narrowed = Boolean(owner || label || debouncedQ.trim() || filter !== "active");
  const loading = !list || list.status === "idle" || (list.status === "loading" && list.tasks.length === 0);

  return (
    <div className={styles.root} data-testid={`tasks-preset-${pane.paneId}`}>
      <dl className={styles.strip} aria-label="Active tasks" data-testid={`tasks-strip-${pane.paneId}`}>
        <Stat label="In progress" value={counts?.in_progress} state="in_progress" />
        <Stat label="Escalated" value={counts?.escalated} state="escalated" />
        <Stat label="Waiting" value={counts?.waiting} state="waiting" />
        <Stat label="Pending" value={counts?.pending} state="pending" />
      </dl>

      <div className={styles.controls}>
        <div className={styles.pills} role="radiogroup" aria-label="Show">
          {FILTERS.map((f) => (
            <button data-command="pane.settings"
              key={f.id}
              type="button"
              role="radio"
              aria-checked={filter === f.id}
              className={styles.pill}
              data-active={filter === f.id || undefined}
              onClick={() => configure({ filter: f.id })}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className={styles.fields}>
          <Search data-command="pane.settings"
            compact
            className={styles.search}
            placeholder="Search tasks or #id"
            aria-label="Search tasks"
            value={q}
            onChange={(e) => setQ(e.currentTarget.value)}
          />
          <Select data-command="pane.settings" ariaLabel="Owner" value={owner} options={ownerOptions} onChange={(v) => configure({ owner: v })} />
          <Select data-command="pane.settings" ariaLabel="Label" value={label} options={labelOptions} onChange={(v) => configure({ label: v })} />
          <Select data-command="pane.settings" ariaLabel="Sort" value={sort} options={SORTS} onChange={(v) => configure({ sort: v })} />
        </div>
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label="Loading tasks…" lines={4} />
        </div>
      ) : list.status === "error" ? (
        <div className={styles.stateBox}>
          <Alert>Unable to load tasks: {list.error ?? "unknown error"}</Alert>
          <Button data-command="pane.press" size="sm" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : list.tasks.length === 0 ? (
        <div className={styles.empty} role="status">
          <span>{narrowed ? "No tasks match these filters." : "No active tasks."}</span>
          {narrowed && (
            <Button data-command="pane.press" size="sm" variant="ghost" onClick={clearFilters}>
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        <>
          <ul className={styles.list} aria-label="Tasks" data-testid={`tasks-list-${pane.paneId}`}>
            {list.tasks.map((t) => (
              <li key={t.id}>
                <button data-command="link.open"
                  type="button"
                  className={styles.row}
                  data-state={t.state}
                  data-selected={shownTaskId === t.id || undefined}
                  aria-current={shownTaskId === t.id ? "true" : undefined}
                  data-testid={`tasks-row-${t.id}`}
                  data-link={`task:${t.id}`}
                  onClick={(e) => openTask(t.id, e)}
                  title={`#${t.id} · ${formatTaskStateLabel(t.state)}`}
                >
                  <span className={styles.icon} data-state={t.state} aria-hidden="true">
                    <StatusIcon state={t.state} />
                  </span>
                  <span className={styles.id}>#{t.id}</span>
                  <span className={styles.rowTitle}>{t.title}</span>
                  <span className={styles.rowMeta}>
                    <span className={styles.state} data-state={t.state}>
                      {formatTaskStateLabel(t.state)}
                    </span>
                    {t.owner && <span className={styles.owner}>{ownerName(t.owner)}</span>}
                    <time className={styles.time} dateTime={t.updated_at}>
                      {relTime(t.updated_at, now)}
                    </time>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {list.total > list.tasks.length && (
            <p className={styles.more} role="status">
              Showing {list.tasks.length} of {list.total}. Narrow the filters or search to see the rest.
            </p>
          )}
        </>
      )}
      <span className={styles.srOnly} aria-live="polite">
        {list?.status === "ready" ? `${list.total} tasks` : ""}
      </span>
    </div>
  );
}

function Stat({ label, value, state }: { label: string; value: number | undefined; state: string }) {
  return (
    <div className={styles.stat} data-state={state} data-zero={value === 0 || undefined}>
      <dt className={styles.statLabel}>
        <span className={styles.dot} data-state={state} aria-hidden="true" />
        {label}
      </dt>
      <dd className={styles.statValue}>{value ?? "–"}</dd>
    </div>
  );
}
