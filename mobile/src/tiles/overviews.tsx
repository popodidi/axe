/** The phone's read-only overviews. The same blocks feed the sheet, the full page and the tile. */
import { plural, relTime, tileParts, widgetOf, type Action, type Block, type Row as Entry, type Stat } from "@axe-os/client-core";
import { goalStateWord } from "@axe-os/client-core/bot-manage";
import { BREAKDOWNS, RANGES, costRead, decodeCost, topRows, usd, type CostBreakdown, type CostRange } from "@axe-os/client-core/cost";
import { OPEN, attentionQueue, budgetText, categoryLabel, goalCounts, goalFacts, goalTone, money, ownerName } from "@axe-os/client-core/overviews";
import type { Goal, GoalEvent, PinSize, Result } from "@axe-os/api-types";
import type { TouchScope, ViewStatus } from "@axe-os/data-hub";
import { useCallback, useContext, useEffect, useState } from "react";
import { useAttended, useNow, useView } from "../hooks";
import { rowsOf, type BlockContext } from "../item/blocks";
import { Rows, Top, useSheet, type Row } from "../item/sheet";
import { Follow, type OverviewId } from "../links";
import { session } from "../session";
import { Glyph } from "../ui/glyphs";
import { T } from "../ui/text";
import { Tabs } from "../ui/parts";
import { Daily, Share } from "./cost";
import { Parts, Title, sayParts } from "./parts";

const empty = (text: string): Block => ({ type: "notice", kind: "empty", text });
const loading = (label: string): Block => ({ type: "loading", label, rows: 3 });
const text = (text: string, quiet = false): Block => ({ type: "text", text, quiet });
const stat = (label: string, value: string | number, hot = false): Stat => ({ label, value, mark: { tone: hot ? "failed" : "idle" } });
const denied = (status?: number) => status === 401 || status === 403;

type Read = { status: ViewStatus; error: string | null; errorStatus?: number };
function missing(view: Read | null, name: string, reload: TouchScope, tile?: Tile): Block | null {
  if (!view || view.status === "loading" || view.status === "idle") return loading(`Loading ${name}…`);
  if (view.status === "ready") return null;
  if (denied(view.errorStatus)) return { type: "notice", kind: "error", text: tile ? "No access" : `This key can’t read ${name}.` };
  return { type: "notice", kind: "error", text: tile ? "Couldn’t load" : `Couldn’t load ${name}. ${view.error ?? ""}`, action: { label: "Retry", action: { reload } } };
}

/** Only an expanded goal needs its trajectory. A late answer must never appear under another goal. */
function useProgress(goal: Goal | undefined, inSight: boolean, attempt: number) {
  const [got, setGot] = useState<{ name: string; result: Result<GoalEvent[]> }>();
  const name = goal?.name;
  useEffect(() => {
    if (!name || !inSight) return;
    const controller = new AbortController();
    setGot(undefined);
    void session.goalProgress(name, controller.signal).then((result) => {
      if (!controller.signal.aborted) setGot({ name, result });
    });
    return () => controller.abort();
  }, [name, goal?.updated_at, inSight, attempt]);
  return got?.name === name ? got?.result : undefined;
}

function details(g: Goal, result: Result<GoalEvent[]> | undefined, now: number): Block[] {
  const facts = goalFacts(g, now);
  if (!g.budget) {
    if (g.budget_cost_week != null) facts.push(["Weekly budget", money(g.budget_cost_week)]);
    if (g.budget_attention_week != null) facts.push(["Weekly attention", String(g.budget_attention_week)]);
  }
  if ((g.budget?.cost_week ?? g.budget_cost_week) == null && (g.budget?.attention_week ?? g.budget_attention_week) == null) facts.push(["Budget", "No weekly limit"]);
  const progress: Block[] = [];
  if (!result) progress.push(loading("Loading progress…"));
  else if (!result.ok) {
    if (denied(result.status)) progress.push(empty("This key can’t read progress."));
    else progress.push({ type: "notice", kind: "error", text: "Couldn’t load progress.", action: { label: "Retry", action: { set: { retry: g.name } } } });
  } else if (!result.value.length) progress.push(empty("No progress recorded yet."));
  else {
    for (const e of result.value) progress.push(text(`${e.kind} · ${ownerName(e.actor)} · ${relTime(e.at, now)}`, true), text(e.body));
  }
  return [text(g.intent || "No intent recorded."), ...facts.map(([k, v]) => text(`${k} · ${v}`)), { type: "section", title: "Recent progress", blocks: progress }];
}

type Tile = { size: PinSize; label: (words: string) => void };
type Props = { inSight: boolean; tile?: Tile };

