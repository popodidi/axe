/**
 * Bundled `axe.task` preset (`canvas.component.v1`, Tier 1, read-only per D5).
 *
 * Reuses the control-plane `side-pane.tsx` grammar (`StateBadge`, `Facts`,
 * `Chips`, `PaneSection`) inside the seamless canvas header. Subscribes to
 * `task.detail` and `task.events` exclusively through `host.hub.subscribe`.
 * Clicking links, artifact URLs, or dependency refs routes through the central
 * app link dispatcher anchored at this pane.
 */
import { useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { TaskDetailSnapshot, TaskEventsSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./task-preset.module.css";

type TaskTab = "spec" | "events" | "artifacts" | "runs";

function stateTone(state: string): "ok" | "warn" | "bad" | "active" | "neutral" {
  switch (state) {
    case "done":
      return "ok";
    case "escalated":
      return "warn";
    case "blocked":
      return "bad";
    case "in_progress":
      return "active";
    default:
      return "neutral";
  }
}

function formatDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";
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

  useEffect(() => {
    const fallback = `Task #${taskId}`;
    if (!taskSnap || taskSnap.status === "loading" || taskSnap.status === "idle") {
      host.setReadiness("loading");
      host.setTitle(fallback);
    } else if (taskSnap.status === "error") {
      host.setReadiness("error", taskSnap.error ?? "Failed to load task");
      host.setTitle(fallback, { text: "Error", tone: "danger" });
    } else if (task) {
      host.setReadiness("ready");
      const tone = task.state === "escalated" ? "warning" : task.state === "blocked" ? "danger" : task.state === "in_progress" ? "info" : "neutral";
      host.setTitle(`#${task.id} ${task.title}`, { text: task.state, tone });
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
    return <div className={styles.stateBox}>Loading task #{taskId}…</div>;
  }
  if (taskSnap.status === "error" || !task) {
    return (
      <div className={styles.stateBox} role="alert">
        Unable to open task #{taskId}: {taskSnap.error ?? "Not found"}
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
      <div className={styles.summary}>
        <div className={styles.titleRow}>
          <h2 className={styles.title}>{task.title}</h2>
          <span className={styles.badge} data-tone={stateTone(task.state)}>
            {task.state}
          </span>
        </div>

        {task.state === "escalated" && (
          <div className={styles.callout} role="note">
            Escalated — read-only in Canvas v1. Use Side Chat or Portal to resolve or approve.
          </div>
        )}

        <dl className={styles.facts} aria-label="Task metadata">
          <div className={styles.fact}>
            <dt>Owner</dt>
            <dd>{task.owner || "—"}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Runs</dt>
            <dd>{task.runs}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Updated</dt>
            <dd>{formatDate(task.updated_at)}</dd>
          </div>
          <div className={styles.fact}>
            <dt>Labels</dt>
            <dd>
              {task.labels.length ? (
                <span className={styles.chips}>
                  {task.labels.map((l) => (
                    <span key={l} className={styles.chip}>
                      {l}
                    </span>
                  ))}
                </span>
              ) : (
                "—"
              )}
            </dd>
          </div>
        </dl>
      </div>

      <div className={styles.tabs} role="tablist" aria-label="Task sections">
        {(
          [
            ["spec", "Spec"],
            ["events", `Events (${events.length})`],
            ["artifacts", `Artifacts (${artifacts.length})`],
            ["runs", `Runs (${runs.length})`],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={styles.tab}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "spec" && (
        <section className={styles.section} aria-label="Task specification">
          {task.detail ? (
            <div className={styles.spec}>
              <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={mdComponents}>
                {task.detail}
              </ReactMarkdown>
            </div>
          ) : (
            <p className={styles.empty}>No specification body.</p>
          )}
        </section>
      )}

      {tab === "events" && (
        <section className={styles.section} aria-label="Task events">
          {events.length === 0 ? (
            <p className={styles.empty}>No events recorded yet.</p>
          ) : (
            <ol className={styles.list}>
              {events.map((ev) => (
                <li key={ev.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <span className={styles.mono}>{ev.kind}</span>
                    <span>
                      {ev.actor} · {formatDate(ev.at)}
                    </span>
                  </div>
                  {ev.body && <div className={styles.rowBody}>{ev.body}</div>}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}

      {tab === "artifacts" && (
        <section className={styles.section} aria-label="Task artifacts">
          {artifacts.length === 0 ? (
            <p className={styles.empty}>No artifacts recorded.</p>
          ) : (
            <ol className={styles.list}>
              {artifacts.map((ev) => (
                <li key={ev.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <span>{ev.actor}</span>
                    <span>{formatDate(ev.at)}</span>
                  </div>
                  <button type="button" className={styles.linkBtn} onClick={() => openHref(ev.body ?? undefined)}>
                    {ev.body}
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}

      {tab === "runs" && (
        <section className={styles.section} aria-label="Task runs">
          {runs.length === 0 ? (
            <p className={styles.empty}>No run events recorded.</p>
          ) : (
            <ol className={styles.list}>
              {runs.map((ev) => (
                <li key={ev.id} className={styles.row}>
                  <div className={styles.rowHead}>
                    <span className={styles.mono}>{ev.kind}</span>
                    <span>{formatDate(ev.at)}</span>
                  </div>
                  {ev.body && <div className={styles.rowBody}>{ev.body}</div>}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}
