"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLive } from "../../lib/live-load";
import Markdown from "../../app/markdown";
import {
  Alert,
  Button,
  cx,
  DiffBlock,
  EmptyState,
  Filter,
  LiveDot,
  Panel,
  PanelHead,
  Skeleton,
  Table,
  Tabs,
  Tag,
  Td,
  Th,
} from "../ui";
import { RunList } from "./run-card";
import { BarChart, TrendChart } from "./stats-charts";
import { formatDuration } from "../../lib/model";
import { dateRange, quickDays, quickRangeOptions } from "../../lib/stats";
import { botStats } from "../../lib/bot-stats";
import { filterValues } from "../../lib/scope";
import { localDate, startOfDay, timeZone } from "../../lib/local-time";
import {
  BOT_READ_LIMIT,
  type Activity,
  type Admission,
  type Bot,
  type BotContext,
  type BotEvent,
  type BotRun,
  type BotSchedule,
  type BotSummary,
  type MessageMeta,
  type Wake,
  asRun,
  botLabels,
  botHold,
  botStatus,
  heldWake,
  visibleBots,
  poolSummary,
  botTabs,
  profileHistory,
} from "../../lib/bots";
import type { Board, BoardGoal, BoardLine } from "../../lib/api";
import { budgetMeter, usd } from "../../lib/goals";
import { BudgetBar } from "./budget-bar";
import { Tunnels } from "./tunnels";
import { Chips, Facts, ItemPane, ListEmpty, PaneSection, StateBadge } from "./side-pane";
import { BotSettings } from "./bot-settings";
import { NodeChip, NodePills } from "./nodes";
import { nodePills } from "../../lib/nodes";
import { botNodeId } from "../../lib/runtimes";
import { NewBot } from "./new-bot";
import { badgeText, stateLabel, type ChannelBadge } from "../../lib/channels";
import { SetupPrompt } from "./start-panel";
import {
  ALL_CONTEXTS,
  contextName,
  contextOptions,
  wakeKind,
  wakeSummary,
} from "../../lib/wake-summary";
import styles from "./bots.module.css";
// Generic bot monitoring. Read-only
// and metadata-only: wakes arrive redacted, activity carries no message text.
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "—");
// The list's one-line form ("Nov 24, 2:00 PM"); the full time is the tooltip.
const shortWhen = (s: string | null) =>
  s
    ? new Date(s).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "—";
// A wake its limited runtime holds reads "held until ... (runtime limited)",
// never a due time that has passed (task 3126).
const wakeTitle = (b: Pick<BotSummary, "next_wake" | "wake_hold">) => {
  const h = heldWake(b);
  if (!h) return when(b.next_wake);
  return h.until ? `Held until ${when(h.until)} (${h.why})` : `Held (${h.why})`;
};
const wakeShort = (b: Pick<BotSummary, "next_wake" | "wake_hold">) => {
  const h = heldWake(b);
  if (!h) return shortWhen(b.next_wake);
  return h.until ? `Held until ${shortWhen(h.until)}` : "Held";
};
const compact = (ms: number) =>
  ms < 60000
    ? `${Math.round(ms / 1000)}s`
    : ms < 3600000
    ? `${Math.round(ms / 60000)}m`
    : ms < 86400000
      ? `${Math.round(ms / 3600000)}h`
      : `${Math.round(ms / 86400000)}d`;
const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const r = await fetch(url, { signal });
  if (!r.ok) throw Error(`HTTP ${r.status}`);
  return r.json();
}
/** The latest inbound and outbound message times. */
function lastMessages(messages: MessageMeta[]) {
  const last = (d: string) =>
    messages.filter((m) => m.direction === d).at(-1)?.at ?? null;
  return { in: last("in"), out: last("out") };
}
function Status({ bot }: { bot: Pick<BotSummary, "state" | "attention" | "archived"> }) {
  const tone = bot.archived ? "neutral" : bot.attention ? "bad" : bot.state === "paused" ? "warn" : "ok";
  return (
    <StateBadge tone={tone}>
      {botStatus(bot)}
    </StateBadge>
  );
}
export type BotListData = {
  bots: BotSummary[] | null;
  /** Dispatcher admission with bot and task slot use; null if unavailable. */
  admission: Admission | null;
  live: Map<number, BotRun>;
  last: Map<string, { in: string | null; out: string | null }>;
  error: string;
};
/**
 * The bot list and its per-row extras: live runs (one read) and the latest
 * message times (one metadata read per bot). Reloads on every server change.
 */
