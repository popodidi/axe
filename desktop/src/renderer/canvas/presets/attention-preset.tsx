/**
 * Bundled `axe.attention` preset (`canvas.component.v1`, Tier 1, read-only in v1).
 *
 * What waits on the owner, in one calm queue: every escalated task
 * (`tasks.list`, state `escalated`) with what it asked and its category from
 * its latest escalation ask, decisions and approvals first, then the longest
 * waiting; and the cards bots sent in the window that are not rated yet
 * (`asks.list`, `GET /api/asks`). A task row opens the task in a sibling
 * `axe.task` pane (reusing the one this view opened; ⌘-click opens a new
 * canvas tab); a card with no task opens the chat with its bot. No actions
 * and no CLI hints: chat stays the mutation surface.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import { Alert, Button, relTime, Skeleton, StatusIcon } from "@axe-os/ui";
import type { Ask, TaskSummary } from "@axe-os/api-types";
import type { AsksListSnapshot, TasksListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspace, useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import styles from "./overview-preset.module.css";

export type AttentionRange = "24h" | "7d" | "30d";

const RANGES: { id: AttentionRange; label: string }[] = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
];

function rangeOf(v: unknown): AttentionRange {
  return v === "24h" || v === "30d" ? v : "7d";
}

/** Categories that need the owner's call, shown first and in the escalated tone. */
const URGENT = new Set(["decision", "approval"]);

const CATEGORY_LABEL: Record<string, string> = {
  approval: "Approval",
  decision: "Decision",
  choice: "Choice",
  confirm: "Confirm",
  digest: "Digest",
  access: "Access",
  stuck: "Stuck",
  other: "Other",
};

function categoryLabel(c: string | undefined): string {
  return c ? (CATEGORY_LABEL[c] ?? c) : "";
}

/** `bot:cos` reads as `cos`; any other owner as written. */
function ownerName(owner: string | null | undefined): string {
  if (!owner) return "";
  return owner.startsWith("bot:") ? owner.slice(4) : owner;
}

const at = (s: string | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : 0;
};

export type EscalatedItem = { task: TaskSummary; ask: Ask | null; since: string };

/**
 * Escalated tasks with their latest escalation ask, urgent categories
 * (decision, approval) first, then the longest waiting; and the unrated cards
 * that are not about one of those tasks, newest first.
 */
export function attentionQueue(tasks: readonly TaskSummary[], asks: readonly Ask[]) {
  const latest = new Map<number, Ask>();
  for (const a of asks) {
    if (a.kind !== "escalation" || a.task === null) continue;
    const prev = latest.get(a.task);
    if (!prev || at(a.at) > at(prev.at)) latest.set(a.task, a);
  }
  const escalated: EscalatedItem[] = tasks
    .filter((t) => t.state === "escalated")
    .map((task) => {
      const ask = latest.get(task.id) ?? null;
      return { task, ask, since: ask?.at ?? task.updated_at };
    })
    .sort(
      (a, b) =>
        Number(URGENT.has(b.ask?.category ?? "")) - Number(URGENT.has(a.ask?.category ?? "")) ||
        at(a.since) - at(b.since) ||
        a.task.id - b.task.id,
    );
  const shown = new Set(escalated.map((e) => e.task.id));
  const cards = asks
    .filter((a) => a.kind === "card" && !a.rating && (a.task === null || !shown.has(a.task)))
    .sort((a, b) => at(b.at) - at(a.at) || b.id.localeCompare(a.id));
  return { escalated, cards };
}

function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

type AttentionUiState = { linkedPaneId?: string };

