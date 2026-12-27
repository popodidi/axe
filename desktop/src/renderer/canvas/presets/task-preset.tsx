/**
 * Bundled `axe.task` preset (`canvas.widget.v1`, Tier 1, read-only per D5).
 *
 * Directly reuses the shared control-plane presentation primitives from
 * `@axe-os/ui` (`PaneSection`, `Tabs`, `Alert`, `Skeleton`, `StatusIcon`,
 * `fullDate`, `formatTaskStateLabel`; `StateBadge` renders once in the seamless
 * pane header). Single title/status hierarchy — never duplicates title in the
 * pane header or status badge in the body.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Components } from "react-markdown";
import { Alert, formatTaskStateLabel, fullDate, Markdown, PaneSection, Skeleton, StatusIcon, Tabs, taskNodeOf } from "@axe-os/ui";
import type { NodesListSnapshot, TaskDetailSnapshot, TaskEventsSnapshot, TaskRunsSnapshot } from "@axe-os/data-hub";
import { nodeTitleOf } from "../../node-title";
import type { CanvasBoxHost, LinkModifiers, PaneInstance } from "../../../shared/canvas/contract";
import { useAxe } from "../../api";
import { useWorkspaceStore } from "../../workspace-store";
import { linkOptions } from "../../link-router";
import { useLinkDispatch } from "../link-context";
import { CANVAS_MARKDOWN_ALLOW, CanvasMarkdownImage, canvasMarkdownUrlTransform } from "../markdown-media";
import { TaskRunsSection } from "./task-run-trace";
import styles from "./task-preset.module.css";

type TaskTab = "spec" | "artifacts" | "events" | "runs";

function headerTone(state: string): "neutral" | "info" | "warning" | "danger" {
  switch (state) {
    case "escalated":
      return "danger";
    case "blocked":
    case "waiting":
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
  const [runsSnap, setRunsSnap] = useState<TaskRunsSnapshot | null>(null);
  const [nodesSnap, setNodesSnap] = useState<NodesListSnapshot | null>(null);

  const [selectedRunId, setSelectedRunIdState] = useState<number | null>(() => {
    const saved = host.getState<{ selectedRunId?: unknown; selectedRunTaskId?: unknown }>();
    if (
      saved &&
      saved.selectedRunTaskId === taskId &&
      typeof saved.selectedRunId === "number" &&
      Number.isSafeInteger(saved.selectedRunId) &&
      saved.selectedRunId > 0
    ) {
      return saved.selectedRunId;
    }
    return null;
  });

  const setSelectedRunId = useCallback(
    (next: number | null) => {
      setSelectedRunIdState(next);
      host.setState({ selectedRunId: next, selectedRunTaskId: taskId });
    },
    [host, taskId],
  );

  // Reset selected run only if this pane is rebound to a different taskId.
  const [prevTaskId, setPrevTaskId] = useState(taskId);
  if (prevTaskId !== taskId) {
    setPrevTaskId(taskId);
    setSelectedRunIdState(null);
  }

  // Another view (`axe.runs`) can pick the run to show by writing this pane's
  // UI state; follow it when it names this task.
  const requested = pane.uiState as { selectedRunId?: unknown; selectedRunTaskId?: unknown } | undefined;
  const requestedRunId =
    requested?.selectedRunTaskId === taskId &&
    typeof requested.selectedRunId === "number" &&
    Number.isSafeInteger(requested.selectedRunId) &&
    requested.selectedRunId > 0
      ? requested.selectedRunId
      : null;
  const [prevRequested, setPrevRequested] = useState<number | null>(null);
  if (prevRequested !== requestedRunId) {
    setPrevRequested(requestedRunId);
    if (requestedRunId !== null) setSelectedRunIdState(requestedRunId);
  }

  useEffect(() => {
    if (!taskId || taskId <= 0) return;
    const unsubTask = host.hub.subscribe({ kind: "task.detail", taskId }, (s) => setTaskSnap(s));
    const unsubEvents = host.hub.subscribe({ kind: "task.events", taskId }, (s) => setEventsSnap(s));
    const unsubRuns = host.hub.subscribe({ kind: "task.runs", taskId }, (s) => setRunsSnap(s));
    const unsubNodes = host.hub.subscribe({ kind: "nodes.list" }, (s) => setNodesSnap(s));
    return () => {
      unsubNodes();
      unsubTask();
      unsubEvents();
      unsubRuns();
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
      host.setTitle(`#${task.id}`, { text: formatTaskStateLabel(task.state), tone: headerTone(task.state) });
    }
  }, [host, taskId, taskSnap, task]);

  const setTab = (next: TaskTab) => {
    const patch = { mode: "patch" as const, config: { tab: next } };
    if (host.configurePane) host.configurePane(patch);
    else workspace.getState().configurePane(pane.paneId, patch);
  };

  const openHref = useCallback(
    (href: string | undefined, e: LinkModifiers) => {
      if (!href) return;
      if (links) void links.openLink(href, linkOptions(e));
      else void api.openExternal(href);
    },
    [api, links],
  );

  const mdComponents = useMemo<Components>(
    () => ({
      a: ({ href, children }) => (
        <a data-command="link.open"
          data-control="link"
          href={href}
          onClick={(e) => {
            e.preventDefault();
            openHref(href, e);
          }}
        >
          {children}
        </a>
      ),
      img: ({ src, alt }) => (
        <CanvasMarkdownImage
          src={typeof src === "string" ? src : undefined}
          alt={alt}
        />
      ),
    }),
    [openHref],
  );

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
  const runsCount = runsSnap && runsSnap.status === "ready" ? runsSnap.runs.length : task.runs;
  const statusLabel = formatTaskStateLabel(task.state);
  // Its node (task 4143, read-only): pinned, else requested, else auto; shown
  // once the server has more than one node. A pending task on a node that is
  // not connected waits for it.
  const nodes = nodesSnap?.nodes;
  const own = taskNodeOf(task);
  const ownNode = own.node ? nodes?.find((n) => n.name === own.node) : undefined;
  const waiting = task.state === "pending" && !!own.node && !!nodes && (!ownNode || !ownNode.connected || ownNode.state !== "active");

  return (
    <div className={styles.root} data-testid={`task-preset-${pane.paneId}`}>
      <h2 className={styles.title}>{task.title}</h2>

      <div className={styles.summary} data-testid={`task-summary-${pane.paneId}`}>
        {task.state === "escalated" && (
          <div
            className={styles.callout}
            role="note"
            aria-label={`Status: ${statusLabel}. Awaiting owner action`}
          >
            <span className={styles.calloutIcon} aria-hidden="true">
              <StatusIcon state="escalated" />
            </span>
            <span className={styles.calloutText}>
              Awaiting owner action. Resolve it in chat.
            </span>
          </div>
        )}

        <dl className={styles.meta} aria-label="Task metadata">
          <div className={styles.metaRow}>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Owner</dt>
              <dd className={styles.metaValue}>{task.owner || "—"}</dd>
            </div>
            {task.repos && task.repos.length > 0 && (
              <div className={styles.metaItem}>
                <dt className={styles.metaLabel}>Repos</dt>
                <dd className={`${styles.metaValue} ${styles.metaMono}`}>{task.repos.join(", ")}</dd>
              </div>
            )}
            {(nodes?.length ?? 0) > 1 && (
              <div className={styles.metaItem} data-testid={`task-node-${pane.paneId}`} data-placement={own.how}>
                <dt className={styles.metaLabel}>Node</dt>
                <dd className={styles.metaValue}>
                  {own.node ? nodeTitleOf(own.node, nodes) : "auto"}
                  <span className={styles.metaHow}> {own.how === "auto" ? "picked at dispatch" : own.how}</span>
                  {waiting && <span className={styles.metaWait}>waiting for {nodeTitleOf(own.node!, nodes)}</span>}
                </dd>
              </div>
            )}
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Runs</dt>
              <dd className={styles.metaValue}>{String(task.runs)}</dd>
            </div>
            <div className={styles.metaItem}>
              <dt className={styles.metaLabel}>Updated</dt>
              <dd className={styles.metaValue}>{fullDate(task.updated_at)}</dd>
            </div>
          </div>
          <div className={styles.metaLabelsRow}>
            <dt className={styles.metaLabel}>Labels</dt>
            <dd className={styles.metaLabelsValue}>
              {task.labels.length > 0 ? (
                <span className={styles.labelChips}>
                  {task.labels.map((label) => (
                    <span key={label} className={styles.labelChip}>
                      {label}
                    </span>
                  ))}
                </span>
              ) : (
                <span className={styles.metaEmpty}>—</span>
              )}
            </dd>
          </div>
        </dl>
      </div>

      <Tabs data-command="pane.press"
        aria-label="Task sections"
        tabs={[
          "Spec",
          `Artifacts (${artifacts.length})`,
          `Events (${events.length})`,
          `Runs (${runsCount})`,
        ]}
        value={
          tab === "spec"
            ? "Spec"
            : tab === "artifacts"
              ? `Artifacts (${artifacts.length})`
              : tab === "events"
                ? `Events (${events.length})`
                : `Runs (${runsCount})`
        }
        onChange={(next) => {
          if (next === "Spec") setTab("spec");
          else if (next.startsWith("Artifacts")) setTab("artifacts");
          else if (next.startsWith("Events")) setTab("events");
          else if (next.startsWith("Runs")) setTab("runs");
        }}
      />

      {tab === "spec" && (
        <PaneSection title="Specification">
          {task.detail ? (
            <Markdown
                  body={task.detail}
                  compact
                  className={styles.spec}
                  skipHtml
                  urlTransform={canvasMarkdownUrlTransform}
                  allow={CANVAS_MARKDOWN_ALLOW}
                  components={mdComponents}
                />
          ) : (
            <p className={styles.empty}>No specification body.</p>
          )}
        </PaneSection>
      )}

      {tab === "artifacts" && (
        <PaneSection title={`Artifacts (${artifacts.length})`}>
          {artifacts.length === 0 ? (
            <p className={styles.empty}>No artifacts recorded.</p>
          ) : (
            <ol className={styles.list}>
              {artifacts.map((ev) => (
                <li key={ev.id} className={styles.artifactRow}>
                  <button data-command="link.open" type="button" className={styles.linkBtn} onClick={(e) => openHref(ev.body ?? undefined, e)}>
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
        <TaskRunsSection
          runsSnap={runsSnap}
          events={events}
          selectedRunId={selectedRunId}
          onSelectRun={setSelectedRunId}
          host={host}
          mdComponents={mdComponents}
        />
      )}
    </div>
  );
}
