/**
 * Bundled `axe.task` preset (`canvas.component.v1`, Tier 1, read-only per D5).
 *
 * Directly reuses the shared control-plane `side-pane.tsx` presentation
 * primitives from `@axe-os/ui` (`Facts`, `Chips`, `PaneSection`, `Tabs`,
 * `Alert`, `Skeleton`, `fullDate`; `StateBadge` renders once in the seamless
 * pane header). Single title/status hierarchy — never duplicates title in the
 * pane header or status badge in the body.
 */
import { useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Alert, Chips, Facts, fullDate, PaneSection, Skeleton, Tabs } from "@axe-os/ui";
import type { TaskDetailSnapshot, TaskEventsSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./task-preset.module.css";

type TaskTab = "spec" | "artifacts" | "events" | "runs";

function headerTone(state: string): "neutral" | "info" | "warning" | "danger" {
  switch (state) {
    case "escalated":
      return "danger";
    case "blocked":
      return "warning";
    case "in_progress":
      return "info";
    default:
      return "neutral";
  }
}

export function TaskPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const api = useAxe();
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const taskId = Number(pane.bindings.taskId ?? 0);
  const tab: TaskTab =
    pane.config.tab === "events" || pane.config.tab === "artifacts" || pane.config.tab === "runs"
      ? pane.config.tab
      : "spec";

  const [taskSnap, setTaskSnap] = useState<TaskDetailSnapshot | null>(null);
  const [eventsSnap, setEventsSnap] = useState<TaskEventsSnapshot | null>(null);

  useEffect(() => {
    if (!taskId || taskId <= 0) return;
    const unsubTask = host.hub.subscribe({ kind: "task.detail", taskId }, (s) => setTaskSnap(s));
    const unsubEvents = host.hub.subscribe({ kind: "task.events", taskId }, (s) => setEventsSnap(s));
    return () => {
      unsubTask();
      unsubEvents();
    };
  }, [host, taskId]);

  const task = taskSnap?.task ?? null;
  const events = eventsSnap?.events ?? [];

  // Single title/status hierarchy: header shows `#<id>` + single state badge;
  // body shows the single `<h2>` task title (no duplicate title or status badge).
  useEffect(() => {
    const idLabel = `#${taskId}`;
    if (!taskSnap || taskSnap.status === "loading" || taskSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(idLabel);
    } else if (taskSnap.status === "error") {
      host.setReadiness("error", taskSnap.error ?? "Failed to load task");
      host.setTitle(idLabel, { text: "Error", tone: "danger" });
    } else if (task) {
      host.setReadiness("ready");
      host.setTitle(`#${task.id}`, { text: task.state, tone: headerTone(task.state) });
    }
  }, [host, taskId, taskSnap, task]);

  const setTab = (next: TaskTab) => {
    workspace.getState().configurePane(pane.paneId, {
      mode: "patch",
      config: { tab: next },
    });
  };

  const openHref = (href: string | undefined) => {
    if (!href) return;
    if (links) void links.openLink(href, { originPaneId: pane.paneId });
    else void api.openExternal(href);
  };

  if (!taskSnap || taskSnap.status === "loading" || taskSnap.status === "idle") {
    return (
      <div className={styles.stateBox}>
        <Skeleton label={`Loading task #${taskId}…`} lines={3} />
      </div>
    );
  }
  if (taskSnap.status === "error" || !task) {
    return (
      <div className={styles.stateBox}>
        <Alert>
          Unable to open task #{taskId}: {taskSnap.error ?? "Not found"}
        </Alert>
      </div>
    );
  }

  const artifacts = events.filter((e) => e.kind === "artifact" && e.body);
  const runs = events.filter((e) => e.kind === "run_start" || e.kind === "run_end");

  const mdComponents: Components = {
    a: ({ href, children }) => (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          openHref(href);
        }}
      >
        {children}
      </a>
    ),
  };

  return (
    <div className={styles.root} data-testid={`task-preset-${pane.paneId}`}>
      <h2 className={styles.title}>{task.title}</h2>

      <Tabs
        aria-label="Task sections"
        tabs={[
          "Spec",
          `Artifacts (${artifacts.length})`,
          `Events (${events.length})`,
          `Runs (${runs.length})`,
        ]}
        value={
          tab === "spec"
            ? "Spec"
            : tab === "artifacts"
              ? `Artifacts (${artifacts.length})`
              : tab === "events"
                ? `Events (${events.length})`
                : `Runs (${runs.length})`
        }
        onChange={(next) => {
          if (next === "Spec") setTab("spec");
          else if (next.startsWith("Artifacts")) setTab("artifacts");
          else if (next.startsWith("Events")) setTab("events");
          else if (next.startsWith("Runs")) setTab("runs");
        }}
      />

      {task.state === "escalated" && (
        <div className={styles.callout} role="note">
          Awaiting owner gate — read-only in Canvas v1. Use Side Chat or Portal to resolve or approve.
        </div>
      )}

      {tab === "spec" && (
        <>
          <Facts
            className={styles.facts}
            items={[
              { label: "Owner", value: task.owner || "—" },
              task.repos && task.repos.length > 0 ? { label: "Repos", value: task.repos.join(", "), mono: true } : null,
              { label: "Runs", value: String(task.runs) },
              { label: "Updated", value: fullDate(task.updated_at) },
              { label: "Labels", value: <Chips items={task.labels} />, wide: true },
            ]}
          />
          <PaneSection title="Specification">
            {task.detail ? (
              <div className={styles.spec}>
                <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={mdComponents}>
                  {task.detail}
                </ReactMarkdown>
              </div>
            ) : (
              <p className={styles.empty}>No specification body.</p>
            )}
          </PaneSection>
        </>
      )}

      {tab === "artifacts" && (
        <PaneSection title={`Artifacts (${artifacts.length})`}>
          {artifacts.length === 0 ? (
            <p className={styles.empty}>No artifacts recorded.</p>
          ) : (
            <ol className={styles.list}>
              {artifacts.map((ev) => (
                <li key={ev.id} className={styles.artifactRow}>
                  <button type="button" className={styles.linkBtn} onClick={() => openHref(ev.body ?? undefined)}>
                    {ev.body}
                  </button>
                  <span className={styles.metaText}>{fullDate(ev.at)}</span>
                </li>
              ))}
            </ol>
          )}
        </PaneSection>
      )}

      {tab === "events" && (
        <PaneSection title={`Events (${events.length})`}>
          {events.length === 0 ? (
            <p className={styles.empty}>No events recorded yet.</p>
          ) : (
            <ol className={styles.list}>
              {events.map((ev) => (
                <li key={ev.id} className={styles.activityRow}>
                  <span className={styles.metaText}>{fullDate(ev.at)}</span>
                  <span className={styles.actor}>{ev.actor}</span>
                  <span className={styles.rowBody}>{ev.body || ev.kind}</span>
                </li>
              ))}
            </ol>
          )}
        </PaneSection>
      )}

      {tab === "runs" && (
        <PaneSection title={`Runs (${runs.length})`}>
          {runs.length === 0 ? (
            <p className={styles.empty}>No run events recorded.</p>
          ) : (
            <ol className={styles.list}>
              {runs.map((ev) => (
                <li key={ev.id} className={styles.activityRow}>
                  <span className={styles.metaText}>{fullDate(ev.at)}</span>
                  <span className={styles.actor}>{ev.kind}</span>
                  <span className={styles.rowBody}>{ev.body || "—"}</span>
                </li>
              ))}
            </ol>
          )}
        </PaneSection>
      )}
    </div>
  );
}
