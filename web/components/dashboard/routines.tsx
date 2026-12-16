"use client";
import { useEffect, useState } from "react";
import Markdown from "../../app/markdown";
import {
  Alert,
  Button,
  EmptyState,
  Panel,
  PanelHead,
  Skeleton,
  StatusPill,
  Table,
  Tag,
  Td,
  Th,
  LabelChips,
  OneLine,
  Popover,
  PopoverRow,
} from "../ui";
import { nextRuns, runLabel } from "../../lib/cron";
import type { Task } from "../../lib/model";
import { Chips, Facts, ItemPane, ListEmpty, PaneSection, StateBadge, type Tone } from "./side-pane";
import styles from "./routines.module.css";
import { labelsOf, matchesScope, scopeOf } from "../../lib/scope";
type Routine = {
  id: number;
  name: string;
  /** The created tasks' owner and labels (the template's). */
  owner?: string | null;
  labels?: string[];
  cron: string;
  timezone: string;
  title: string;
  detail: string;
  enabled: boolean;
  archived: boolean;
  next_at: number;
  latest_task: number | null;
};
type Occurrence = {
  id: number;
  task_id: number;
  identity: string;
  created_at: string;
  title: string;
  state: string;
};
/** A routine's owner and labels for the Owner and Label filters, as
 * `axe routine list` matches them. */
export const routineScope = (r: Pick<Routine, "owner" | "labels">) =>
  scopeOf(r.owner, labelsOf(r.labels));
export type RoutinesState = { rows: Routine[] | null; error: string };
const status = (r: Routine) =>
  r.archived ? "Archived" : r.enabled ? "Enabled" : "Paused";
// Every status status() can return, as options for the list's Status filter.
export const routineStatuses = ["Enabled", "Paused", "Archived"].map((label) => ({
  value: label.toLowerCase(),
  label,
}));
const next = (r: Routine) =>
  r.enabled && !r.archived ? new Date(r.next_at * 1000).toLocaleString() : "—";
/**
 * The cron, opening a popover with its next runs in the routine's zone (the
 * server's next trigger first, lib/cron.ts for the rest). Paused and
 * archived routines have no next runs, so the cron is plain text.
 */
