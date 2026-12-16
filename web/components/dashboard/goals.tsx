"use client";
import type { ReactNode } from "react";
import { useLive } from "../../lib/live-load";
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
  Tooltip,
} from "../ui";
import { getJson } from "../../lib/store";
import { CopyMenu, itemLink } from "./copy-actions";
import {
  TRAJECTORY_LIMIT,
  attentionBreakdown,
  attentionMeter,
  costBreakdown,
  costMeter,
  deadline,
  goalLabels,
  isIdle,
  linkedTasks,
  openTasks,
  selectGoals,
  usd,
  type Goal,
  type GoalDetail,
  type GoalEvent,
} from "../../lib/goals";
import { useGoalTaskFilter, type GoalTaskFilter } from "../../lib/goal-task-filter";
import { BudgetBar } from "./budget-bar";
import { Chips, Facts, ItemPane, ListEmpty, PaneSection, StateBadge, type Tone } from "./side-pane";
import styles from "./goals.module.css";
// Goals: durable outcomes bots share (docs/design/goals.md). Read-only; the
// owner and bots change goals outside the portal.
const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "—");
// Errors carry the status and the server's message (readable via useLive).
const get = <T,>(url: string, signal: AbortSignal) => getJson<T>(url, { signal });
/**
 * A budget bar with its breakdown in a Tooltip (pointer hover; the pane's
 * facts and "Spend by source" say the same in text, so touch loses nothing).
 */
