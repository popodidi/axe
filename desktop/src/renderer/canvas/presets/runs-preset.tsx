/**
 * Bundled `axe.runs` preset (`canvas.component.v1`, Tier 1, read-only in v1).
 *
 * Task runs (`GET /api/runs`) and bot runs (`GET /api/bot-runs`) in one feed,
 * newest start first, from the data hub's `runs.list`: running counts, a
 * filter row (all, running, failed; task or bot runs) and a dense list with
 * each run's runtime, duration and, while it runs, what it is doing. A task
 * run opens its task in a sibling `axe.task` pane on the Runs tab with that
 * run selected (reusing the pane this view opened before; ⌘-click opens a new
 * canvas tab); a bot run opens the chat with that bot. No actions and no CLI
 * hints: chat stays the mutation surface.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { Alert, Button, duration, LiveDot, relTime, Select, Skeleton, type Option } from "@axe-os/ui";
import type { RefsBatchSnapshot, RunsListItem, RunsListSnapshot } from "@axe-os/data-hub";
import { runFailed } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspace, useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./overview-preset.module.css";

export type RunsFilter = "all" | "running" | "failed";
export type RunsSource = "all" | "task" | "bot";

/** Runs fetched from each source; the footer says the list is the latest ones. */
export const RUNS_LIMIT = 100;

const FILTERS: { id: RunsFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "failed", label: "Failed" },
];

const SOURCES: Option[] = [
  { value: "all", label: "Task and bot runs" },
  { value: "task", label: "Task runs" },
  { value: "bot", label: "Bot runs" },
];

function filterOf(v: unknown): RunsFilter {
  return v === "running" || v === "failed" ? v : "all";
}

function sourceOf(v: unknown): RunsSource {
  return v === "task" || v === "bot" ? v : "all";
}

/** A run's outcome for its text tone: running, failed, interrupted (the node stopped or reconciled it) or done. */
export function runOutcome(run: RunsListItem): "running" | "failed" | "interrupted" | "done" {
  if (run.live) return "running";
  if (runFailed(run)) return "failed";
  const reason = run.source === "task" ? run.end_reason : run.stop_reason;
  if (reason && reason !== "exit") return "interrupted";
  return "done";
}

const OUTCOME_LABEL = { running: "Running", failed: "Failed", interrupted: "Interrupted", done: "Done" } as const;

/** A bot run's context in words: `background`, `axe_chat:12` -> `Chat 12`, `telegram:…` -> `Telegram`. */
export function contextLabel(context: string | undefined): string {
  if (!context) return "";
  if (context === "background") return "Background";
  if (context.startsWith("axe_chat:")) return `Chat ${context.slice("axe_chat:".length)}`;
  if (context.startsWith("telegram:")) return "Telegram";
  return context;
}

/** Counts for the summary strip, over the fetched runs. */
export function runCounts(runs: readonly RunsListItem[]) {
  const c = { running: 0, task: 0, bot: 0, failed: 0 };
  for (const r of runs) {
    if (r.live) {
      c.running++;
      if (r.source === "task") c.task++;
      else c.bot++;
    } else if (runFailed(r)) c.failed++;
  }
  return c;
}