function Schedule({ r }: { r: Routine }) {
  if (!r.enabled || r.archived) return <>{r.cron}</>;
  return (
    <Popover
      title={`Next runs · ${r.timezone}`}
      trigger={
        <button type="button" className={styles.cron} aria-label={`Schedule ${r.cron}: show next runs`}>
          {r.cron}
        </button>
      }
    >
      {nextRuns(r.cron, r.timezone, r.next_at, 4).map((t) => {
        const l = runLabel(t, r.timezone);
        return <PopoverRow key={t} label={l.day} value={l.time} />;
      })}
    </Popover>
  );
}
async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal });
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  return r.json();
}
// Polls the routine list every five seconds with one request in flight and
// keeps stale data on errors. Shared by the list and the routine pane.
export function useRoutines(base: string, enabled: boolean): RoutinesState {
  const [rows, setRows] = useState<Routine[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const rows = await get<Routine[]>(base + "/api/routines", c.signal);
        if (!c.signal.aborted) {
          setRows(rows);
          setError("");
        }
      } catch (e) {
        if (!c.signal.aborted) setError(String(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, enabled]);
  return { rows, error };
}
// Paused and archived are labels, not faded rows.
const tones: Record<string, Tone> = { Enabled: "ok", Paused: "warn", Archived: "neutral" };
function StatusLabel({ r }: { r: Routine }) {
  return <StateBadge tone={tones[status(r)]}>{status(r)}</StateBadge>;
}
// The routine table: like Tasks, a row opens the routine in a side pane.
export function RoutineList({
  state: { rows, error },
  params,
  onOpen,
  onOpenTask,
  onOpenServices,
  onClearFilters,
}: {
  state: RoutinesState;
  params: URLSearchParams;
  onOpen: (id: number, keyboard: boolean) => void;
  onOpenTask: (id: number) => void;
  onOpenServices?: () => void;
  onClearFilters?: () => void;
}) {
  const selected = params.get("routine");
  const q = (params.get("q") || "").toLowerCase();
  const filtered = rows?.filter(
    (r) =>
      matchesScope(routineScope(r), params) &&
      (!params.get("status") ||
        status(r).toLowerCase() === params.get("status")) &&
      `${r.name} ${r.title} ${r.detail}`.toLowerCase().includes(q),
  );
  return (
    <div className={styles.stack}>
      {error && (
        <Alert>Unable to load routines: {error}. Retrying automatically.</Alert>
      )}
      {!rows ? (
        <Skeleton label="Loading routines…" lines={4} />
      ) : (
        <Panel aria-label="Routines">
          <PanelHead
            label="Routines"
            meta={
              <>
                {onOpenServices && (
                  <>
                    Processes bots run on nodes are{" "}
                    <Button variant="link" onClick={onOpenServices}>
                      Services
                    </Button>
                  </>
                )}
              </>
            }
          />
          <Table className={styles.table}>
            <thead>
              <tr>
                <Th>Routine</Th>
                <Th className={styles.optional}>Owner</Th>
                <Th className={styles.optional}>Labels</Th>
                <Th className={styles.optional}>Schedule</Th>
                <Th>Status</Th>
                <Th className={styles.optional}>Next trigger</Th>
                <Th className={styles.optional}>Latest task</Th>
              </tr>
            </thead>
            <tbody>
              {filtered?.map((r) => (
                <tr
                  key={r.id}
                  id={"routine-" + r.id}
                  data-interactive=""
                  aria-selected={String(r.id) === selected}
                  onClick={(e) => onOpen(r.id, e.detail === 0)}
                >
                  <Td data-label="Routine">
                    {/* Keyboard target; clicks bubble to the row. */}
                    <button type="button" className={styles.rowButton}>
                      {r.name}
                    </button>
                  </Td>
                  <Td data-label="Owner" className={styles.optional}>
                    <OneLine>{r.owner || "-"}</OneLine>
                  </Td>
                  <Td data-label="Labels" className={styles.optional}>
                    <LabelChips labels={labelsOf(r.labels)} />
                  </Td>
                  <Td data-label="Schedule" mono className={styles.optional}>
                    {r.cron} <span className={styles.tz}>{r.timezone}</span>
                  </Td>
                  <Td data-label="Status">
                    <StatusLabel r={r} />
                  </Td>
                  <Td data-label="Next trigger" className={styles.optional}>
                    {next(r)}
                  </Td>
                  <Td data-label="Latest task" className={styles.optional}>
                    {r.latest_task ? (
                      <Button
                        variant="link"
                        data-open-task={r.latest_task}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenTask(r.latest_task!);
                        }}
                      >
                        #{r.latest_task}
                      </Button>
                    ) : (
                      "No tasks yet"
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {!filtered?.length && (
            <ListEmpty
              total={rows.length}
              noun="routines"
              empty="No routines yet"
              onClear={onClearFilters}
            />
          )}
        </Panel>
      )}
    </div>
  );
}
// Routine side pane: configuration, template and generated-task history. A
// history row opens its task in a pane stacked on the right.
export function RoutinePane({
  base,
  id,
  state: { rows },
  selectedTask,
  onClose,
  onOpenTask,
}: {
  base: string;
  id: string;
  state: RoutinesState;
  selectedTask: string | null;
  onClose: () => void;
  onOpenTask: (id: number) => void;
}) {
  const r = rows?.find((x) => String(x.id) === id);
  const [history, setHistory] = useState<Occurrence[] | null>(null);
  const [error, setError] = useState("");
  const [before, setBefore] = useState<number | null>(null);
  useEffect(() => {
    const c = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        const rows = await get<Occurrence[]>(
          `${base}/api/routines/${id}/history${before ? `?before=${before}` : ""}`,
          c.signal,
        );
        if (!c.signal.aborted) {
          setHistory(rows);
          setError("");
        }
      } catch (e) {
        if (!c.signal.aborted) setError(String(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      c.abort();
      clearInterval(timer);
    };
  }, [base, id, before]);
  return (
    <ItemPane
      id="routine-detail"
      label="Routine detail"
      kind={`Routine #${id}`}
      badge={r && <StatusLabel r={r} />}
      title={r?.name ?? `Routine #${id}`}
      onClose={onClose}
    >
      {!rows ? (
        <Skeleton label="Loading routine…" lines={4} />
      ) : !r ? (
        <Alert>Routine not found</Alert>
      ) : (
        <>
          <Facts
            items={[
              { label: "Schedule", value: <Schedule r={r} />, mono: true },
              { label: "Timezone", value: r.timezone },
              { label: "Next trigger", value: next(r) },
              { label: "Owner", value: <Chips items={r.owner ? [r.owner] : []} /> },
              { label: "Labels", value: <Chips items={labelsOf(r.labels)} /> },
              { label: "Task title", value: r.title, wide: true },
            ]}
          />
          <PaneSection
            title="Routine history"
            note="Template snapshots are retained on generated tasks"
          >
            {error && (
              <Alert>
                Unable to load history: {error}. Retrying automatically.
              </Alert>
            )}
            {!history ? (
              <Skeleton label="Loading routine history…" />
            ) : !history.length ? (
              <EmptyState>No occurrences yet</EmptyState>
            ) : (
              <ul className={styles.history}>
                {history.map((h) => (
                  <li key={h.id}>
                    <button
                      type="button"
                      className={styles.historyRow}
                      aria-current={
                        String(h.task_id) === selectedTask ? "true" : undefined
                      }
                      data-open-task={h.task_id}
                      onClick={() => onOpenTask(h.task_id)}
                    >
                      <span className={styles.historyTitle}>
                        #{h.task_id} {h.title}
                      </span>
                      <StatusPill task={{ state: h.state as Task["state"] }} />
                      <span className={styles.historyMeta}>
                        {h.identity} · {new Date(h.created_at).toLocaleString()}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className={styles.pager}>
              {before && (
                <Button onClick={() => setBefore(null)}>Latest history</Button>
              )}
              {history?.length === 100 && (
                <Button onClick={() => setBefore(history.at(-1)!.id)}>
                  Older history
                </Button>
              )}
            </div>
          </PaneSection>
          <PaneSection title="Template">
            <Markdown body={r.detail} compact />
          </PaneSection>
        </>
      )}
    </ItemPane>
  );
}
// Task detail fact: the routine that generated this task, if any.
export function RoutineBacklink({
  base,
  task,
  onOpen,
}: {
  base: string;
  task: number;
  onOpen: (id: number) => void;
}) {
  const [link, setLink] = useState<{
    routine_id: number;
    identity: string;
  } | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    get<{ routine_id: number; identity: string } | null>(
      `${base}/api/tasks/${task}/routine`,
      c.signal,
    )
      .then((v) => {
        if (!c.signal.aborted) setLink(v);
      })
      .catch(() => {
        if (!c.signal.aborted) setError(true);
      });
    return () => c.abort();
  }, [base, task]);
  if (error)
    return (
      <div>
        <dt>Routine</dt>
        <dd>Unable to load routine link.</dd>
      </div>
    );
  return link?.routine_id ? (
    <div>
      <dt>Routine</dt>
      <dd>
        <Button variant="link" onClick={() => onOpen(link.routine_id)}>
          Routine #{link.routine_id}
        </Button>{" "}
        <Tag mono>{link.identity}</Tag>
      </dd>
    </div>
  ) : null;
}
