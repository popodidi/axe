/**
 * The task widget's Runs tab: the task's runs, and one of them in the shared
 * run view (`run-view.tsx`). Data comes from the data hub's `task.runs`.
 */
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, duration, epochMs, fullDate, LiveDot, PaneSection, Skeleton, Tag } from "@axe-os/ui";
import { classifyRunState, runHintsFromEvents } from "@axe-os/client-core";
import type { TaskEvent, TaskRun as TaskRunRow } from "@axe-os/api-types";
import type { TaskRunsSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost } from "../../../shared/canvas/contract";
import { linkOptions } from "../../link-router";
import { useLinkDispatch } from "../link-context";
import { RunStatus, RunView, useRun } from "./run-view";
import styles from "./task-runs.module.css";

/** One of the task's runs, in place of the list. */
function TaskRun({ runId, known, host, onBack }: { runId: number; known: TaskRunRow | null; host: CanvasBoxHost; onBack: () => void }) {
  const data = useRun(host, { source: "task", runId }, known);
  return (
    <RunView
      data={data}
      host={host}
      lead={
        <>
          <Button data-command="pane.press" data-control="run-trace-back" size="sm" variant="ghost" onClick={onBack} aria-label="Back to runs">
            ← Runs
          </Button>
          <RunStatus data={data} />
        </>
      }
    />
  );
}

export function TaskRunsSection({
  runsSnap,
  events,
  selectedRunId,
  onSelectRun,
  host,
}: {
  runsSnap: TaskRunsSnapshot | null;
  events: TaskEvent[];
  selectedRunId: number | null;
  onSelectRun: (runId: number | null) => void;
  host: CanvasBoxHost;
}) {
  const runs = useMemo(() => runsSnap?.runs ?? [], [runsSnap?.runs]);
  const hasLiveRun = useMemo(() => runs.some((r) => !r.ended_at), [runs]);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!hasLiveRun || selectedRunId !== null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLiveRun, selectedRunId]);

  const links = useLinkDispatch();
  const hints = useMemo(() => runHintsFromEvents(events), [events]);

  if (selectedRunId !== null) {
    return (
      <TaskRun
        key={selectedRunId}
        runId={selectedRunId}
        known={runs.find((r) => r.id === selectedRunId) ?? null}
        host={host}
        onBack={() => onSelectRun(null)}
      />
    );
  }

  return (
    <div className={styles.runsWrap} data-testid="task-runs-list">
      <PaneSection title={`Runs (${runs.length})`}>
        {!runsSnap || runsSnap.status === "idle" || (runsSnap.status === "loading" && runs.length === 0) ? (
          <Skeleton label="Loading runs…" lines={3} />
        ) : runsSnap.status === "error" ? (
          <Alert>Unable to load runs: {runsSnap.error ?? "Request failed"}</Alert>
        ) : runs.length === 0 ? (
          <p className={styles.empty}>No runs recorded yet.</p>
        ) : (
          <ol className={styles.runList}>
            {runs.map((r) => {
              const info = classifyRunState(r);
              const startMs = epochMs(r.started_at);
              const endMs = epochMs(r.ended_at);
              const elapsed =
                startMs !== undefined ? duration((endMs ?? now) - startMs) : "";
              const hint = r.log_path ? hints.get(r.log_path) : undefined;
              return (
                <li key={r.id}>
                  <button data-command="pane.press"
                    type="button"
                    className={styles.runRow}
                    data-testid={`task-run-row-${r.id}`}
                    data-link={`run:task/${r.id}`}
                    onClick={(e) => {
                      // A click opens it here; ⌘-click a pane and ⌘⇧-click a tab, as everywhere.
                      const place = linkOptions(e);
                      if (links && (place.pane || place.newTab)) void links.openLink(`run:task/${r.id}`, place);
                      else onSelectRun(r.id);
                    }}
                  >
                    <div className={styles.runTop}>
                      <span className={styles.runId}>Run #{r.id}</span>
                      <span className={styles.runState} data-run-state={info.tone}>
                        {info.tone === "running" && <LiveDot live />}
                        {info.label}
                      </span>
                      {r.mode && <Tag>{r.mode}</Tag>}
                      {elapsed && (
                        <span className={styles.runElapsed} title={`Started ${r.started_at}`}>
                          {elapsed}
                        </span>
                      )}
                    </div>
                    <div className={styles.runMeta}>
                      <span className={styles.runMetaItem}>
                        {r.agent || "Unknown runtime"}
                        {hint?.model ? ` · ${hint.model}` : ""}
                      </span>
                      <span className={`${styles.runMetaItem} ${styles.runMetaMuted}`}>
                        {fullDate(r.started_at)}
                      </span>
                      <span className={styles.openHint}>
                        {r.ended_at ? "Open →" : "Watch live →"}
                      </span>
                    </div>
                    {r.current_activity && (
                      <p className={styles.runActivity}>{r.current_activity}</p>
                    )}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </PaneSection>
    </div>
  );
}