export function useBots(base: string, enabled: boolean) {
  const live = useLive<Omit<BotListData, "error">>(
    async (signal) => {
      const [bots, live, admission] = await Promise.all([
        get<BotSummary[]>(base + "/api/bots", signal),
        get<BotRun[]>(base + "/api/bot-runs?live=1&limit=1000", signal),
        // Slot counters are optional: an older server or a failed read
        // leaves the list itself usable.
        get<Admission>(base + "/api/admission", signal).catch(() => null),
      ]);
      const last = new Map(
        await Promise.all(
          bots.map(async (b) => {
            const a = await get<Activity>(
              `${base}/api/bots/${encodeURIComponent(b.name)}/activity?limit=200`,
              signal,
            ).catch(() => null);
            return [b.name, a ? lastMessages(a.messages) : { in: null, out: null }] as const;
          }),
        ),
      );
      return { bots, admission, live: new Map(live.map((r) => [r.id, r])), last };
    },
    base,
    // Its activity and messages come through its own topic and the chats'.
    ["bots", "bot", "activity", "chats", "node"],
    enabled,
  );
  return {
    bots: live.value?.bots ?? null,
    admission: live.value?.admission ?? null,
    live: live.value?.live ?? new Map(),
    last: live.value?.last ?? new Map(),
    error: live.error,
  };
}
export function BotList({
  base,
  state: { bots, admission, live, last, error },
  params,
  onOpen,
  onClearFilters,
  onCreated,
  onOpenRuntimes,
  onNodeFilter,
}: {
  base: string;
  state: BotListData;
  params: URLSearchParams;
  /** The node filter pills' choice (`?node=`, task 3644); none: all. */
  onNodeFilter?: (node: string | null) => void;
  onOpen: (name: string, keyboard: boolean) => void;
  onClearFilters?: () => void;
  onCreated: (name: string) => void;
  onOpenRuntimes: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const selected = params.get("bot");
  const q = (params.get("q") || "").toLowerCase();
  const archived = (bots ?? []).filter((b) => b.archived).length;
  const chosen = filterValues(params, "label");
  // Each bot's node (task 3644): a column and filter pills once the bots
  // live on two nodes or more.
  const shown = bots ? visibleBots(bots, showArchived) : [];
  const pills = nodePills(shown.map((b) => botNodeId(b.node)));
  const multi = pills.length > 0;
  const nodeChoice = multi ? params.get("node") || "" : "";
  const filtered = (bots && visibleBots(bots, showArchived))?.filter(
    (b) =>
      (!nodeChoice || botNodeId(b.node) === nodeChoice) &&
      (!chosen.length || chosen.some((l) => botLabels(b).includes(l))) &&
      `${b.name} ${botLabels(b).join(" ")} ${b.agent}`.toLowerCase().includes(q),
  );
  // A new bot's first labels: the filtered ones, then the others in use.
  const labels = [
    ...chosen,
    ...Array.from(new Set(visibleBots(bots ?? [], false).flatMap(botLabels))).sort(),
  ];
  return (
    <div className={styles.stack}>
      {error && (
        <Alert>Unable to load bots: {error}. Retrying automatically.</Alert>
      )}
      {adding && (
        <NewBot
          base={base}
          labels={Array.from(new Set(labels))}
          onClose={() => setAdding(false)}
          onCreated={(name) => {
            setAdding(false);
            onCreated(name);
          }}
          onOpenRuntimes={onOpenRuntimes}
        />
      )}
      {!bots ? (
        <Skeleton label="Loading bots…" lines={4} />
      ) : (
        <Panel aria-label="Bots">
          <PanelHead
            label="Bots"
            meta={poolSummary(admission) || undefined}
          >
            {archived > 0 && (
              <Button
                variant="ghost"
                aria-pressed={showArchived}
                onClick={() => setShowArchived((v) => !v)}
              >
                {showArchived ? "Hide archived" : `Archived (${archived})`}
              </Button>
            )}
            <Button onClick={() => setAdding(true)}>New bot</Button>
          </PanelHead>
          {botHold(admission) && (
            <Alert>New bot runs held at the resource floor: {botHold(admission)}</Alert>
          )}
          <NodePills pills={pills} value={nodeChoice} onChange={(v) => onNodeFilter?.(v || null)} />
          {/* Fixed column widths: live run updates never move the columns.
              Cells keep one line (full text on hover); narrow lists drop
              Last message, then Next wake, and scroll inside the table. */}
          <Table className={styles.botTable}>
            <thead>
              <tr>
                <Th className={styles.colBot}>Bot</Th>
                {multi && <Th className={cx(styles.colNode, styles.optional)}>Node</Th>}
                <Th className={styles.colStatus}>Status</Th>
                <Th>Live run</Th>
                <Th className={cx(styles.colWake, styles.optional)}>Next wake</Th>
                <Th className={cx(styles.colMessage, styles.lowPriority)}>
                  Last message
                </Th>
                <Th numeric className={styles.colFailures}>
                  Failures
                </Th>
              </tr>
            </thead>
            <tbody>
              {filtered?.map((b) => {
                const run = b.live_run ? live.get(b.live_run) : undefined;
                const msgs = last.get(b.name);
                return (
                  <tr
                    key={b.name}
                    id={"bot-" + b.name}
                    data-interactive=""
                    data-archived={b.archived ? "" : undefined}
                    aria-selected={b.name === selected}
                    onClick={(e) => onOpen(b.name, e.detail === 0)}
                  >
                    <Td>
                      {/* Keyboard target; clicks bubble to the row. */}
                      <button
                        type="button"
                        className={styles.rowButton}
                        title={b.name}
                      >
                        {b.name}
                      </button>
                      <div
                        className={cx(styles.sub, styles.line)}
                        title={`${botLabels(b).join(", ") || "-"} · ${b.agent}`}
                      >
                        {botLabels(b).join(", ") || "-"} · {b.agent}
                      </div>
                      {b.telegram && (
                        <div className={styles.line}>
                          <span
                            className={styles.channel}
                            data-state={b.telegram.state}
                            title={`Telegram ${stateLabel(b.telegram.state).text.toLowerCase()}${b.telegram.ops ? " · ops bot" : ""}`}
                          >
                            {badgeText(b.telegram)}
                          </span>
                        </div>
                      )}
                    </Td>
                    {multi && (
                      <Td className={styles.optional}>
                        {botNodeId(b.node) ? <NodeChip name={botNodeId(b.node)!} /> : <span className={styles.sub}>none</span>}
                      </Td>
                    )}
                    <Td>
                      <Status bot={b} />
                    </Td>
                    <Td>
                      {b.live_run ? (
                        <>
                          <span className={cx(styles.mono, styles.line)}>
                            <LiveDot live /> Run #{b.live_run}
                          </span>
                          <span
                            className={`${styles.sub} ${styles.activity}`}
                            title={run?.current_activity || undefined}
                          >
                            {run?.current_activity || "No activity recorded"}
                          </span>
                        </>
                      ) : (
                        <span className={styles.sub}>Idle</span>
                      )}
                    </Td>
                    <Td className={styles.optional}>
                      <div className={styles.line} title={wakeTitle(b)}>
                        {wakeShort(b)}
                      </div>
                      <div className={cx(styles.sub, styles.line)}>
                        {b.queued} queued
                      </div>
                    </Td>
                    <Td className={styles.lowPriority}>
                      <div
                        className={cx(styles.sub, styles.line)}
                        title={`in ${when(msgs?.in ?? null)}`}
                      >
                        in {shortWhen(msgs?.in ?? null)}
                      </div>
                      <div
                        className={cx(styles.sub, styles.line)}
                        title={`out ${when(msgs?.out ?? null)}`}
                      >
                        out {shortWhen(msgs?.out ?? null)}
                      </div>
                    </Td>
                    <Td numeric zero={!b.failures}>
                      {b.failures}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          {!filtered?.length && (
            <ListEmpty
              total={visibleBots(bots, showArchived).length}
              noun="bots"
              empty="No bots yet"
              onClear={onClearFilters}
            />
          )}
        </Panel>
      )}
    </div>
  );
}
type Detail = {
  bot: Bot;
  wakes: Wake[];
  events: BotEvent[];
  runs: BotRun[];
  activity: Activity;
  schedules: BotSchedule[];
  /** Null from a server without the board. */
  board: Board | null;
  /** Empty from a server without contexts. */
  contexts: BotContext[];
  /** The context `wakes` and `runs` were read for (empty: all). */
  filtered: string;
};
// One bot in the side pane: facts, then its tabs (board, profile,
// wakes, runs, events, stats).
export function BotPane({
  base,
  name,
  params,
  now,
  telegram,
  onClose,
  onChange,
  onWatch,
}: {
  base: string;
  name: string;
  params: URLSearchParams;
  now: number;
  /** Its Telegram channel from the bots list (`null`: none). */
  telegram?: ChannelBadge;
  onClose: () => void;
  onChange: (patch: Record<string, string | null>) => void;
  onWatch: (run: number) => void;
}) {
  const tab = botTabs.includes(params.get("tab") || "")
    ? params.get("tab")!
    : "board";
  // The context filter is the Wakes and Runs tabs' (`?context=<key>`); the
  // server filters, so a quiet context is not cut off by the read limit.
  const context = params.get("context") || ALL_CONTEXTS;
  const filtered = tab === "wakes" || tab === "runs" ? context : ALL_CONTEXTS;
  const live = useLive<Detail>(
    async (signal) => {
      const path = `${base}/api/bots/${encodeURIComponent(name)}`;
      const n = BOT_READ_LIMIT;
      const only = filtered ? `&context=${encodeURIComponent(filtered)}` : "";
      const [bot, wakes, events, runs, activity, schedules, board, contexts] = await Promise.all([
        get<Bot>(path, signal),
        get<Wake[]>(`${path}/wakes?limit=${n}${only}`, signal),
        get<BotEvent[]>(`${path}/events?limit=${n}`, signal),
        get<BotRun[]>(`${base}/api/bot-runs?bot=${encodeURIComponent(name)}&limit=${n}${only}`, signal),
        get<Activity>(`${path}/activity?limit=${n}`, signal),
        get<BotSchedule[]>(`${path}/schedules`, signal),
        get<Board>(`${path}/board`, signal).catch(() => null),
        get<BotContext[]>(`${path}/contexts`, signal).catch(() => []),
      ]);
      return { bot, wakes, events, runs, activity, schedules, board, contexts, filtered };
    },
    `${base} ${name} ${filtered}`,
    ["bot", "bots", "activity", "chats", "tasks"],
  );
  const detail = live.value;
  const error = live.error;
  const d = detail?.bot.name === name ? detail : null;
  // Lists read for another filter are not shown as this one's.
  const stale = d !== null && d.filtered !== filtered;
  return (
    <ItemPane
      id="bot-detail"
      label="Bot detail"
      kind="Bot"
      badge={d && <Status bot={d.bot} />}
      title={name}
      onClose={onClose}
    >
      {error && (
        <Alert>Unable to load bot: {error}. Retrying on the next change.</Alert>
      )}
      {!d ? (
        !error && <Skeleton label="Loading bot…" lines={8} />
      ) : (
        <>
          <Facts
            items={[
              { label: "Labels", value: <Chips items={botLabels(d.bot)} /> },
              { label: "Runtime", value: d.bot.agent },
              { label: "Live run", value: d.bot.live_run ? `#${d.bot.live_run}` : "Idle" },
              { label: "Next wake", value: `${wakeTitle(d.bot)} · ${d.bot.queued} queued` },
              {
                label: "Session",
                value: d.bot.session_id
                  ? `${d.bot.session_agent} · ${d.bot.resume_count} resumes`
                  : "Fresh on next run",
              },
              { label: "Failures", value: d.bot.failures },
              { label: "Updated", value: when(d.bot.updated_at) },
            ]}
          />
          {tab !== "settings" && telegram !== undefined && (!telegram || telegram.state === "error") && (
            <SetupPrompt action={telegram ? "Fix in Settings" : "Connect Telegram"} onAction={() => onChange({ tab: "settings" })}>
              {telegram
                ? "Telegram stopped: the bot still works here and through the CLI."
                : "Not on Telegram: the bot works here and through the CLI; connect Telegram to chat with it from your phone."}
            </SetupPrompt>
          )}
          <Tabs
            tabs={botTabs}
            value={tab}
            onChange={(t) => onChange({ tab: t })}
          />
          {(tab === "wakes" || tab === "runs") && (
            <div className={styles.filters}>
              <Filter
                label="Context"
                aria-label="Context"
                value={context}
                onChange={(v) => onChange({ context: v || null })}
                options={contextOptions(d.contexts, [
                  ...(tab === "wakes" ? d.wakes : d.runs),
                  { context: context || undefined },
                ])}
              />
            </div>
          )}
          {tab === "board" ? (
            <BoardTab board={d.board} now={now} />
          ) : (tab === "wakes" || tab === "runs") && stale ? (
            <Skeleton label={`Loading ${tab}…`} lines={4} />
          ) : tab === "wakes" ? (
            <Wakes
              wakes={d.wakes}
              contexts={d.contexts}
              empty={context ? `No wakes in ${contextName(context, d.contexts)}` : "No wakes"}
            />
          ) : tab === "runs" ? (
            <RunList
              taskContext
              titles={new Map()}
              runs={d.runs.map((r) => asRun(r))}
              chips={new Map(d.runs.map((r) => [r.id, contextName(r.context, d.contexts)]))}
              empty={context ? `No runs in ${contextName(context, d.contexts)}` : undefined}
              now={now}
              onOpen={() => {}}
              onWatch={onWatch}
            />
          ) : tab === "events" ? (
            <Events events={d.events} />
          ) : tab === "stats" ? (
            <BotStats detail={d} params={params} now={now} onChange={onChange} />
          ) : tab === "settings" ? (
            <BotSettings
              base={base}
              bot={d.bot}
              now={now}
              onOpenRuntimes={() => onChange({ view: "settings", section: "runtimes", bot: null, task: null })}
            />
          ) : (
            <>
              <Tunnels base={base} owner={`bot:${d.bot.name}`} now={now} />
              <Schedules schedules={d.schedules} />
              <Profile bot={d.bot} events={d.events} />
            </>
          )}
        </>
      )}
    </ItemPane>
  );
}
function Schedules({ schedules }: { schedules: BotSchedule[] }) {
  if (!schedules.length) return null;
  return (
    <Panel aria-label="Schedules">
      <PanelHead label="Schedules" meta={`${schedules.length} · next fire time local`} />
      <Table>
        <thead>
          <tr>
            <Th>Name</Th>
            <Th>Next fire</Th>
            <Th className={styles.optional}>Cron</Th>
          </tr>
        </thead>
        <tbody>
          {schedules.map((s) => (
            <tr key={s.id} id={"schedule-" + s.name}>
              <Td>
                <Tag mono>{s.name}</Tag>
                <div className={`${styles.sub} ${styles.activity}`} title={s.objective}>
                  {s.objective}
                </div>
              </Td>
              <Td mono>{s.enabled ? when(s.next_at) : "Paused"}</Td>
              <Td mono className={styles.optional}>
                {s.cron} ({s.timezone})
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Panel>
  );
}
function Profile({ bot, events }: { bot: Bot; events: BotEvent[] }) {
  return (
    <>
      {(["identity", "conduct", "notes"] as const).map((field) => {
        const history = profileHistory(events, field);
        return (
          <PaneSection
            key={field}
            label={field}
            title={field[0].toUpperCase() + field.slice(1)}
          >
            {bot[field] ? (
              <Markdown compact body={bot[field]} />
            ) : (
              <p className={styles.note}>Empty</p>
            )}
            <details className={styles.history}>
              <summary>
                History ({history.length} edit{history.length === 1 ? "" : "s"})
              </summary>
              {history.map((e) => (
                <article key={e.id}>
                  <div className={styles.eventHead}>
                    <span className={styles.mono}>{when(e.at)}</span>
                    <Tag>{e.actor}</Tag>
                  </div>
                  <DiffBlock body={e.body} />
                </article>
              ))}
            </details>
          </PaneSection>
        );
      })}
    </>
  );
}
// `2d` once a line is a day old, as the Telegram pin shows it.
function lineAge(l: BoardLine, now: number) {
  const days = Math.floor((now / 1000 - l.since) / 86400);
  return l.since > 0 && days >= 1 ? `${days}d` : "";
}
// A goal line's status, next task and its two weekly budgets, drawn with the
// Goals page's meters rather than the Telegram pin's text cells.
function GoalLineBudget({ name, goal: g }: { name: string; goal: BoardGoal }) {
  const facts = [
    g.status,
    g.next_task !== null && `next: ${g.next_title ?? ""} #${g.next_task}`,
    g.needs_you > 0 && `${g.needs_you} need${g.needs_you === 1 ? "s" : ""} you`,
  ].filter(Boolean);
  return (
    <>
      <div className={styles.sub}>{facts.join(" · ")}</div>
      <div className={styles.boardBudget}>
        <BudgetBar
          name="Cost"
          meter={budgetMeter(g.cost_spent, g.cost_week, usd)}
          label={`${name} cost this week`}
        />
        <BudgetBar
          name="Attention"
          meter={budgetMeter(g.attention_spent, g.attention_week, String)}
          label={`${name} attention this week`}
        />
      </div>
    </>
  );
}
// The bot's board (crates/axe-core/src/board.rs): Decide, Review, Goals, the item
// sections and Done today, in that order, with no length limit. Read-only:
// the owner acts on it in Telegram. Every section shares one fixed column
// grid (text, link, age), so links and ages line up across sections.
export function BoardTab({ board, now }: { board: Board | null; now: number }) {
  if (!board) return <EmptyState>This server has no board</EmptyState>;
  const views = board.views
    .map(
      (v) =>
        `${v.channel} ${v.chat_id}${v.thread_id ? `/${v.thread_id}` : ""}: pin ${v.pin ? "on" : "off"}`,
    )
    .join(" · ");
  return (
    <>
      {!board.sections.length && <EmptyState>Nothing on the board</EmptyState>}
      {board.sections.map((s) => (
        <Panel key={s.key + s.title} aria-label={s.title}>
          <PanelHead
            label={s.title}
            meta={s.key === "decide" ? `${s.lines.length} to decide` : `${s.lines.length}`}
          />
          <Table className={styles.boardTable}>
            <colgroup>
              <col />
              <col className={styles.boardLinkCol} />
              <col className={styles.boardAgeCol} />
            </colgroup>
            <tbody>
              {s.lines.map((l, i) => (
                <tr key={l.kind + l.id} id={`board-${l.kind}-${l.id}`}>
                  <Td>
                    <span className={l.state === "done" ? styles.boardDone : undefined}>
                      {s.key === "decide" ? `${i + 1}. ` : ""}
                      {l.text}
                    </span>
                    {l.goal ? (
                      <GoalLineBudget name={l.text} goal={l.goal} />
                    ) : (
                      l.detail && <div className={`${styles.sub} ${styles.boardDetail}`}>{l.detail}</div>
                    )}
                  </Td>
                  <Td className={styles.boardLink}>
                    {l.link_label &&
                      (l.link ? (
                        <a href={l.link} target="_blank" rel="noreferrer" title={l.link_label}>
                          {l.link_label}
                        </a>
                      ) : (
                        <Tag mono>{l.link_label}</Tag>
                      ))}
                    {!l.link_label && l.ref?.startsWith("card:") && <Tag mono>Telegram</Tag>}
                  </Td>
                  <Td numeric className={styles.boardAge}>
                    {[l.overdue && "overdue", lineAge(l, now)].filter(Boolean).join(" · ")}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Panel>
      ))}
      <div className={styles.sub}>{views ? `Pinned in ${views}` : "Not pinned in any chat"}</div>
    </>
  );
}
function Wakes({
  wakes,
  contexts,
  empty,
}: {
  wakes: Wake[];
  contexts: BotContext[];
  empty: string;
}) {
  if (!wakes.length) return <EmptyState>{empty}</EmptyState>;
  return (
    <Panel aria-label="Wakes">
      <PanelHead
        label="Wakes"
        meta={`Newest due first · latest ${BOT_READ_LIMIT} · message text is not shown`}
      />
      <ol className={styles.wakes}>
        {wakes
          .slice()
          .reverse()
          .map((w) => (
            <WakeRow key={w.id} wake={w} contexts={contexts} />
          ))}
      </ol>
    </Panel>
  );
}
// One wake: kind, due time, context and delivery on top, then its summary,
// wrapped and clamped to three lines with Show more when it is longer.
function WakeRow({ wake: w, contexts }: { wake: Wake; contexts: BotContext[] }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const el = text.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // Measured while clamped; an open row keeps its Show less.
    const ro = new ResizeObserver(() => {
      if (el.dataset.open !== "true") setLong(el.scrollHeight > el.clientHeight + 1);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const from = w.actor.replace(/^bot:/, "");
  return (
    <li className={styles.wake} id={"wake-" + w.id} data-kind={w.kind}>
      <div className={styles.wakeHead}>
        <Tag mono>{wakeKind(w)}</Tag>
        <time className={styles.mono} dateTime={w.due_at}>
          {when(w.due_at)}
        </time>
        <Tag className={styles.contextChip}>{contextName(w.context, contexts)}</Tag>
        <span>from {from}</span>
        <span>
          {w.run_id ? `Run #${w.run_id}` : "Queued"}
          {w.delivered_via && ` · ${w.delivered_via}`}
          {w.redelivered && " · redelivered"}
        </span>
      </div>
      <p ref={text} className={styles.wakeText} data-open={open}>
        {wakeSummary(w)}
      </p>
      {(long || open) && (
        <Button
          variant="link"
          className={styles.wakeMore}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show more"}
        </Button>
      )}
    </li>
  );
}
function Events({ events }: { events: BotEvent[] }) {
  if (!events.length) return <EmptyState>No events</EmptyState>;
  return (
    <div>
      {events
        .slice()
        .reverse()
        .map((e) => (
          <article className={styles.event} key={e.id} data-kind={e.kind}>
            <div className={styles.eventHead}>
              <span className={styles.mono}>{when(e.at)}</span>
              <Tag>{e.actor}</Tag>
              <Tag mono>{e.kind}</Tag>
              {e.kind === "security_drop" && <Tag>Security</Tag>}
            </div>
            {e.body &&
              (/\n--- /.test(e.body) ? (
                <DiffBlock body={e.body} />
              ) : (
                <pre className={styles.body}>{e.body}</pre>
              ))}
          </article>
        ))}
    </div>
  );
}
function Kpi({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className={styles.kpi}>
      <div className={styles.kpiLabel}>{label}</div>
      <div className={styles.kpiValue}>{value}</div>
      <div className={styles.kpiDetail}>{detail}</div>
    </div>
  );
}
function BotStats({
  detail: d,
  params,
  now,
  onChange,
}: {
  detail: Detail;
  params: URLSearchParams;
  now: number;
  onChange: (patch: Record<string, string | null>) => void;
}) {
  const days = quickDays(params);
  // Recompute on data or range, not on the one-second clock.
  const today = startOfDay(now);
  const s = useMemo(() => {
    const range = dateRange(new URLSearchParams({ days }), today);
    return botStats(d, range, `bot:${d.bot.name}`);
  }, [d, days, today]);
  const labelEvery = s.days > 31 ? 14 : s.days > 10 ? 5 : 1;
  const dayLabel = (n: number) => localDate(n).slice(5);
  const r = s.runtime,
    l = s.latency,
    o = s.outcomes;
  const dur = (n: number | null) => (n === null ? "—" : formatDuration(n));
  return (
    <section className={styles.stack} aria-label="Bot stats">
      <div className={styles.filters}>
        <Filter
          label="Period"
          aria-label="Period"
          value={days}
          onChange={(v) => onChange({ days: v })}
          options={quickRangeOptions}
        />
        <p className={styles.note}>
          Local days ({timeZone()}) through today · each read is the latest {BOT_READ_LIMIT}{" "}
          records
          {s.truncated.length > 0 &&
            ` · ${s.truncated.join(", ")} hit the cap; older records may be missing`}
        </p>
      </div>
      <section className={styles.kpis} aria-label="Key figures">
        <Kpi
          label="Runs"
          value={String(s.runs.total)}
          detail={`${s.sessions.resumed} resumed · ${s.sessions.fresh} fresh · ${s.runs.live} live`}
        />
        <Kpi
          label="Runtime"
          value={r.mean === null ? "—" : `${formatDuration(r.mean)} ± ${formatDuration(r.sd!)}`}
          detail={`Mean ± SD · ${r.n} finished runs`}
        />
        <Kpi
          label="Reply latency"
          value={l.mean === null ? "—" : `${formatDuration(l.mean)} ± ${formatDuration(l.sd!)}`}
          detail={`Median ${dur(l.summary.median)} · ${l.n} replies · ${l.unanswered} unanswered`}
        />
        <Kpi
          label="Bot task actions"
          value={pct(s.taskActions.share)}
          detail={`${s.taskActions.bot} bot:${d.bot.name} · ${s.taskActions.human} human`}
        />
        <Kpi
          label="Failures"
          value={String(o.failure)}
          detail={`${o.stop} stops · ${o.ownerPauses + o.attention} pauses (${o.attention} automatic)`}
        />
      </section>
      <div className={styles.charts}>
        <Panel>
          <BarChart
            title="Runs per day"
            subtitle="Bot runs by local start date"
            groups={["Runs"]}
            labelEvery={labelEvery}
            buckets={s.runsPerDay.map((b) => ({
              label: dayLabel(b.start),
              counts: [b.count],
            }))}
          />
        </Panel>
        <Panel>
          <BarChart
            title="Task actions per day"
            subtitle="Task events on tasks the bot owns or that carry its labels, by the bot and by the owner"
            groups={[`bot:${d.bot.name}`, "human"]}
            labelEvery={labelEvery}
            buckets={s.taskActions.perDay.map((b) => ({
              label: dayLabel(b.start),
              counts: [b.bot, b.human],
            }))}
          />
        </Panel>
        <Panel>
          <TrendChart
            title="Runtime over time"
            subtitle={`Mean ±1 SD per ${r.weekly ? "week" : "day"} · log scale`}
            groups={["Runtime"]}
            series={[r.trend]}
            weekly={r.weekly}
            yLabel="Runtime (log scale)"
            xLabel="run start"
            log
            format={formatDuration}
            tick={compact}
            note={`${r.n} finished runs · ${s.runs.live} live excluded`}
          />
        </Panel>
        <Panel>
          <TrendChart
            title="Reply latency over time"
            subtitle={`Inbound message to first reply · mean ±1 SD per ${r.weekly ? "week" : "day"} · log scale`}
            groups={["Reply latency"]}
            series={[l.trend]}
            weekly={r.weekly}
            yLabel="Latency (log scale)"
            xLabel="message"
            log
            format={formatDuration}
            tick={compact}
            note={`${l.n} replies · ${l.unanswered} unanswered`}
          />
        </Panel>
        <Panel>
          <BarChart
            title="Wakes by kind"
            subtitle="Wakes created in the period"
            groups={["Wakes"]}
            buckets={Object.entries(s.wakesByKind).map(([kind, n]) => ({
              label: kind,
              counts: [n],
            }))}
          />
        </Panel>
      </div>
      <Panel aria-label="Delivery and outcomes">
        <PanelHead label="Delivery and outcomes" meta={`${s.days}-day window`} />
        <Table>
          <tbody>
            {(
              [
                ["Mid-run deliveries (hook)", s.deliveries.midRun],
                ["Prompt deliveries", s.deliveries.prompt],
                ["Follow-up runs", s.deliveries.followUpRuns],
                ["Undelivered wakes", s.deliveries.undelivered],
                ["Resumed runs", s.sessions.resumed],
                ["Fresh runs", s.sessions.fresh],
                ["Completed runs", o.ok],
                ["Failed runs", o.failure],
                ["Owner stops", o.stop],
                ["Runs ended by pause", o.pause],
                ["Node interruptions", o.interrupted],
                ["Owner pauses", o.ownerPauses],
                ["Automatic pauses (attention)", o.attention],
                ["Security drops", o.securityDrops],
              ] as const
            ).map(([label, n]) => (
              <tr key={label}>
                <Td>{label}</Td>
                <Td numeric zero={!n}>
                  {n}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Panel>
    </section>
  );
}
