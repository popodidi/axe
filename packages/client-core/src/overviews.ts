/** What waits on the owner and how goals are doing, for Desktop and the phone. */
import type { Ask, Goal, TaskSummary } from "@axe-os/api-types";
import type { Tone } from "./blocks";
import { relTime } from "./text";

/** Categories that need the owner's call, shown first and in the escalated tone. */
export const URGENT = new Set(["decision", "approval"]);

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

export function categoryLabel(c: string | undefined): string {
  return c ? (CATEGORY_LABEL[c] ?? c) : "";
}

/** `bot:cos` reads as `cos`; any other owner as written. */
export function ownerName(owner: string | null | undefined): string {
  if (!owner) return "";
  return owner.startsWith("bot:") ? owner.slice(4) : owner;
}

export const at = (s: string | undefined) => {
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

/** Goal states the Open filter keeps. */
export const OPEN = new Set(["active", "proposed", "paused"]);

/** A goal's tone: active ok (warn while idle with no next action), anything else quiet. */
export function goalTone(g: Goal): Tone {
  if (g.state === "active") return g.idle_since ? "warn" : "ok";
  return "idle";
}

/** `$1.84`, `$0`. */
export const money = (usd: number) => (usd < 0.005 ? "$0" : `$${usd.toFixed(2)}`);

/** This week's spend against the budget: `$12.40 of $50/wk`, `$3.10 this week`, or empty. */
export function budgetText(g: Goal): string {
  const spent = g.budget?.cost_spent;
  const cap = g.budget?.cost_week ?? g.budget_cost_week;
  if (spent === undefined && cap === null) return "";
  if (cap !== null && cap !== undefined) return `${money(spent ?? 0)} of ${money(cap)}/wk`;
  return `${money(spent ?? 0)} this week`;
}

/** Over its weekly cost or attention budget. */
export function overBudget(g: Goal): boolean {
  const b = g.budget;
  if (!b) return false;
  return (b.cost_week !== null && b.cost_spent > b.cost_week) || (b.attention_week !== null && b.attention_spent > b.attention_week);
}

/** Counts for the Goals strip. */
export function goalCounts(goals: readonly Goal[]) {
  const c = { active: 0, proposed: 0, idle: 0, over: 0 };
  for (const g of goals) {
    if (g.state === "active") c.active++;
    if (g.state === "proposed") c.proposed++;
    if (g.state === "active" && g.idle_since) c.idle++;
    if (OPEN.has(g.state) && overBudget(g)) c.over++;
  }
  return c;
}

export function goalFacts(goal: Goal, now: number): [string, string][] {
  const b = goal.budget;
  const facts: [string, string][] = [];
  if (goal.owner) facts.push(["Owner", ownerName(goal.owner)]);
  if (goal.bots.length) facts.push(["Bots", goal.bots.join(", ")]);
  if (goal.labels?.length) facts.push(["Labels", goal.labels.join(", ")]);
  if (goal.deadline) facts.push(["Deadline", `${goal.deadline.slice(0, 10)} (${relTime(goal.deadline, now)})`]);
  if (b) {
    facts.push(["Spend this week", b.cost_week !== null ? `${money(b.cost_spent)} of ${money(b.cost_week)}` : money(b.cost_spent)]);
    if (b.attention_week !== null || b.attention_spent > 0) {
      facts.push(["Attention this week", b.attention_week !== null ? `${b.attention_spent} of ${b.attention_week}` : String(b.attention_spent)]);
    }
  }
  if (goal.idle_since) facts.push(["Idle since", relTime(goal.idle_since, now)]);
  return facts;
}