function Summary({ id, blocks, tile }: { id: OverviewId; blocks: Block[]; tile: Tile }) {
  const { size, label } = tile;
  const parts = tileParts(blocks, size);
  const words = sayParts(parts);
  useEffect(() => label(words), [label, words]);
  const entry = widgetOf(id)!;
  return (
    <>
      <Title text={entry.short ?? entry.title} />
      <Parts parts={parts} size={size} />
    </>
  );
}

function Page({ id, blocks, tile, tabs, extra = [], change }: {
  id: OverviewId;
  blocks: Block[];
  tile?: Tile;
  tabs: Row;
  extra?: Row[];
  change?: (patch: Record<string, string | undefined>) => void;
}) {
  const follow = useContext(Follow);
  const act = useCallback((a: Action) => {
    if ("open" in a) follow(a.open);
    else if ("reload" in a) session.hub.touch(a.reload, { force: true });
    else change?.(a.set);
  }, [follow, change]);
  if (tile) return <Summary id={id} blocks={blocks} tile={tile} />;
  const ctx: BlockContext = { act, typed: {}, type: () => {} };
  const entry = widgetOf(id)!;
  return (
    <>
      <Top item={{ kind: "overview", id }} title={entry.title} icon={<Glyph icon={entry.icon} size={20} color="textSecondary" />} />
      <Rows rows={[tabs, ...rowsOf(blocks, ctx), ...extra]} windowSize={9} />
    </>
  );
}

function Goals({ inSight, tile, initialGoal }: Props & { initialGoal?: string }) {
  const [filter, setFilter] = useState<"open" | "all">(initialGoal ? "all" : "open");
  const [open, setOpen] = useState(initialGoal);
  const [attempt, retry] = useState(0);
  const now = useNow(inSight && !tile ? 60_000 : null);
  const goals = useView({ kind: "goals.list" }, inSight);
  const selected = goals?.status === "ready" ? goals.goals.find((g) => g.name === open) : undefined;
  const progress = useProgress(selected, inSight, attempt);
  const change = useCallback((patch: Record<string, string | undefined>) => {
    if (patch.retry) retry((n) => n + 1);
    else setOpen(patch.goal);
  }, []);
  const tabs: Row = {
    key: "filter",
    el: () => <Tabs tabs={[{ id: "open", label: "Open" }, { id: "all", label: "All" }]} value={filter} onChange={(v) => { setFilter(v); setOpen(undefined); }} />,
  };
  const blocks: Block[] = [];
  const problem = missing(goals, "goals", "goals", tile);
  const all = goals?.goals ?? [];
  let shown = filter === "all" ? all : all.filter((g) => OPEN.has(g.state));
  if (initialGoal && open === initialGoal && selected) {
    // A link may name a closed goal far below the first screen.
    shown = [selected, ...shown.filter((g) => g !== selected)];
  }
  if (problem) blocks.push(problem);
  else if (!shown.length) blocks.push(empty(open ? "This goal is no longer available." : all.length ? "No open goals." : "No goals yet."));
  else {
    if (initialGoal && open === initialGoal && !selected) blocks.push(empty("This goal is no longer available."));
    const counts = goalCounts(all);
    blocks.push({ type: "stats", label: "Goals", items: [stat("Active", counts.active), stat("Proposed", counts.proposed), stat("Over budget", counts.over, counts.over > 0)] });
    const rows = shown.map((g): Entry => ({
      key: `goal-${g.id}`, title: g.name, whole: true, state: goalStateWord(g), mark: { tone: goalTone(g) },
      by: g.budget ? budgetText(g) : undefined, action: { set: { goal: g === selected ? undefined : g.name } },
      inside: g === selected ? details(g, progress, now) : null,
    }));
    blocks.push({ type: "list", label: "Goals", rows });
  }
  return <Page id="axe.goals" tile={tile} tabs={tabs} blocks={blocks} change={change} />;
}