export function AttentionPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const range = rangeOf(pane.config.since);
  const now = useNow();

  const [tasksSnap, setTasksSnap] = useState<TasksListSnapshot | null>(null);
  const [asksSnap, setAsksSnap] = useState<AsksListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "tasks.list", state: "escalated" }, (s) => setTasksSnap(s)), [host]);
  useEffect(() => host.hub.subscribe({ kind: "asks.list", since: range }, (s) => setAsksSnap(s)), [host, range]);

  const { escalated, cards } = useMemo(
    () => attentionQueue(tasksSnap?.tasks ?? [], asksSnap?.status === "ready" ? asksSnap.asks : []),
    [tasksSnap, asksSnap],
  );
  const ready = tasksSnap?.status === "ready";
  const urgent = escalated.filter((e) => URGENT.has(e.ask?.category ?? "")).length;
  const oldest = escalated.reduce<string | null>((o, e) => (o === null || at(e.since) < at(o) ? e.since : o), null);

  useEffect(() => {
    const title = `Asks · ${range}`;
    if (!tasksSnap || tasksSnap.status === "idle" || (tasksSnap.status === "loading" && tasksSnap.tasks.length === 0)) {
      host.setReadiness("loading");
      host.setTitle(title);
    } else if (tasksSnap.status === "error") {
      host.setReadiness("error", tasksSnap.error ?? "Failed to load escalated tasks");
      host.setTitle(title, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      host.setTitle(title, escalated.length > 0 ? { text: `${escalated.length} escalated`, tone: "danger" } : undefined);
    }
  }, [host, tasksSnap, escalated.length, range]);

  const configure = useCallback(
    (config: Record<string, unknown>) => {
      const patch = { mode: "patch" as const, config };
      if (host.configurePane) host.configurePane(patch);
      else workspace.getState().configurePane(pane.paneId, patch);
    },
    [host, workspace, pane.paneId],
  );

  const linkedPaneId = useWorkspace((s) => {
    const id = (s.panes[pane.paneId]?.uiState as AttentionUiState | undefined)?.linkedPaneId;
    return id && s.panes[id]?.componentId === "axe.task" ? id : null;
  });
  const shownTaskId = useWorkspace((s) => {
    const n = linkedPaneId ? Number(s.panes[linkedPaneId]?.bindings.taskId) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  });

  const openTask = useCallback(
    (taskId: number, e: MouseEvent) => {
      const newTab = e.metaKey || e.ctrlKey;
      if (!newTab && linkedPaneId) {
        workspace.getState().configurePane(linkedPaneId, { mode: "patch", bindings: { taskId } });
        return;
      }
      if (!links) return;
      void links.openLink(`task:${taskId}`, newTab ? { newTab: true } : { originPaneId: pane.paneId }).then((res) => {
        if (!newTab && res.ok && res.action === "pane") {
          host.setState<AttentionUiState>({ ...(host.getState<AttentionUiState>() ?? {}), linkedPaneId: res.paneId });
        }
      });
    },
    [workspace, links, linkedPaneId, pane.paneId, host],
  );

  const openCard = (card: Ask, e: MouseEvent) => {
    if (card.task !== null) return openTask(card.task, e);
    if (card.bot && links) {
      void links.openLink(`bot:${card.bot}`, e.metaKey || e.ctrlKey ? { newTab: true } : { originPaneId: pane.paneId });
    }
  };

  const retry = () => {
    host.hub.touch("tasks", { force: true });
    host.hub.touch("asks", { force: true });
  };
  const loading = !tasksSnap || tasksSnap.status === "idle" || (tasksSnap.status === "loading" && tasksSnap.tasks.length === 0);
  const asksLoading = !asksSnap || asksSnap.status === "idle" || (asksSnap.status === "loading" && asksSnap.asks.length === 0);

  return (
    <div className={styles.root} data-testid={`attention-preset-${pane.paneId}`}>
      <dl className={styles.strip} aria-label="Waiting on you" data-testid={`attention-strip-${pane.paneId}`}>
        <Stat label="Escalated" value={ready ? escalated.length : undefined} tone="escalated" />
        <Stat label="Decisions" value={ready && asksSnap?.status === "ready" ? urgent : undefined} tone="escalated" />
        <Stat label="Cards" value={asksSnap?.status === "ready" ? cards.length : undefined} />
        <Stat label="Oldest" value={ready ? (oldest ? relTime(oldest, now) : "–") : undefined} />
      </dl>

      <div className={styles.controls}>
        <div className={styles.pills} role="radiogroup" aria-label="Asks from the last">
          {RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              role="radio"
              aria-checked={range === r.id}
              className={styles.pill}
              data-active={range === r.id || undefined}
              onClick={() => configure({ since: r.id })}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label="Loading…" lines={4} />
        </div>
      ) : tasksSnap.status === "error" ? (
        <div className={styles.stateBox}>
          <Alert>Unable to load escalated tasks: {tasksSnap.error ?? "unknown error"}</Alert>
          <Button size="sm" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : (
        <>
          <section className={styles.section} aria-label="Escalated tasks">
            <h3 className={styles.sectionHead}>
              <span>Escalated tasks</span>
              <span className={styles.sectionCount}>{escalated.length}</span>
            </h3>
            {escalated.length === 0 ? (
              <div className={styles.empty} role="status">
                <span>Nothing is escalated.</span>
              </div>
            ) : (
              <ul className={styles.list} data-testid={`attention-escalated-${pane.paneId}`}>
                {escalated.map(({ task, ask, since }) => (
                  <li key={task.id}>
                    <button
                      type="button"
                      className={styles.row}
                      data-selected={shownTaskId === task.id || undefined}
                      aria-current={shownTaskId === task.id ? "true" : undefined}
                      data-testid={`attention-task-${task.id}`}
                      onClick={(e) => openTask(task.id, e)}
                      title={`#${task.id} · escalated`}
                    >
                      <span className={styles.lead} data-tone="escalated" aria-hidden="true">
                        <StatusIcon state="escalated" />
                      </span>
                      <span className={styles.main}>
                        <span className={styles.line}>
                          <span className={styles.id}>#{task.id}</span>
                          <span className={styles.rowTitle}>{task.title}</span>
                        </span>
                        {ask?.question && <span className={styles.detail}>{ask.question}</span>}
                      </span>
                      <span className={styles.rowMeta}>
                        {ask?.category && (
                          <span className={styles.tag} data-category={ask.category}>
                            {categoryLabel(ask.category)}
                          </span>
                        )}
                        {task.owner && <span className={styles.owner}>{ownerName(task.owner)}</span>}
                        <time className={styles.time} dateTime={since}>
                          {relTime(since, now)}
                        </time>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className={styles.section} aria-label="Unrated cards">
            <h3 className={styles.sectionHead}>
              <span>Cards not rated yet · last {range}</span>
              <span className={styles.sectionCount}>{asksSnap?.status === "ready" ? cards.length : ""}</span>
            </h3>
            {asksLoading ? (
              <Skeleton label="Loading asks…" lines={2} />
            ) : asksSnap.status === "error" ? (
              <div className={styles.stateBox}>
                <Alert>Unable to load asks: {asksSnap.error ?? "unknown error"}</Alert>
                <Button size="sm" onClick={retry}>
                  Retry
                </Button>
              </div>
            ) : cards.length === 0 ? (
              <div className={styles.empty} role="status">
                <span>No unrated cards in the last {range}.</span>
              </div>
            ) : (
              <ul className={styles.list} data-testid={`attention-cards-${pane.paneId}`}>
                {cards.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={styles.row}
                      data-testid={`attention-card-${c.id}`}
                      onClick={(e) => openCard(c, e)}
                      title={c.task !== null ? `Task #${c.task}` : c.bot ? `Chat with ${c.bot}` : c.id}
                    >
                      <span className={styles.lead} aria-hidden="true">
                        <span className={styles.dot} />
                      </span>
                      <span className={styles.main}>
                        <span className={styles.line}>
                          <span className={c.task !== null ? styles.id : styles.who}>{c.task !== null ? `#${c.task}` : (c.bot ?? "")}</span>
                          <span className={styles.rowTitle}>{c.question || c.summary}</span>
                        </span>
                      </span>
                      <span className={styles.rowMeta}>
                        {c.category && (
                          <span className={styles.tag} data-category={c.category}>
                            {categoryLabel(c.category)}
                          </span>
                        )}
                        <time className={styles.time} dateTime={c.at}>
                          {relTime(c.at, now)}
                        </time>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <span className={styles.srOnly} aria-live="polite">
        {ready ? `${escalated.length} escalated tasks` : ""}
      </span>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number | string | undefined; tone?: "escalated" }) {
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