function elapsed(run: RunsListItem, now: number): string {
  const start = Date.parse(run.started_at);
  const end = run.ended_at ? Date.parse(run.ended_at) : now;
  return Number.isFinite(start) && Number.isFinite(end) ? duration(Math.max(0, end - start)) : "";
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

type RunsUiState = { linkedPaneId?: string };

export function RunsPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const filter = filterOf(pane.config.filter);
  const source = sourceOf(pane.config.source);
  const [snap, setSnap] = useState<RunsListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "runs.list", limit: RUNS_LIMIT }, (s) => setSnap(s)), [host]);

  const all = useMemo(() => snap?.runs ?? [], [snap]);
  // Live durations tick each second; with nothing running a minute is enough for "started" times.
  const now = useNow(all.some((r) => r.live) ? 1000 : 60_000);
  const counts = useMemo(() => (snap?.status === "ready" ? runCounts(all) : null), [snap, all]);
  const rows = useMemo(
    () =>
      all.filter(
        (r) =>
          (source === "all" || r.source === source) &&
          (filter === "all" || (filter === "running" ? r.live : runFailed(r))),
      ),
    [all, source, filter],
  );

  // Task titles for the task runs shown (one batched `/api/refs` lookup).
  const taskRefs = useMemo(() => {
    const ids = new Set<number>();
    for (const r of rows) if (r.source === "task") ids.add(r.task_id);
    return [...ids].sort((a, b) => a - b).map((id) => `task:${id}`);
  }, [rows]);
  const refsKey = taskRefs.join(",");
  const [titles, setTitles] = useState<RefsBatchSnapshot | null>(null);
  useEffect(() => {
    if (!refsKey) return;
    return host.hub.subscribe({ kind: "refs.batch", refs: refsKey.split(",") }, (s) => setTitles(s));
  }, [host, refsKey]);
  const titleOf = (taskId: number): string => {
    const ref = titles?.refs[`task:${taskId}`];
    return ref && typeof ref.title === "string" ? ref.title : "";
  };

  const scopeTitle = [
    FILTERS.find((f) => f.id === filter)?.label ?? "All",
    source === "all" ? "" : (SOURCES.find((o) => o.value === source)?.label ?? ""),
  ]
    .filter(Boolean)
    .join(" · ");
  useEffect(() => {
    if (!snap || snap.status === "idle" || (snap.status === "loading" && snap.runs.length === 0)) {
      host.setReadiness("loading");
      host.setTitle(scopeTitle);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? "Failed to load runs");
      host.setTitle(scopeTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const running = counts?.running ?? 0;
      host.setTitle(scopeTitle, running > 0 ? { text: `${running} running`, tone: "info" } : undefined);
    }
  }, [host, snap, counts, scopeTitle]);

  const configure = useCallback(
    (config: Record<string, unknown>) => {
      const patch = { mode: "patch" as const, config };
      if (host.configurePane) host.configurePane(patch);
      else workspace.getState().configurePane(pane.paneId, patch);
    },
    [host, workspace, pane.paneId],
  );

  // The `axe.task` pane this view opened, while it is still in the active tab, and the run it shows.
  const linkedPaneId = useWorkspace((s) => {
    const id = (s.panes[pane.paneId]?.uiState as RunsUiState | undefined)?.linkedPaneId;
    return id && s.panes[id]?.componentId === "axe.task" ? id : null;
  });
  const shownRunId = useWorkspace((s) => {
    const linked = linkedPaneId ? s.panes[linkedPaneId] : undefined;
    if (!linked || linked.config.tab !== "runs") return null;
    const n = (linked.uiState as { selectedRunId?: unknown } | undefined)?.selectedRunId;
    return typeof n === "number" ? n : null;
  });

  const openRun = useCallback(
    (run: RunsListItem, e: MouseEvent) => {
      const newTab = e.metaKey || e.ctrlKey;
      if (run.source === "bot") {
        if (links) void links.openLink(`bot:${run.bot}`, newTab ? { newTab: true } : { originPaneId: pane.paneId });
        return;
      }
      const ws = workspace.getState();
      // The task pane shows the Runs tab with this run selected.
      const select = (paneId: string) => {
        workspace.getState().configurePane(paneId, { mode: "patch", config: { tab: "runs" } });
        workspace.getState().setPaneUiState(paneId, { selectedRunId: run.id, selectedRunTaskId: run.task_id });
      };
      if (!newTab && linkedPaneId) {
        ws.configurePane(linkedPaneId, { mode: "patch", bindings: { taskId: run.task_id } });
        select(linkedPaneId);
        return;
      }
      if (!links) return;
      void links.openLink(`task:${run.task_id}`, newTab ? { newTab: true } : { originPaneId: pane.paneId }).then((res) => {
        if (!res.ok || res.action !== "pane") return;
        select(res.paneId);
        if (!newTab) host.setState<RunsUiState>({ ...(host.getState<RunsUiState>() ?? {}), linkedPaneId: res.paneId });
      });
    },
    [workspace, links, linkedPaneId, pane.paneId, host],
  );

  const retry = () => host.hub.touch("runs", { force: true });
  const narrowed = filter !== "all" || source !== "all";
  const loading = !snap || snap.status === "idle" || (snap.status === "loading" && snap.runs.length === 0);

  return (
    <div className={styles.root} data-testid={`runs-preset-${pane.paneId}`}>
      <dl className={styles.strip} aria-label="Runs" data-testid={`runs-strip-${pane.paneId}`}>
        <Stat label="Running" value={counts?.running} tone="running" />
        <Stat label="In tasks" value={counts?.task} tone="running" />
        <Stat label="In bots" value={counts?.bot} tone="running" />
        <Stat label="Failed" value={counts?.failed} tone="failed" />
      </dl>

      <div className={styles.controls}>
        <div className={styles.pills} role="radiogroup" aria-label="Show">
          {FILTERS.map((f) => (
            <button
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
          <Select ariaLabel="Runs of" value={source} options={SOURCES} onChange={(v) => configure({ source: v })} />
        </div>
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label="Loading runs…" lines={4} />
        </div>
      ) : snap.status === "error" ? (
        <div className={styles.stateBox}>
          <Alert>Unable to load runs: {snap.error ?? "unknown error"}</Alert>
          <Button size="sm" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className={styles.empty} role="status">
          <span>{filter === "running" ? "Nothing is running." : filter === "failed" ? "No failed runs recently." : "No runs yet."}</span>
          {narrowed && (
            <Button size="sm" variant="ghost" onClick={() => configure({ filter: "all", source: "all" })}>
              Show all runs
            </Button>
          )}
        </div>
      ) : (
        <>
          <ul className={styles.list} aria-label="Runs" data-testid={`runs-list-${pane.paneId}`}>
            {rows.map((r) => {
              const outcome = runOutcome(r);
              const key = `${r.source}-${r.id}`;
              const title = r.source === "task" ? titleOf(r.task_id) : contextLabel(r.context);
              return (
                <li key={key}>
                  <button
                    type="button"
                    className={styles.row}
                    data-outcome={outcome}
                    data-selected={(r.source === "task" && shownRunId === r.id) || undefined}
                    data-testid={`runs-row-${key}`}
                    onClick={(e) => openRun(r, e)}
                    title={r.source === "task" ? `Task #${r.task_id} · run #${r.id}` : `Bot ${r.bot} · run #${r.id}`}
                  >
                    <span className={styles.lead} aria-hidden="true">
                      {outcome === "running" ? <LiveDot live /> : <span className={styles.dot} data-tone={outcome} />}
                    </span>
                    <span className={styles.main}>
                      <span className={styles.line}>
                        <span className={r.source === "task" ? styles.id : styles.who}>{r.source === "task" ? `#${r.task_id}` : r.bot}</span>
                        <span className={styles.rowTitle}>{title || (r.source === "task" ? `Run #${r.id}` : "")}</span>
                      </span>
                      {r.live && r.current_activity && <span className={styles.detail}>{r.current_activity}</span>}
                    </span>
                    <span className={styles.rowMeta}>
                      <span className={styles.status} data-tone={outcome}>
                        {OUTCOME_LABEL[outcome]}
                      </span>
                      <span className={styles.agent}>{r.agent}</span>
                      <span className={styles.num}>{elapsed(r, now)}</span>
                      <time className={styles.time} dateTime={r.started_at}>
                        {relTime(r.started_at, now)}
                      </time>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <p className={styles.more}>The latest {RUNS_LIMIT} task runs and {RUNS_LIMIT} bot runs, newest first.</p>
        </>
      )}
      <span className={styles.srOnly} aria-live="polite">
        {snap?.status === "ready" ? `${rows.length} runs` : ""}
      </span>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number | undefined; tone: "running" | "failed" }) {
  return (
    <div className={styles.stat} data-tone={tone} data-zero={value === 0 || undefined}>
      <dt className={styles.statLabel}>
        <span className={styles.dot} data-tone={tone} aria-hidden="true" />
        {label}
      </dt>
      <dd className={styles.statValue}>{value ?? "–"}</dd>
    </div>
  );
}
