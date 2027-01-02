/**
 * Bundled `axe.routine` preset (`canvas.widget.v1`, Tier 1, read-only):
 * schedule, last runs, the task it is about, and a link to its bot's chat.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, formatTaskStateLabel, fullDate, PaneSection, Skeleton, StatusIcon } from "@axe-os/ui";
import type { InboxListSnapshot, RoutinesListSnapshot, RoutineTasksSnapshot } from "@axe-os/data-hub";
import { type CanvasBoxHost, describeRoutineView, type PaneInstance } from "@axe-os/client-core";
import { usePageFind } from "../../find/find";
import { linkOptions } from "../../link-router";
import { useLinkDispatch } from "../link-context";
import styles from "./item-preview.module.css";

export function RoutinePreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  usePageFind();
  const links = useLinkDispatch();
  const routineId = Number(pane.bindings.routineId ?? 0);

  const [routinesSnap, setRoutinesSnap] = useState<RoutinesListSnapshot | null>(null);
  const [runsSnap, setRunsSnap] = useState<RoutineTasksSnapshot | null>(null);
  const [inboxSnap, setInboxSnap] = useState<InboxListSnapshot | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    if (!routineId || routineId <= 0) return;
    const unsubRoutines = host.hub.subscribe({ kind: "routines.list" }, (s) => setRoutinesSnap(s));
    const unsubRuns = host.hub.subscribe({ kind: "routine.tasks", routineId }, (s) => setRunsSnap(s));
    const unsubInbox = host.hub.subscribe({ kind: "inbox.list" }, (s) => setInboxSnap(s));
    return () => {
      unsubRoutines();
      unsubRuns();
      unsubInbox();
    };
  }, [host, routineId]);

  const routine = useMemo(() => {
    const list = routinesSnap?.routines ?? [];
    return list.find((r) => r.id === routineId) ?? null;
  }, [routinesSnap, routineId]);

  const inboxEvents = useMemo(() => {
    const group = inboxSnap?.groups?.find((g) => g.group === `routine:${routineId}`);
    return group?.events ?? [];
  }, [inboxSnap, routineId]);

  const model = useMemo(
    () =>
      describeRoutineView({
        routineId,
        routine,
        runs: runsSnap?.runs ?? [],
        runsError: runsSnap?.status === "error" ? (runsSnap.error ?? "Unable to load runs") : null,
        events: inboxEvents,
        nowMs,
      }),
    [routineId, routine, runsSnap, inboxEvents, nowMs],
  );

  useEffect(() => {
    const fallbackTitle = `Routine #${routineId}`;
    if (!routinesSnap || routinesSnap.status === "loading" || routinesSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(fallbackTitle);
    } else if (routinesSnap.status === "error") {
      host.setReadiness("error", routinesSnap.error ?? "Failed to load routine");
      host.setTitle(fallbackTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle(`Routine #${routineId}`, model.badge);
    }
  }, [host, routineId, routinesSnap, model.title, model.badge]);

  const openBotChat = useCallback(
    (bot: string, e: React.MouseEvent) => {
      void links?.openLink(`bot:${bot}`, linkOptions(e));
    },
    [links],
  );

  const openTask = useCallback(
    (taskId: number, e: React.MouseEvent) => {
      void links?.openLink(`task:${taskId}`, linkOptions(e));
    },
    [links],
  );

  if (!routinesSnap || routinesSnap.status === "loading" || routinesSnap.status === "idle") {
    return (
      <div className={styles.stateBox}>
        <Skeleton label={`Loading routine #${routineId}…`} lines={3} />
      </div>
    );
  }

  if (routinesSnap.status === "error") {
    return (
      <div className={styles.stateBox}>
        <Alert>
          Unable to open routine #{routineId}: {routinesSnap.error ?? "Unknown error"}
        </Alert>
      </div>
    );
  }

  const runsLoading = !runsSnap || runsSnap.status === "loading" || runsSnap.status === "idle";

  return (
    <div className={styles.root} data-testid={`routine-preset-${pane.paneId}`}>
      <div className={styles.headBlock}>
        <div className={styles.titleRow}>
          <h2 className={styles.title}>{model.title}</h2>
          {model.botName && (
            <button
              data-command="link.open"
              type="button"
              className={styles.chatAction}
              data-testid={`routine-bot-chat-${pane.paneId}`}
              data-link={`bot:${model.botName}`}
              onClick={(e) => openBotChat(model.botName!, e)}
            >
              Open {model.botName} chat
            </button>
          )}
        </div>
        {model.templateTitle && <p className={styles.subtitle}>{model.templateTitle}</p>}
      </div>

      {!model.found ? (
        <div className={styles.callout} role="note" data-tone="neutral" data-testid={`routine-missing-${pane.paneId}`}>
          <span className={styles.calloutHeading}>Routine not found</span>
          <span className={styles.calloutDetail}>This routine is no longer registered on the server.</span>
        </div>
      ) : (
        <dl className={styles.meta} aria-label="Routine metadata">
          <div className={styles.metaRow}>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Schedule</dt>
              <dd className={`${styles.metaValue} ${styles.metaMono}`}>{model.schedule || "—"}</dd>
            </div>
            {model.nextRunText && (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Next run</dt>
                <dd className={styles.metaValue}>{model.nextRunText}</dd>
              </div>
            )}
            {model.botName && (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Bot</dt>
                <dd className={styles.metaValue}>
                  <button
                    data-command="link.open"
                    type="button"
                    className={styles.botLink}
                    data-link={`bot:${model.botName}`}
                    onClick={(e) => openBotChat(model.botName!, e)}
                  >
                    {model.botName}
                  </button>
                </dd>
              </div>
            )}
            {model.repos.length > 0 && (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Repos</dt>
                <dd className={`${styles.metaValue} ${styles.metaMono}`}>{model.repos.join(", ")}</dd>
              </div>
            )}
            {model.model && (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Model</dt>
                <dd className={styles.metaValue}>{model.model}</dd>
              </div>
            )}
          </div>
          {model.labels.length > 0 && (
            <div className={styles.metaLabelsRow}>
              <dt className={styles.metaLabel}>Labels</dt>
              <dd className={styles.metaLabelsValue}>
                <span className={styles.labelChips}>
                  {model.labels.map((label) => (
                    <span key={label} className={styles.labelChip}>
                      {label}
                    </span>
                  ))}
                </span>
              </dd>
            </div>
          )}
        </dl>
      )}

      {model.aboutTaskId !== null && (
        <PaneSection title="Task">
          <button
            data-command="link.open"
            type="button"
            className={styles.runBtn}
            data-featured="true"
            data-testid={`routine-about-task-${pane.paneId}`}
            data-link={`task:${model.aboutTaskId}`}
            onClick={(e) => openTask(model.aboutTaskId!, e)}
          >
            {model.aboutTask?.state && (
              <span className={styles.runIcon} data-state={model.aboutTask.state} aria-hidden="true">
                <StatusIcon state={model.aboutTask.state} />
              </span>
            )}
            <span className={styles.runId}>#{model.aboutTaskId}</span>
            <span className={styles.runTitle}>{model.aboutTask?.title ?? model.templateTitle ?? model.title}</span>
            {model.aboutTask?.state && (
              <span className={styles.runState} data-state={model.aboutTask.state}>
                {formatTaskStateLabel(model.aboutTask.state)}
              </span>
            )}
            {model.aboutTask?.createdAt && <span className={styles.runTime}>{fullDate(model.aboutTask.createdAt)}</span>}
          </button>
        </PaneSection>
      )}

      <PaneSection title={`Last runs${model.runs.length > 0 ? ` (${model.runs.length})` : ""}`}>
        {runsLoading && model.runs.length === 0 ? (
          <Skeleton label="Loading runs…" lines={3} />
        ) : model.runsError && model.runs.length === 0 ? (
          <p className={styles.empty} role="status" data-testid={`routine-runs-error-${pane.paneId}`}>
            Last runs unavailable ({model.runsError}).
          </p>
        ) : model.runs.length === 0 ? (
          <p className={styles.empty} role="status" data-testid={`routine-runs-empty-${pane.paneId}`}>
            No runs yet.
          </p>
        ) : (
          <ol className={styles.list} data-testid={`routine-runs-${pane.paneId}`}>
            {model.runs.map((run) => (
              <li key={run.id}>
                <button
                  data-command="link.open"
                  type="button"
                  className={styles.runBtn}
                  data-link={`task:${run.taskId}`}
                  onClick={(e) => openTask(run.taskId, e)}
                >
                  {run.state && (
                    <span className={styles.runIcon} data-state={run.state} aria-hidden="true">
                      <StatusIcon state={run.state} />
                    </span>
                  )}
                  <span className={styles.runId}>#{run.taskId}</span>
                  <span className={styles.runTitle}>{run.title}</span>
                  {run.state && (
                    <span className={styles.runState} data-state={run.state}>
                      {formatTaskStateLabel(run.state)}
                    </span>
                  )}
                  {run.createdAt && <span className={styles.runTime}>{fullDate(run.createdAt)}</span>}
                </button>
              </li>
            ))}
          </ol>
        )}
      </PaneSection>
    </div>
  );
}
