/**
 * Bundled `axe.goals` preset (`canvas.component.v1`, Tier 1, read-only in v1).
 *
 * Two tabs. **Goals** (`goals.list`, `GET /api/goals`): counts of active,
 * proposed, idle and over-budget goals, open or all goals, each with its
 * state as a dot and text tone, intent, bots and this week's spend against
 * its budget; clicking one opens its intent, labels, deadline and budget in
 * full below it. **Routines** (`routines.list`, `GET /api/routines`): each
 * routine's schedule, the task it creates and when it fires next; clicking
 * one opens the task its latest firing created beside the view (reusing that
 * pane; ⌘-click opens a new canvas tab). No actions and no CLI hints.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import type { Goal, RoutineSummary } from "@axe-os/api-types";
import { Alert, Button, relTime, Skeleton } from "@axe-os/ui";
import type { GoalsListSnapshot, RoutinesListSnapshot } from "@axe-os/data-hub";
import type { CanvasBoxHost, PaneInstance } from "../../../shared/canvas/contract";
import { useWorkspace, useWorkspaceStore } from "../../workspace-store";
import { useLinkDispatch } from "../link-context";
import { Chevron, Pills, Stat, useConfigure, useNow, type Tone } from "./overview-parts";
import styles from "./overview-preset.module.css";

export type GoalsTab = "goals" | "routines";
export type GoalsFilter = "open" | "all";

const TABS: { id: GoalsTab; label: string }[] = [
  { id: "goals", label: "Goals" },
  { id: "routines", label: "Routines" },
];

const FILTERS: { id: GoalsFilter; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "all", label: "All" },
];

/** Goal states the Open filter keeps. */
const OPEN = new Set(["active", "proposed", "paused"]);

const tabOf = (v: unknown): GoalsTab => (v === "routines" ? "routines" : "goals");
const filterOf = (v: unknown): GoalsFilter => (v === "all" ? "all" : "open");

/** A goal's tone: active ok (warn while idle with no next action), anything else quiet. */
export function goalTone(g: Goal): Tone {
  if (g.state === "active") return g.idle_since ? "warn" : "ok";
  return "idle";
}

/** Closed goals read dimmed; proposed and paused ones stay at full weight. */
const closed = (g: Goal) => g.state === "done" || g.state === "dropped";

const STATE_WORD: Record<string, string> = { active: "Active", proposed: "Proposed", paused: "Paused", done: "Done", dropped: "Dropped" };
export const goalStateWord = (g: Goal) => STATE_WORD[g.state] ?? g.state;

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

/** Counts for the Routines strip. */
export function routineCounts(routines: readonly RoutineSummary[]) {
  const live = routines.filter((r) => !r.archived);
  const on = live.filter((r) => r.enabled);
  const next = on.reduce<number | null>((n, r) => (r.next_at > 0 && (n === null || r.next_at < n) ? r.next_at : n), null);
  return { enabled: on.length, paused: live.length - on.length, archived: routines.length - live.length, next };
}

const ownerName = (o: string | undefined) => (o?.startsWith("bot:") ? o.slice(4) : (o ?? ""));

type GoalsUiState = { open?: string; linkedPaneId?: string };