function Meter({ text, children }: { text: string; children: ReactNode }) {
  return (
    <Tooltip content={text}>
      <span className={styles.meter}>{children}</span>
    </Tooltip>
  );
}
export type GoalListData = { goals: Goal[] | null; error: string };
/** Every goal with its 7-day spend; reloads on every server change. */
export function useGoals(base: string, enabled: boolean, revision: number): GoalListData {
  const live = useLive<Goal[]>(
    (signal) => get<Goal[]>(base + "/api/goals", signal),
    base,
    revision,
    enabled,
  );
  return { goals: live.value, error: live.error };
}
const tones: Record<string, Tone> = { proposed: "pending", active: "active", paused: "warn", done: "ok" };
function State({ state }: { state: string }) {
  return <StateBadge tone={tones[state] ?? "neutral"}>{title(state)}</StateBadge>;
}
/** The goal's state, and Idle when it has had no next action for 24h. */
function GoalState({ goal }: { goal: Goal }) {
  return (
    <span className={styles.states}>
      <State state={goal.state} />
      {isIdle(goal) && (
        <Tooltip content={`No open task, goal wake or goal schedule since ${when(goal.idle_since ?? null)}`}>
          <span className={styles.idle}>
            <StateBadge tone="warn">Idle</StateBadge>
          </span>
        </Tooltip>
      )}
    </span>
  );
}
export function GoalList({
  state: { goals, error },
  params,
  onOpen,
  onClearFilters,
}: {
  state: GoalListData;
  params: URLSearchParams;
  onOpen: (name: string, keyboard: boolean) => void;
  onClearFilters?: () => void;
}) {
  const selected = params.get("goal");
  const filtered = goals && selectGoals(goals, params);
  return (
    <div className={styles.stack}>
      {error && (
        <Alert>
          Unable to load goals. {error}; {goals ? "showing the last list until" : "retrying on"} the next change.
        </Alert>
      )}
      {!goals ? (
        <Skeleton label="Loading goals…" lines={4} />
      ) : (
        <Panel aria-label="Goals">
          <PanelHead
            label="Goals"
            meta="Spend over the last 7 days"
          />
          <Table>
            <thead>
              <tr>
                <Th>Goal</Th>
                <Th className={styles.optional}>Labels</Th>
                <Th>State</Th>
                <Th className={styles.optional}>Bots</Th>
                <Th>Budget</Th>
                <Th className={styles.optional}>Attention</Th>
                <Th className={styles.optional}>Deadline</Th>
              </tr>
            </thead>
            <tbody>
              {filtered?.map((g) => (
                <tr
                  key={g.name}
                  id={"goal-" + g.name}
                  data-interactive=""
                  aria-selected={g.name === selected}
                  onClick={(e) => onOpen(g.name, e.detail === 0)}
                >
                  <Td>
                    {/* Keyboard target; clicks bubble to the row. */}
                    <button type="button" className={styles.rowButton}>
                      {g.name}
                    </button>
                  </Td>
                  <Td className={styles.optional}>
                    <LabelChips labels={goalLabels(g)} />
                  </Td>
                  <Td>
                    <GoalState goal={g} />
                  </Td>
                  <Td className={styles.optional}>
                    {g.bots.length ? g.bots.join(", ") : <span className={styles.sub}>None</span>}
                  </Td>
                  <Td>
                    <Meter text={costBreakdown(g)}>
                      <BudgetBar meter={costMeter(g)} label={`${g.name} cost this week`} />
                    </Meter>
                  </Td>
                  <Td className={styles.optional}>
                    <Meter text={attentionBreakdown(g)}>
                      <BudgetBar meter={attentionMeter(g)} label={`${g.name} attention this week`} />
                    </Meter>
                  </Td>
                  <Td mono className={styles.optional}>
                    {deadline(g.deadline)}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {!filtered?.length && (
            <ListEmpty
              total={goals.length}
              noun="goals"
              empty="No goals yet"
              onClear={onClearFilters}
            />
          )}
        </Panel>
      )}
    </div>
  );
}
type Detail = { goal: GoalDetail; trajectory: GoalEvent[] };
// One goal in the side pane; a linked task opens in a pane stacked right.
export function GoalPane({
  base,
  name,
  revision,
  selectedTask,
  onClose,
  onOpenTask,
}: {
  base: string;
  name: string;
  revision: number;
  /** The task open in the right-hand detail pane, if any. */
  selectedTask: string | null;
  onClose: () => void;
  onOpenTask: (id: number) => void;
}) {
  const live = useLive<Detail>(
    async (signal) => {
      const path = `${base}/api/goals/${encodeURIComponent(name)}`;
      const [goal, trajectory] = await Promise.all([
        get<GoalDetail>(path, signal),
        get<GoalEvent[]>(`${path}/events?trajectory=1&limit=${TRAJECTORY_LIMIT}`, signal),
      ]);
      // The route returns the latest events oldest first; show newest first.
      return { goal, trajectory: trajectory.reverse() };
    },
    `${base} ${name}`,
    revision,
  );
  const detail = live.value;
  const error = live.error;
  const d = detail?.goal.name === name ? detail : null;
  const g = d?.goal;
  const open = g ? openTasks(g.tasks) : [];
  const linked = g ? linkedTasks(g.tasks) : [];
  const [taskFilter, setTaskFilter] = useGoalTaskFilter();
  const shown = taskFilter === "all" ? linked : open;
  return (
    <ItemPane
      id="goal-detail"
      label="Goal detail"
      kind="Goal"
      badge={g && <GoalState goal={g} />}
      title={name}
      actions={
        <CopyMenu
          label="Goal actions"
          items={[
            { label: "Copy link", text: () => itemLink("goals", "goal", name) },
            { label: "Copy name", text: () => name },
          ]}
        />
      }
      onClose={onClose}
    >
      {error && (
        <Alert>
          Unable to load the goal. {error}; {d ? "showing the last details until" : "retrying on"} the next change.
        </Alert>
      )}
      {!d || !g ? (
        !error && <Skeleton label="Loading goal…" lines={8} />
      ) : (
        <>
          <Facts
            items={[
              { label: "Labels", value: <Chips items={goalLabels(g)} /> },
              { label: "Bots", value: g.bots.length ? g.bots.join(", ") : "None" },
              {
                label: `Budget (last ${g.budget?.window.days ?? 7} days)`,
                value: (
                  <Meter text={costBreakdown(g)}>
                    <BudgetBar meter={costMeter(g)} label="Cost this week" />
                  </Meter>
                ),
              },
              {
                label: "Attention",
                value: (
                  <Meter text={attentionBreakdown(g)}>
                    <BudgetBar meter={attentionMeter(g)} label="Attention this week" />
                  </Meter>
                ),
              },
              { label: "Deadline", value: deadline(g.deadline) },
              { label: "Next goal wake", value: g.next_wake ? when(g.next_wake) : "None scheduled" },
              { label: "Updated", value: when(g.updated_at) },
            ]}
          />
          {g.budget && (
            <p className={styles.note}>
              Spend by source: tasks {usd(g.budget.cost_tasks)}
              {Object.entries(g.budget.cost_bots).map(([b, c]) => ` · bot ${b} ${usd(c)}`)}
              {(g.budget.unattributed_runs > 0 || g.budget.unknown_runs > 0) &&
                ` · not counted: ${g.budget.unattributed_runs} mixed-wake bot runs, ${g.budget.unknown_runs} runs with unknown usage`}
            </p>
          )}
          <PaneSection title="Intent">
            {g.intent.trim() ? (
              <Markdown compact body={g.intent} />
            ) : (
              <p className={styles.note}>None</p>
            )}
          </PaneSection>
          <Panel aria-label="Linked tasks">
            <PanelHead
              label="Linked tasks"
              meta={
                <span className={styles.taskMeta}>
                  {`${open.length} open · ${g.tasks.length} linked`}
                  <span role="group" aria-label="Show tasks" className={styles.taskFilter}>
                    {(["open", "all"] as GoalTaskFilter[]).map((f) => (
                      <button
                        key={f}
                        type="button"
                        aria-pressed={taskFilter === f}
                        onClick={() => setTaskFilter(f)}
                      >
                        {title(f)}
                      </button>
                    ))}
                  </span>
                </span>
              }
            />
            {shown.length ? (
              <Table>
                <tbody>
                  {shown.map((t) => (
                    <tr
                      key={t.id}
                      id={"goal-task-" + t.id}
                      data-interactive=""
                      aria-selected={selectedTask === String(t.id)}
                      onClick={() => onOpenTask(t.id)}
                    >
                      <Td mono>
                        {/* Keyboard target; clicks bubble to the row. Closing the
                            task pane returns focus here. */}
                        <button
                          type="button"
                          className={styles.rowButton}
                          data-open-task={t.id}
                        >
                          #{t.id}
                        </button>
                      </Td>
                      <Td>
                        <StatusPill
                          task={{ state: t.state, status: t.state, waiting_on: [], not_before: null }}
                        />
                      </Td>
                      <Td>{t.title}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            ) : (
              <EmptyState>
                {taskFilter === "all" || !g.tasks.length
                  ? "No linked tasks"
                  : "No open linked tasks"}
              </EmptyState>
            )}
          </Panel>
          <PaneSection title="Trajectory">
            {d.trajectory.length ? (
              <ol className={styles.trajectory}>
                {d.trajectory.map((e) => (
                  <li key={e.id} id={"goal-event-" + e.id} className={styles.event} data-kind={e.kind}>
                    <div className={styles.eventHead}>
                      <span className={styles.kind} data-kind={e.kind}>
                        {title(e.kind)}
                      </span>
                      <time className={styles.mono} dateTime={e.at}>
                        {when(e.at)}
                      </time>
                      <Tag>{e.actor}</Tag>
                      {e.task_id !== null && (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`Open task #${e.task_id}`}
                          data-open-task={e.task_id}
                          onClick={() => onOpenTask(e.task_id!)}
                        >
                          #{e.task_id}
                        </Button>
                      )}
                    </div>
                    <Markdown compact body={e.body} />
                  </li>
                ))}
              </ol>
            ) : (
              <EmptyState>No trajectory yet</EmptyState>
            )}
          </PaneSection>
        </>
      )}
    </ItemPane>
  );
}
