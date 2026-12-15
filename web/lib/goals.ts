// Read shapes of the axe goals API (crates/axe-core/src/goal.rs, `goal_route` in crates/axe-server/src/server.rs).
import { labelsOf, matchesScope, type Scope } from "./scope";
export type BudgetWindow = { since: string; until: string; days: number };
export type Budget = {
  cost_week: number | null;
  cost_spent: number;
  attention_week: number | null;
  attention_spent: number;
  unattributed_runs: number;
  unknown_runs: number;
  cost_tasks: number;
  cost_bots: Record<string, number>;
  window: BudgetWindow;
};
export type Goal = {
  id: number;
  name: string;
  /** What the goal is about (`goals.labels`); absent from older servers. */
  labels?: string[];
  state: string;
  intent: string;
  deadline: string | null;
  budget_cost_week: number | null;
  budget_attention_week: number | null;
  created_at: string;
  updated_at: string;
  bots: string[];
  budget?: Budget;
  /** Set when the goal is idle: active with no next action for 24h (crates/axe-core/src/goal.rs `idle_since`). */
  idle_since?: string;
};
export type GoalEvent = {
  id: number;
  at: string;
  actor: string;
  session: string | null;
  kind: string;
  task_id: number | null;
  owner_ref: string | null;
  body: string;
};
export type GoalTask = { id: number; state: string; title: string };
export type GoalDetail = Goal & {
  tasks: GoalTask[];
  trajectory: GoalEvent[];
  next_wake: string | null;
};
export const goalStates = ["proposed", "active", "paused", "done", "dropped"];
/** States the Goals list shows by default (no `goalstate` in the URL). */
export const openGoalStates = ["proposed", "active"];
/** Goal state filter choices, kept in the URL as `goalstate`; "" is Open. */
export const goalStateFilters = [
  { value: "", label: "Open" },
  ...goalStates.map((value) => ({ value, label: value })),
  { value: "all", label: "All" },
];
/** Trajectory events the detail page reads (the server maximum). */
export const TRAJECTORY_LIMIT = 1000;
/** Task states that close a linked task (as the goal board counts them). */
const closedTaskStates = ["done"];
export const usd = (n: number) => `$${n.toFixed(2)}`;
/** Spent against a weekly limit; `null` limit is unlimited. */
export type Meter = {
  /** `$1.20/$5.00`, `3/4`, or the spend alone with no limit. */
  text: string;
  /** Filled share of the limit, 0..1; null without a limit. */
  share: number | null;
  over: boolean;
};
export function budgetMeter(spent: number, limit: number | null, fmt: (n: number) => string): Meter {
  if (limit === null)
    return { text: `${fmt(spent)} · no limit`, share: null, over: false };
  return {
    text: `${fmt(spent)}/${fmt(limit)}`,
    share: limit > 0 ? Math.min(1, spent / limit) : 1,
    over: spent >= limit,
  };
}
export function costMeter(g: Goal): Meter {
  return budgetMeter(g.budget?.cost_spent ?? 0, g.budget_cost_week, usd);
}
export function attentionMeter(g: Goal): Meter {
  return budgetMeter(g.budget?.attention_spent ?? 0, g.budget_attention_week, String);
}
const pct = (spent: number, limit: number) => (limit > 0 ? `${Math.round((spent / limit) * 100)}%` : "all");
const over = (spent: number, limit: number) => (spent >= limit ? "; linking more tasks waits until the owner raises it" : "");
/**
 * The cost bar spelled out (its Tooltip): spend against the weekly limit,
 * then where it came from, as the pane's "Spend by source" counts it.
 */
export function costBreakdown(g: Goal): string {
  const b = g.budget;
  const days = b?.window.days ?? 7;
  const spent = b?.cost_spent ?? 0;
  const limit = g.budget_cost_week;
  const head =
    limit === null
      ? `${usd(spent)} over the last ${days} days, no limit`
      : `${usd(spent)} of ${usd(limit)} over the last ${days} days (${pct(spent, limit)})${over(spent, limit)}`;
  const parts = b ? [`tasks ${usd(b.cost_tasks)}`, ...Object.entries(b.cost_bots).map(([n, c]) => `bot ${n} ${usd(c)}`)] : [];
  return parts.length ? `${head}. By source: ${parts.join(", ")}.` : `${head}.`;
}
/** The attention bar spelled out: escalations and approvals on linked tasks against the weekly limit. */
export function attentionBreakdown(g: Goal): string {
  const days = g.budget?.window.days ?? 7;
  const spent = g.budget?.attention_spent ?? 0;
  const limit = g.budget_attention_week;
  const what = `owner escalations and approvals on linked tasks over the last ${days} days`;
  return limit === null
    ? `${spent} ${what}, no limit.`
    : `${spent} of ${limit} ${what} (${pct(spent, limit)})${over(spent, limit)}.`;
}
/** An active goal with no open linked task, goal wake or goal schedule for 24h or more. */
export function isIdle(g: Goal) {
  return g.state === "active" && !!g.idle_since;
}
export function openTasks(tasks: GoalTask[]) {
  return tasks.filter((t) => !closedTaskStates.includes(t.state));
}
/** Every linked task: open ones first, then closed ones, newest (highest id) first. */
export function linkedTasks(tasks: GoalTask[]) {
  const closed = tasks
    .filter((t) => closedTaskStates.includes(t.state))
    .sort((a, b) => b.id - a.id);
  return [...openTasks(tasks), ...closed];
}
/** A goal's labels. */
export const goalLabels = (g: Pick<Goal, "labels">) => labelsOf(g.labels);
/** A goal for the Owner and Label filters: its owners are its bots
 * (`bot:<name>`, `goal_bots`). */
export const goalScope = (g: Pick<Goal, "labels" | "bots">): Scope => ({
  owners: g.bots.map((b) => `bot:${b}`),
  labels: goalLabels(g),
});
/** Goals matching the list's state (`goalstate`, open by default), owner
 * and label filters and search (`q`). */
export function selectGoals(goals: Goal[], params: URLSearchParams) {
  const q = (params.get("q") || "").toLowerCase();
  const state = params.get("goalstate") || "";
  const states = state === "all" ? null : state ? [state] : openGoalStates;
  return goals.filter(
    (g) =>
      (!states || states.includes(g.state)) &&
      matchesScope(goalScope(g), params) &&
      `${g.name} ${goalLabels(g).join(" ")} ${g.bots.join(" ")} ${g.intent}`
        .toLowerCase()
        .includes(q),
  );
}
/** A deadline is a date (`YYYY-MM-DD`) or an RFC3339 time. */
export function deadline(d: string | null) {
  if (!d) return "—";
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : new Date(d).toLocaleString();
}