export function GoalsPreset({ pane, host }: { pane: PaneInstance; host: CanvasBoxHost }) {
  const configure = useConfigure(pane, host);
  const tab = tabOf(pane.config.tab);
  const filter = filterOf(pane.config.filter);
  const now = useNow();

  const [goals, setGoals] = useState<GoalsListSnapshot | null>(null);
  const [routines, setRoutines] = useState<RoutinesListSnapshot | null>(null);
  useEffect(() => host.hub.subscribe({ kind: "goals.list" }, (s) => setGoals(s)), [host]);
  useEffect(() => host.hub.subscribe({ kind: "routines.list" }, (s) => setRoutines(s)), [host]);

  const snap = tab === "goals" ? goals : routines;
  const count = tab === "goals" ? goals?.goals.length : routines?.routines.length;
  const allGoals = useMemo(() => goals?.goals ?? [], [goals]);
  const goalRows = useMemo(() => (filter === "all" ? allGoals : allGoals.filter((g) => OPEN.has(g.state))), [allGoals, filter]);
  const gCounts = useMemo(() => (goals?.status === "ready" ? goalCounts(allGoals) : null), [goals, allGoals]);
  const allRoutines = useMemo(() => routines?.routines ?? [], [routines]);
  const routineRows = useMemo(() => (filter === "all" ? allRoutines : allRoutines.filter((r) => !r.archived)), [allRoutines, filter]);
  const rCounts = useMemo(() => (routines?.status === "ready" ? routineCounts(allRoutines) : null), [routines, allRoutines]);

  const scopeTitle = `${tab === "goals" ? "Goals" : "Routines"} · ${filter === "all" ? "All" : "Open"}`;
  useEffect(() => {
    if (!snap || snap.status === "idle" || (snap.status === "loading" && !count)) {
      host.setReadiness("loading");
      host.setTitle(scopeTitle);
    } else if (snap.status === "error") {
      host.setReadiness("error", snap.error ?? `Failed to load ${tab}`);
      host.setTitle(scopeTitle, { text: "Error", tone: "danger" });
    } else {
      host.setReadiness("ready");
      const over = gCounts?.over ?? 0;
      host.setTitle(scopeTitle, tab === "goals" && over > 0 ? { text: `${over} over budget`, tone: "warning" } : undefined);
    }
  }, [host, snap, count, scopeTitle, tab, gCounts]);

  const [open, setOpenState] = useState<string | null>(() => host.getState<GoalsUiState>()?.open ?? null);
  const setOpen = (name: string | null) => {
    setOpenState(name);
    host.setState<GoalsUiState>({ ...(host.getState<GoalsUiState>() ?? {}), open: name ?? undefined });
  };

  // The `axe.task` pane this view opened (a routine's latest task), while it is still in the active tab.
  const workspace = useWorkspaceStore();
  const links = useLinkDispatch();
  const linkedPaneId = useWorkspace((s) => {
    const id = (s.panes[pane.paneId]?.uiState as GoalsUiState | undefined)?.linkedPaneId;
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
          host.setState<GoalsUiState>({ ...(host.getState<GoalsUiState>() ?? {}), linkedPaneId: res.paneId });
        }
      });
    },
    [workspace, links, linkedPaneId, pane.paneId, host],
  );

  const loading = !snap || snap.status === "idle" || (snap.status === "loading" && !count);
  const nextIn = rCounts?.next ? relTime(rCounts.next, now) : rCounts ? "–" : undefined;

  return (
    <div className={styles.root} data-testid={`goals-preset-${pane.paneId}`}>
      {tab === "goals" ? (
        <dl className={styles.strip} aria-label="Goals" data-testid={`goals-strip-${pane.paneId}`}>
          <Stat label="Active" value={gCounts?.active} tone="ok" />
          <Stat label="Proposed" value={gCounts?.proposed} tone="idle" />
          <Stat label="Idle" value={gCounts?.idle} tone="warn" />
          <Stat label="Over budget" value={gCounts?.over} tone="failed" />
        </dl>
      ) : (
        <dl className={styles.strip} aria-label="Routines" data-testid={`goals-strip-${pane.paneId}`}>
          <Stat label="Enabled" value={rCounts?.enabled} tone="ok" />
          <Stat label="Paused" value={rCounts?.paused} tone="idle" />
          <Stat label="Archived" value={rCounts?.archived} tone="idle" />
          <Stat label="Next firing" value={nextIn} />
        </dl>
      )}

      <div className={styles.controls}>
        <Pills label="View" options={TABS} value={tab} onChange={(id) => configure({ tab: id })} />
        <div className={styles.fields}>
          <Pills label="Show" options={FILTERS} value={filter} onChange={(id) => configure({ filter: id })} />
        </div>
      </div>

      {loading ? (
        <div className={styles.stateBox}>
          <Skeleton label={`Loading ${tab}…`} lines={4} />
        </div>
      ) : snap.status === "error" ? (
        <div className={styles.stateBox}>
          <Alert>
            Unable to load {tab}: {snap.error ?? "unknown error"}
          </Alert>
          <Button size="sm" onClick={() => host.hub.touch(tab, { force: true })}>
            Retry
          </Button>
        </div>
      ) : tab === "goals" ? (
        goalRows.length === 0 ? (
          <div className={styles.empty} role="status">
            <span>{allGoals.length === 0 ? "No goals yet." : "No open goals."}</span>
            {filter === "open" && allGoals.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => configure({ filter: "all" })}>
                Show all goals
              </Button>
            )}
          </div>
        ) : (
          <ul className={styles.list} aria-label="Goals" data-testid={`goals-list-${pane.paneId}`}>
            {goalRows.map((g) => {
              const tone = goalTone(g);
              const isOpen = open === g.name;
              const budget = budgetText(g);
              return (
                <li key={g.id} className={styles.item}>
                  <button
                    type="button"
                    className={styles.row}
                    data-outcome={closed(g) ? "done" : undefined}
                    data-selected={isOpen || undefined}
                    aria-expanded={isOpen}
                    data-testid={`goals-row-${g.name}`}
                    onClick={() => setOpen(isOpen ? null : g.name)}
                  >
                    <span className={styles.lead} aria-hidden="true">
                      <span className={styles.dot} data-tone={tone} />
                    </span>
                    <span className={styles.main}>
                      <span className={styles.line}>
                        <span className={styles.rowTitle}>{g.name}</span>
                      </span>
                      {g.intent && !isOpen && <span className={styles.detail}>{g.intent}</span>}
                    </span>
                    <span className={styles.rowMeta}>
                      <span className={styles.status} data-tone={tone}>
                        {g.state === "active" && g.idle_since ? `Idle ${relTime(g.idle_since, now).replace(/ ago$/, "")}` : goalStateWord(g)}
                      </span>
                      {g.bots.length > 0 && <span className={styles.owner}>{g.bots.join(", ")}</span>}
                      {budget && (
                        <span className={styles.num} data-over={overBudget(g) || undefined}>
                          {budget}
                        </span>
                      )}
                      <Chevron open={isOpen} />
                    </span>
                  </button>
                  {isOpen && <GoalDetail goal={g} now={now} />}
                </li>
              );
            })}
          </ul>
        )
      ) : routineRows.length === 0 ? (
        <div className={styles.empty} role="status">
          <span>{allRoutines.length === 0 ? "No routines yet." : "No routines match."}</span>
          {filter === "open" && allRoutines.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => configure({ filter: "all" })}>
              Show archived routines
            </Button>
          )}
        </div>
      ) : (
        <ul className={styles.list} aria-label="Routines" data-testid={`routines-list-${pane.paneId}`}>
          {routineRows.map((r) => {
            const tone: Tone = r.archived || !r.enabled ? "idle" : "ok";
            const meta = (
              <span className={styles.rowMeta}>
                <span className={styles.status} data-tone={tone}>
                  {r.archived ? "Archived" : r.enabled ? (r.next_at > 0 ? `Next ${relTime(r.next_at, now)}` : "On") : "Paused"}
                </span>
                {r.owner && <span className={styles.owner}>{ownerName(r.owner)}</span>}
                <span className={styles.cron}>{r.cron}</span>
              </span>
            );
            const main = (
              <span className={styles.main}>
                <span className={styles.line}>
                  <span className={styles.rowTitle}>{r.name}</span>
                  {r.latest_task !== null && <span className={styles.id}>#{r.latest_task}</span>}
                </span>
                {r.title && <span className={styles.detail}>{r.title}</span>}
              </span>
            );
            const lead = (
              <span className={styles.lead} aria-hidden="true">
                <span className={styles.dot} data-tone={tone} />
              </span>
            );
            return (
              <li key={r.id} className={r.latest_task === null ? styles.staticRow : undefined} data-testid={r.latest_task === null ? `routines-row-${r.id}` : undefined}>
                {r.latest_task === null ? (
                  <>
                    {lead}
                    {main}
                    {meta}
                  </>
                ) : (
                  <button
                    type="button"
                    className={styles.row}
                    data-outcome={tone === "idle" ? "done" : undefined}
                    data-selected={shownTaskId === r.latest_task || undefined}
                    data-testid={`routines-row-${r.id}`}
                    title={`Open task #${r.latest_task}, its latest firing`}
                    onClick={(e) => openTask(r.latest_task!, e)}
                  >
                    {lead}
                    {main}
                    {meta}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <span className={styles.srOnly} aria-live="polite">
        {snap?.status === "ready" ? `${tab === "goals" ? goalRows.length : routineRows.length} ${tab}` : ""}
      </span>
    </div>
  );
}

/** A goal in full: its intent, labels, deadline and this week's budget. */
function GoalDetail({ goal, now }: { goal: Goal; now: number }) {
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
  return (
    <div className={styles.drawer} data-testid={`goals-detail-${goal.name}`}>
      {goal.intent && <p className={styles.drawerText}>{goal.intent}</p>}
      {facts.length > 0 && (
        <dl className={styles.facts}>
          {facts.map(([k, v]) => (
            <div key={k} className={styles.fact}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