function Attention({ inSight, tile, range, tabs }: Props & { range: CostRange; tabs: Row }) {
  const now = useNow(inSight && !tile ? 60_000 : null);
  const tasks = useView({ kind: "tasks.list", state: "escalated" }, inSight);
  const asks = useView({ kind: "asks.list", since: range }, inSight);
  const blocks: Block[] = [];
  const problem = missing(tasks, "escalated tasks", "tasks", tile);
  const cardsProblem = missing(asks, "asks", "asks", tile);
  const { escalated, cards } = attentionQueue(tasks?.tasks ?? [], asks?.status === "ready" ? asks.asks : []);
  if (problem) blocks.push(problem);
  else if (tile && cardsProblem) blocks.push(cardsProblem);
  else {
    if (tile) blocks.push({ type: "stats", label: "Attention", items: [stat("Waiting", escalated.length + cards.length, !!escalated.length), stat("Escalated", escalated.length), stat("Cards", cards.length)] });
    const waiting = escalated.map(({ task, ask, since }): Entry => ({
      key: `escalated-${task.id}`, title: task.title, whole: true, id: `#${task.id}`, detail: ask?.question, mark: { task: "escalated" },
      state: categoryLabel(ask?.category) || "Escalated", by: ownerName(task.owner), time: { text: relTime(since, now) }, action: { open: `task:${task.id}` },
    }));
    const unrated = cards.map((c): Entry => ({
      key: `ask-${c.id}`, title: c.question || c.summary, id: c.task !== null ? `#${c.task}` : undefined, whole: true, mark: { tone: "idle" }, state: categoryLabel(c.category), by: c.bot ?? undefined,
      time: { text: relTime(c.at, now) }, action: c.task !== null ? { open: `task:${c.task}` } : c.bot ? { open: `bot:${c.bot}` } : undefined,
    }));
    blocks.push({ type: "section", title: "Escalated tasks", aside: waiting.length, blocks: [waiting.length ? { type: "list", label: "Escalated tasks", rows: waiting } : empty("Nothing is escalated.")] });
    blocks.push({ type: "section", title: "Unrated cards", aside: cardsProblem ? undefined : cards.length, blocks: [cardsProblem ?? (cards.length ? { type: "list", label: "Unrated cards", rows: unrated } : empty("No unrated cards."))] });
  }
  return <Page id="axe.attention" tile={tile} tabs={tabs} blocks={blocks} />;
}

function Cost({ inSight, tile, range, tabs }: Props & { range: CostRange; tabs: Row }) {
  const [by, setBy] = useState<CostBreakdown>("model");
  const cost = useView(costRead(range), inSight);
  const blocks: Block[] = [];
  const extra: Row[] = [];
  const problem = missing(cost, "cost and usage", "stats", tile);
  const view = decodeCost(cost?.data ?? null);
  if (problem) blocks.push(problem);
  else if (!view) blocks.push({ type: "notice", kind: "error", text: "Couldn’t read cost.", action: { label: "Retry", action: { reload: "stats" } } });
  else if (!view.total.runs && !view.total.cost) blocks.push(empty("No runs in this range."));
  else {
    blocks.push({ type: "stats", label: "Cost", items: [stat(tile ? "Est. · 7d" : "Estimated spend", usd(view.total.cost)), stat("Runs", view.total.runs)] });
    if (view.unknownRuns) blocks.push(text(`${plural(view.unknownRuns, "run")} without recorded usage.`, true));
    const key = BREAKDOWNS.find((b) => b.id === by)!.key;
    const rows = topRows(view.breakdowns[key] ?? []);
    if (tile) blocks.push({ type: "list", label: "Model", rows: rows.map((r) => ({ key: r.key, title: r.display_name ?? r.key, state: usd(r.cost), mark: { tone: "idle" } })) });
    else {
      if (view.buckets.length) extra.push({ key: `series-${range}`, el: () => <Daily buckets={view.buckets} /> });
      extra.push({ key: "by", el: () => <Tabs tabs={BREAKDOWNS} value={by} onChange={setBy} /> });
      rows.forEach((row, i) => extra.push({ key: `cost-${i}`, el: () => <Share row={row} total={view.total.cost} /> }));
      if (!rows.length) extra.push({ key: "empty", el: () => <T color="textSecondary">No breakdown in this range.</T> });
    }
  }
  return <Page id="axe.cost" tile={tile} tabs={tabs} blocks={blocks} extra={extra} />;
}

function Overview({ id, goal, ...props }: Props & { id: OverviewId; goal?: string }) {
  const [range, setRange] = useState<CostRange>("7d");
  if (id === "axe.goals") return <Goals {...props} initialGoal={goal} />;
  const tabs: Row = { key: "range", el: () => <Tabs tabs={RANGES} value={range} onChange={setRange} /> };
  return id === "axe.cost" ? <Cost {...props} range={range} tabs={tabs} /> : <Attention {...props} range={range} tabs={tabs} />;
}

export function OverviewView({ id, goal }: { id: OverviewId; goal?: string }) {
  const { shown } = useSheet();
  const inSight = useAttended() && shown;
  return <Overview id={id} goal={goal} inSight={inSight} />;
}

export function OverviewTile({ id, inSight, ...tile }: Tile & { id: OverviewId; inSight: boolean }) {
  return <Overview id={id} tile={tile} inSight={inSight} />;
}
