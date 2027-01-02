// Generated from the Rust API types by crates/axe/tests/ts_bindings.rs.
// Do not edit; regenerate with
// AXE_BLESS=1 cargo test -p axe-os --features ts --test ts_bindings

export type ModelLimit = { model: string, utilization: number | null, resets_at: number | null, held: boolean, };

export type Task = { id: number, title: string, detail: string, 
/**
 * Stored state.
 */
state: string, agent: string | null, claimed_by: string | null, runs: number, created_at: string, updated_at: string, 
/**
 * Wake time: a pending task is not ready before it (UTC, `WAKE_FORMAT`).
 */
not_before: string | null, 
/**
 * Derived state users see: `blocked` for a stored hold and for a pending task
 * waiting on prerequisites; otherwise the stored state.
 */
status: string, 
/**
 * Derived: prerequisites that are not done yet.
 */
waiting_on: Array<number>, deps: Deps, 
/**
 * Who follows the task up: a bot (`bot:<name>`) or a person. The creator is
 * the actor of the `created` event.
 */
owner: string | null, 
/**
 * Repos the task works in, each a worktree in its run workspace. `None`
 * (tasks from before repos existed) is the same as none.
 */
repos: Array<string> | null, 
/**
 * Free-form labels: what the task is about (docs attached to
 * `label:<l>`, rules, subscriptions and filters match them).
 */
labels: Array<string>, 
/**
 * The node it was asked to run on before its first run (`--node`,
 * v60): one of its owner's allowed nodes.
 */
requested_node?: string, 
/**
 * The node its first run stamped (v60): it runs only there until
 * `axe task set --unpin-node --reset-session` (OD-2, OD-3).
 */
pinned_node?: string, 
/**
 * Derived: why it waits for its wake time, in the words of whoever set
 * it or, for the node's own retries, in plain English. Only while that
 * time is all it waits for ([`Task::waits_for_time`]). Plain text, in a
 * list only its start.
 */
wait_reason?: string, };

export type TaskSummary = { id: number, title: string, state: string, agent: string | null, claimed_by: string | null, runs: number, created_at: string, updated_at: string, not_before: string | null, status: string, waiting_on: Array<number>, deps: Deps, owner: string | null, repos: Array<string> | null, labels: Array<string>, 
/**
 * [`Task::requested_node`].
 */
requested_node?: string, 
/**
 * [`Task::pinned_node`].
 */
pinned_node?: string, 
/**
 * [`Task::wait_reason`].
 */
wait_reason?: string, };

export type TaskList = { cursor: number, full: boolean, tasks: Array<TaskSummary>, };

export type Deps = { 
/**
 * Prerequisites: tasks that must be done before this one can be claimed.
 */
blocked_by: Array<DepRef>, 
/**
 * Dependents: tasks waiting on this one.
 */
blocks: Array<DepRef>, };

export type DepRef = { id: number, title: string, state: string, status: string, };

export type Event = { id: number, task_id: number, at: string, actor: string, session: string | null, kind: string, from_value: string | null, to_value: string | null, body: string | null, };

export type Run = { id: number, task_id: number, agent: string, mode: string, session_id: string | null, claim: string, started_at: string, ended_at: string | null, exit_code: number | null, 
/**
 * Why the run ended: `exit`, `signal`, `drain`, `kill`,
 * `node_stopped`, `reconciled`, `spawn_failed` or `settled`
 * (`END_REASONS`); null while it runs or for a run that ended before
 * schema v55.
 */
end_reason: string | null, log_path: string, current_activity: string | null, last_activity_at: string | null, live: boolean, };

export type Bot = { id: number, name: string, 
/**
 * Derived: its first choice, the target of the first entry of its own
 * rule ([`crate::rule::bot_rule`]), else the default agent.
 * On a claimed run, the runtime it runs on.
 */
agent: string, identity: string, conduct: string, notes: string, 
/**
 * Always 0: a v0.16 CLI or node requires the field when it parses a bot.
 */
heartbeat_seconds: number, nudge_after_seconds: number, state: string, 
/**
 * Derived: the session of the context that ran last (each context
 * resumes its own, [`crate::bot_context`]).
 */
session_agent: string | null, session_id: string | null, resume_count: number, 
/**
 * Consecutive failed runs across its contexts; the bot pauses at
 * [`FAILURES_PAUSE`].
 */
failures: number, created_at: string, updated_at: string, 
/**
 * Runs of its contexts that may be live at once (default 3).
 */
max_concurrent_runs: number, 
/**
 * The notebook's revision: every write bumps it, and a write given an
 * older one is refused ([`set_notes`]).
 */
notes_rev: number, 
/**
 * The context a `background` run messages the owner in
 * (`telegram:<chat_id>`), if set.
 */
home_context?: string, 
/**
 * Derived: live runs, one per context at most.
 */
live_runs: number, 
/**
 * Repos the bot works in: each run gets a run folder with one worktree
 * per repo (`run_workspace.rs`). `None` (also an empty list): a run
 * folder with no repos.
 */
repos: Array<string> | null, 
/**
 * What the bot works on (`bots.labels`, in order): its runs get the
 * docs attached to `label:<l>` for each, an earlier label first
 * (`context::bot_scopes`).
 */
labels?: Array<string>, 
/**
 * The bot's retro card settings (`bots.retro`): the stored ones, else
 * the defaults.
 */
retro: RetroConfig, 
/**
 * The bot's session rotation settings ([`Rotation`]).
 */
rotation: Rotation, 
/**
 * Derived: the next different target in its own rule after
 * [`Bot::agent`] ([`crate::rule::first_targets`]). `None`: none.
 */
backup?: string, 
/**
 * Derived: the live run, if any.
 */
live_run: number | null, 
/**
 * Derived: earliest undelivered wake.
 */
next_wake: string | null, 
/**
 * Derived: undelivered wakes.
 */
queued: number, 
/**
 * Derived: end of the latest finished run.
 */
last_run_end: string | null, 
/**
 * Derived: paused by repeated failures (needs the owner).
 */
attention: boolean, 
/**
 * Derived: the name the bot's folders on the node host are keyed
 * by (run folder, logs, sealed form values): its first
 * name, so a rename keeps them and the agent session that lives in them.
 * `None` from servers that predate renames: the name.
 */
home: string | null, 
/**
 * Derived: archived ([`crate::bot_archive`]): hidden from lists, no
 * runs, schedules, services or Telegram until unarchived. Kept as the
 * latest `archive`/`unarchive` event, so it needs no column.
 */
archived: boolean, 
/**
 * Derived: when it was archived, while it is.
 */
archived_at: string | null, 
/**
 * The node it lives on (`bots.node`, `node_bind.rs`): `node:<id>`
 * (`node:default` only until the first node registers, `node:none`
 * after its node was force-removed). Only the human sets it. `None`
 * from servers before v45.
 */
node?: string, 
/**
 * Its owner-approved allowed nodes in order (`bot_nodes`, v60), the
 * first being [`Bot::node`].
 * Empty from servers before v60: [`Bot::node`] alone.
 */
allowed_nodes?: Array<string>, };

export type WakeHold = { 
/**
 * `None`: no end (out of credit, it waits for a check).
 */
until: string | null, 
/**
 * `runtime limited` or `runtime out of credit`.
 */
why: string, };

export type BotDetail = { wake_hold: WakeHold | null, id: number, name: string, 
/**
 * Derived: its first choice, the target of the first entry of its own
 * rule ([`crate::rule::bot_rule`]), else the default agent.
 * On a claimed run, the runtime it runs on.
 */
agent: string, identity: string, conduct: string, notes: string, 
/**
 * Always 0: a v0.16 CLI or node requires the field when it parses a bot.
 */
heartbeat_seconds: number, nudge_after_seconds: number, state: string, 
/**
 * Derived: the session of the context that ran last (each context
 * resumes its own, [`crate::bot_context`]).
 */
session_agent: string | null, session_id: string | null, resume_count: number, 
/**
 * Consecutive failed runs across its contexts; the bot pauses at
 * [`FAILURES_PAUSE`].
 */
failures: number, created_at: string, updated_at: string, 
/**
 * Runs of its contexts that may be live at once (default 3).
 */
max_concurrent_runs: number, 
/**
 * The notebook's revision: every write bumps it, and a write given an
 * older one is refused ([`set_notes`]).
 */
notes_rev: number, 
/**
 * The context a `background` run messages the owner in
 * (`telegram:<chat_id>`), if set.
 */
home_context?: string, 
/**
 * Derived: live runs, one per context at most.
 */
live_runs: number, 
/**
 * Repos the bot works in: each run gets a run folder with one worktree
 * per repo (`run_workspace.rs`). `None` (also an empty list): a run
 * folder with no repos.
 */
repos: Array<string> | null, 
/**
 * What the bot works on (`bots.labels`, in order): its runs get the
 * docs attached to `label:<l>` for each, an earlier label first
 * (`context::bot_scopes`).
 */
labels?: Array<string>, 
/**
 * The bot's retro card settings (`bots.retro`): the stored ones, else
 * the defaults.
 */
retro: RetroConfig, 
/**
 * The bot's session rotation settings ([`Rotation`]).
 */
rotation: Rotation, 
/**
 * Derived: the next different target in its own rule after
 * [`Bot::agent`] ([`crate::rule::first_targets`]). `None`: none.
 */
backup?: string, 
/**
 * Derived: the live run, if any.
 */
live_run: number | null, 
/**
 * Derived: earliest undelivered wake.
 */
next_wake: string | null, 
/**
 * Derived: undelivered wakes.
 */
queued: number, 
/**
 * Derived: end of the latest finished run.
 */
last_run_end: string | null, 
/**
 * Derived: paused by repeated failures (needs the owner).
 */
attention: boolean, 
/**
 * Derived: the name the bot's folders on the node host are keyed
 * by (run folder, logs, sealed form values): its first
 * name, so a rename keeps them and the agent session that lives in them.
 * `None` from servers that predate renames: the name.
 */
home: string | null, 
/**
 * Derived: archived ([`crate::bot_archive`]): hidden from lists, no
 * runs, schedules, services or Telegram until unarchived. Kept as the
 * latest `archive`/`unarchive` event, so it needs no column.
 */
archived: boolean, 
/**
 * Derived: when it was archived, while it is.
 */
archived_at: string | null, 
/**
 * The node it lives on (`bots.node`, `node_bind.rs`): `node:<id>`
 * (`node:default` only until the first node registers, `node:none`
 * after its node was force-removed). Only the human sets it. `None`
 * from servers before v45.
 */
node?: string, 
/**
 * Its owner-approved allowed nodes in order (`bot_nodes`, v60), the
 * first being [`Bot::node`].
 * Empty from servers before v60: [`Bot::node`] alone.
 */
allowed_nodes?: Array<string>, };

export type BotEdit = { identity?: string, conduct?: string, nudge_after?: string, 
/**
 * Replaces the repo list; an empty list clears it (no repos).
 */
repos?: Array<string>, 
/**
 * Labels to add (after the ones it has) and to remove ([`Bot::labels`]).
 */
add_labels?: Array<string>, remove_labels?: Array<string>, 
/**
 * The owner decision the change rests on (`msg #N`); recorded on its
 * event ([`crate::db::owner_ref`]).
 */
owner_ref?: string, 
/**
 * Switches the bot's runtime (an agent or runtime name the server has
 * checked can run bots). The session ends so the next run starts fresh
 * on it; notes, wakes and history stay. Refused during a live run.
 */
agent?: string, 
/**
 * Sets the bot's backup runtime ([`Bot::backup`]); `none` clears it.
 * The session is kept: a run goes to the backup only while the primary
 * is unhealthy.
 */
backup?: string, 
/**
 * Sets how many of its contexts may run at once
 * ([`Bot::max_concurrent_runs`]).
 */
max_concurrent_runs?: number, 
/**
 * Sets its home context ([`Bot::home_context`]); `none` clears it.
 */
home_context?: string, 
/**
 * Binds it to a node ([`Bot::node`]): a node id or `node:<id>`. The
 * human's alone.
 */
node?: string, 
/**
 * With [`Edit::node`]: stop its live runs to move it (else a move is
 * refused while it runs).
 */
stop?: boolean, 
/**
 * Nodes to add to its allowed nodes, in order, after the ones it has
 * (after [`Edit::node`] when both are given: `--node A --allow-node B`
 * is `[A, B]`). The owner's alone (OD-1).
 */
allow_nodes?: Array<string>, 
/**
 * Nodes to remove from its allowed nodes; one must stay.
 */
disallow_nodes?: Array<string>, 
/**
 * With [`Edit::node`]: the owner says that the node it leaves runs its
 * services no more, though that node is away
 * (`service::MayStillRun`).
 */
old_node_stopped?: boolean, };

export type BotArchiveChange = { bot: string, 
/**
 * The bot's state before archiving (`active` or `paused`); on
 * unarchive, the state it is in now.
 */
state: string, 
/**
 * The live run the node kills (archive only).
 */
live_run?: number, 
/**
 * Queued wakes cancelled (archive) or dropped as backlog (unarchive).
 */
wakes: number, 
/**
 * Schedules paused (archive) or resumed (unarchive).
 */
schedules: Array<string>, 
/**
 * Services started (unarchive) that an archive from before task 3390
 * stopped; an archive now refuses a bot with services.
 */
services: Array<string>, 
/**
 * The Telegram channel's state before it was disabled (archive), or
 * the state it is back in (unarchive); `None`: left alone.
 */
telegram?: string, 
/**
 * The bot the open work went to (archive `--transfer-to`).
 */
transfer_to?: string, 
/**
 * The open work given to `transfer_to`.
 */
transferred?: OpenWork, };

export type OpenWork = { 
/**
 * Tasks not done.
 */
tasks?: Array<number>, 
/**
 * Goals not done or dropped, by name.
 */
goals?: Array<string>, 
/**
 * Routines not archived, by id.
 */
routines?: Array<number>, 
/**
 * Services, by name.
 */
services?: Array<string>, 
/**
 * Open tunnels of its own (not a service's), by id.
 */
tunnels?: Array<string>, };

export type Channel = { id: number, bot: string, bot_id: number, kind: string, external_id: string | null, username: string | null, state: string, ops: boolean, options: ChannelOptions, chats: Array<number>, 
/**
 * The instance owner's identity of this kind is set.
 */
owner_paired: boolean, 
/**
 * The channel holds a sealed token.
 */
has_token: boolean, last_ok_at: string | null, last_error: string | null, created_at: string, updated_at: string, };

export type ChannelOptions = { 
/**
 * The thinking status line adds the woken run's current activity.
 */
thinking_activity: boolean, };

export type BotChannel = { running: boolean, pair_url?: string, expires_at?: string, id: number, bot: string, bot_id: number, kind: string, external_id: string | null, username: string | null, state: string, ops: boolean, options: ChannelOptions, chats: Array<number>, 
/**
 * The instance owner's identity of this kind is set.
 */
owner_paired: boolean, 
/**
 * The channel holds a sealed token.
 */
has_token: boolean, last_ok_at: string | null, last_error: string | null, created_at: string, updated_at: string, };

export type RetroConfig = { 
/**
 * Whether the card goes out.
 */
on: boolean, 
/**
 * The interval, in whole days (`7d`, 1d-28d). The card holds the asks
 * of the last interval.
 */
every: string, 
/**
 * The first slot: a UTC weekday and time (`mon 01:00`); slots repeat
 * every `every` from it.
 */
at: string, 
/**
 * The most asks on the card (1-1000).
 */
size: number, delivery: "telegram" | "desktop" | "both", };

export type Rotation = { 
/**
 * Context tokens at which a cleanly exited run retires its session;
 * `None`: [`SHRINK_CONTEXT_TOKENS`].
 */
shrink_at: number | null, };

export type Message = { id: number, kind: string, text: string, reply_to: number | null, 
/**
 * Text of the stored message `reply_to` points at, else the text
 * Telegram quoted for the reply (`flags.reply_quote`), when there is one.
 */
reply_text: string | null, edit_of: number | null, attachments: JsonValue, flags: JsonValue, at: string, 
/**
 * The `axe_chat` chat of a chat message (`messaging`); none for
 * Telegram.
 */
chat?: number, 
/**
 * A chat message's sender (`owner`, `bot:<name>`).
 */
sender?: string, 
/**
 * A chat message's typed refs (`task:3089`, `doc:PATH`; `refs`), named
 * on its wake line; none for Telegram.
 */
refs?: Array<string>, 
/**
 * The client interface that sent it, shown as `via <client>` on its
 * wake line: a chat message's `client` (`headless_cli`, ...), a
 * channel message's channel (`telegram`); none on chat rows from before
 * v48 and from servers before it.
 */
client?: string, 
/**
 * That client's build version (a chat message's `client_version`),
 * shown after it (`via axe_desktop_app 0.13.0`); none when it sent
 * none (Telegram, older clients).
 */
client_version?: string, 
/**
 * The root message of a chat message's thread when [`Message::chat`]
 * is a thread (`messaging::THREAD`): its wake line reads `in thread
 * <chat>`; none outside threads.
 */
thread_root?: number, };

export type Wake = { id: number, kind: string, body: string, due_at: string, created_at: string, actor: string, run_id: number | null, delivered_via: string | null, redelivered: boolean, message: Message | null, 
/**
 * The `use` list of the run that takes it (`axe bot wake --use`, or its
 * schedule's).
 */
use?: Array<string>, 
/**
 * The context it runs in (`bot_context`); none from servers before
 * contexts.
 */
context?: string, 
/**
 * The client interface an operator wake came from
 * (`axe_control_plane`, ...; [`WakeRequest::client`]); none when it
 * named none.
 */
client?: string, 
/**
 * That client's build version ([`WakeRequest::client_version`]); none
 * when it sent none.
 */
client_version?: string, };

export type BotRun = { id: number, bot: string, agent: string, mode: string, session_id: string | null, claim: string, started_at: string, ended_at: string | null, exit_code: number | null, stop_reason: string | null, log_path: string, current_activity: string | null, last_activity_at: string | null, live: boolean, dispatcher: string, 
/**
 * The context it ran in (`bot_context`); none from servers before
 * contexts.
 */
context?: string, };

export type BotContext = { id: number, context_key: string, channel: string, tg_chat_id: number | null, session_agent: string | null, session_id: string | null, resume_count: number, live_run: number | null, failures: number, last_run_at: string | null, 
/**
 * Derived: undelivered wakes.
 */
queued: number, 
/**
 * Derived: earliest undelivered wake.
 */
next_wake: string | null, 
/**
 * The bot's home context (`bots.home_context`).
 */
home: boolean, created_at: string, 
/**
 * Derived: its name for people ([`label`]), e.g. `Owner Telegram chat`,
 * `Background`, `Bot chat with hlab-admin`.
 */
label: string, 
/**
 * The node (`node:<id>`) of its stored session (v61); none before.
 */
session_node?: string, 
/**
 * Derived: the node of its latest run.
 */
last_node?: string, };

export type BotEvent = { id: number, at: string, actor: string, session: string | null, kind: string, body: string, };

export type MessageMeta = { id: number, direction: string, kind: string, reply_to: number | null, edit_of: number | null, attachments: number, at: string, };

export type TaskAction = { task_id: number, at: string, actor: string, kind: string, };

export type Activity = { messages: Array<MessageMeta>, task_actions: Array<TaskAction>, };

export type Board = { bot: string, sections: Array<BoardSection>, 
/**
 * Decide lines.
 */
decide: number, 
/**
 * Open items.
 */
open_items: number, 
/**
 * Done today counts from this time (epoch seconds).
 */
done_since: number, views: Array<BoardView>, };

export type BoardSection = { 
/**
 * `decide`, `review`, `goals`, `items` (Items and named item sections)
 * or `done`.
 */
key: string, title: string, lines: Array<BoardLine>, };

export type BoardLine = { 
/**
 * `goal` or `item`.
 */
kind: string, 
/**
 * Goal id or item id.
 */
id: number, 
/**
 * What the line says (plain text).
 */
text: string, 
/**
 * The item behind the line.
 */
item: number | null, 
/**
 * The task an item's ref names.
 */
task: number | null, 
/**
 * The item's ref, as written.
 */
ref: string | null, 
/**
 * Where the line links to, signed or built at render time.
 */
link: string | null, 
/**
 * What the link is: `task #12`, `goal`, `doc`, `file`, `link`.
 */
link_label: string | null, 
/**
 * When it started (epoch seconds).
 */
since: number, 
/**
 * `open` or `done`.
 */
state: string, 
/**
 * Past its `until`.
 */
overdue: boolean, 
/**
 * A goal's status and budget, one line.
 */
detail: string | null, 
/**
 * A goal line's status and weekly budgets as numbers, for views that
 * draw them (the web board's meters); `detail` is the text form.
 */
goal: BoardGoal | null, };

export type BoardGoal = { 
/**
 * `on track`, `at risk` or `off track`, else the goal's state.
 */
status: string, cost_spent: number, 
/**
 * The weekly cost limit (USD); none without one.
 */
cost_week: number | null, attention_spent: number, 
/**
 * The weekly attention limit; none without one.
 */
attention_week: number | null, 
/**
 * The open linked task to work next.
 */
next_task: number | null, next_title: string | null, 
/**
 * Escalated linked tasks.
 */
needs_you: number, };

export type BoardItem = { id: number, 
/**
 * Its own words.
 */
text: string, 
/**
 * `task:N`, `goal:N`, `card:N` (a local message id), `doc:<path>`,
 * `blob:<sha256>` or an `http(s)://` URL.
 */
ref: string | null, 
/**
 * Empty: Items; `Decide`, `Review` (a parked decision) or a named
 * section.
 */
section: string, 
/**
 * What a parked decision came from: `card:N` or `task:N` ([`park`]).
 */
source: string | null, 
/**
 * `open`, `done` or `dropped`.
 */
state: string, pos: number | null, 
/**
 * Shown as overdue after this time (RFC3339); never removed by it.
 */
until: string | null, created_at: string, updated_at: string, closed_at: string | null, };

export type BoardView = { id: number, channel: string, chat_id: number, 
/**
 * 0: the chat itself, not a topic.
 */
thread_id: number, 
/**
 * The board is pinned in this chat; off, it does not appear there.
 */
pin: boolean, 
/**
 * When a changed board is posted again as a new pin (cron, in the bot's
 * timezone); `None` edits in place only.
 */
repost: string | null, created_at: string, updated_at: string, };

export type BotSchedule = { id: number, name: string, cron: string, timezone: string, objective: string, enabled: boolean, next_at: string, last_fired_at: string | null, created_at: string, updated_at: string, 
/**
 * The goal each firing is labeled with (`[goal NAME]`).
 */
goal: string | null, 
/**
 * The `use` list each firing's wake carries (`bot::next_wake_uses`).
 */
use?: Array<string>, 
/**
 * The context each firing runs in (`bot_context`; none: `background`).
 */
context?: string, };

export type Goal = { id: number, name: string, state: string, 
/**
 * Who owns it (`bot:<name>`; `human` on goals from before task 3390):
 * only the owner or the human
 * changes its intent, state and budget; linked bots record progress.
 * Empty from servers before v42.
 */
owner?: string, intent: string, deadline: string | null, budget_cost_week: number | null, budget_attention_week: number | null, created_at: string, updated_at: string, 
/**
 * What the goal is about (`goals.labels`, in order). Empty from servers
 * that predate goal labels.
 */
labels?: Array<string>, 
/**
 * Attached bot names.
 */
bots: Array<string>, 
/**
 * Spend over the last 7 days against the weekly budgets; set by `list`
 * and `detail` only.
 */
budget?: Budget, 
/**
 * Set when the goal is idle ([`idle_since`]): since when it has had no
 * next action (RFC3339); set by `list` and `detail` only.
 */
idle_since?: string, };

export type Budget = { cost_week: number | null, 
/**
 * Estimated USD of the runs attributed to the goal.
 */
cost_spent: number, attention_week: number | null, 
/**
 * Escalation episodes and approvals on linked tasks: one unit each,
 * except episodes the owner rated wasted ([`attention`]). Goal setup
 * (propose, edit, activate) is not counted.
 */
attention_spent: number, 
/**
 * Bot runs whose wakes mix this goal with other work; not in `cost_spent`.
 */
unattributed_runs: number, 
/**
 * Attributed runs with unknown usage; not in `cost_spent`.
 */
unknown_runs: number, 
/**
 * Cost of linked task runs.
 */
cost_tasks: number, 
/**
 * Cost of goal-tagged bot runs, per bot.
 */
cost_bots: { [key in string]: number }, window: BudgetWindow, };

export type BudgetWindow = { since: string, until: string, days: number, };

export type GoalEvent = { id: number, at: string, actor: string, session: string | null, kind: string, task_id: number | null, owner_ref: string | null, body: string, };

export type GoalTask = { id: number, state: string, title: string, };

export type GoalDetail = { tasks: Array<GoalTask>, trajectory: Array<GoalEvent>, 
/**
 * The next goal-tagged wake ([`next_wake`]).
 */
next_wake: string | null, id: number, name: string, state: string, 
/**
 * Who owns it (`bot:<name>`; `human` on goals from before task 3390):
 * only the owner or the human
 * changes its intent, state and budget; linked bots record progress.
 * Empty from servers before v42.
 */
owner?: string, intent: string, deadline: string | null, budget_cost_week: number | null, budget_attention_week: number | null, created_at: string, updated_at: string, 
/**
 * What the goal is about (`goals.labels`, in order). Empty from servers
 * that predate goal labels.
 */
labels?: Array<string>, 
/**
 * Attached bot names.
 */
bots: Array<string>, 
/**
 * Spend over the last 7 days against the weekly budgets; set by `list`
 * and `detail` only.
 */
budget?: Budget, 
/**
 * Set when the goal is idle ([`idle_since`]): since when it has had no
 * next action (RFC3339); set by `list` and `detail` only.
 */
idle_since?: string, };

export type Service = { 
/**
 * The owning bot; empty when no bot owns it.
 */
bot: string, 
/**
 * The owning bot's folder key (`Bot::home`): where its run folder is;
 * empty when no bot owns it.
 */
home: string, 
/**
 * The owner of a service no bot owns (`human` or another person); not
 * set when a bot owns it (see `bot`) or nobody does. [`Self::owner`]
 * reads both. Not sent for a bot's service, so a node from before
 * service owners still reads it.
 */
owner?: string, 
/**
 * Unique on the server.
 */
name: string, enabled: boolean, 
/**
 * Empty (`state` "") until a node reported it.
 */
status: ServiceStatus, created_at: string, updated_at: string, 
/**
 * The id of its tunnel ([`NewService::tunnel`]), kept while the tunnel
 * is declared so its address stays the same.
 */
tunnel_id?: string, 
/**
 * Its tunnel's address, set by the server while tunnels are on: the
 * node gives it to the process as `AXE_TUNNEL_URL`.
 */
tunnel_url?: string, 
/**
 * What the service is about (`services.labels`, in order); `service
 * set --label/--unlabel` changes them. Not sent when empty, so a node
 * from before service labels still reads an unlabelled service.
 */
labels?: Array<string>, 
/**
 * The node it runs on (`services.node`, v60, NOT NULL since v62;
 * `service set --node`): one of its owner bot's allowed nodes, stamped
 * when it is declared (the bot's first when it names none). Services
 * never float between nodes ([`node_of`]). Never sent to a node
 * ([`sync`]), so one from before v60 still reads it.
 */
node?: string, 
/**
 * The fence of the lease the node runs it under (store doc ST-2 B),
 * in a node's declarations only ([`sync`]): set for a node that runs
 * services under leases and a bot allowed on several nodes. The node
 * names it when it mints the service's token and reports it, and
 * stops the service when it cannot reach the server for the self-fence
 * time. Never sent to a node that did not ask for leases.
 */
fence?: number, 
/**
 * Why its node does not start it yet: the node it was on may still run
 * it. Never sent to a node ([`sync`]).
 */
waiting?: string, 
/**
 * The node that is not connected and may still run it: a move to another
 * one is refused ([`MayStillRun`]). Never sent to a node.
 */
may_still_run?: string, 
/**
 * A shell command (`sh -c`).
 */
command: string, 
/**
 * Where it runs: absolute, or relative to its default folder (the
 * owning bot's run folder).
 */
cwd?: string, env?: { [key in string]: string }, 
/**
 * `never` for a scheduled service.
 */
restart: string, 
/**
 * Set: a scheduled service, run at these times instead of kept running.
 */
schedule?: ServiceSchedule, 
/**
 * Set: a long-running service's tunnel to this port on the node's
 * loopback, named `<bot>-<service>`, open while the service is on, with
 * one id for the service's life; the service gets its address in
 * `AXE_TUNNEL_URL`.
 */
tunnel?: number, 
/**
 * Opt-in API access: the node gives the process `AXE_TOKEN`, a token
 * that acts as its owner bot (only a bot's service takes one), minted
 * at each start and revoked when the service stops, is removed, opts
 * out or changes owner. Off: no API token at all (store doc
 * harvis/docs/decisions/axe-principal-isolation.md §3.5). Not sent
 * when off, so a node from before it still reads the service.
 */
api_token?: boolean, 
/**
 * Its tunnel is public: anyone with the address reaches it, with no
 * axe sign-in (`crate::tunnel::PUBLIC`). Changing it gives the service
 * a new tunnel, with a new address. Not sent when off (private), so a
 * node from before it still reads the service.
 */
tunnel_public?: boolean, };

export type ServiceStatus = { 
/**
 * `starting`, `running`, `backoff` (waiting to restart), `stopping`,
 * `stopped` or `exited` (done, not restarted by its policy); a scheduled
 * service is `scheduled` between runs.
 */
state: string, pid?: number, 
/**
 * When the current (or last) process started: a scheduled service's
 * last run.
 */
started_at?: string, 
/**
 * Restarts since the node started the service.
 */
restarts: number, 
/**
 * Failures since the node started the service: unsuccessful exits
 * it did not ask for, and starts that failed.
 */
failures: number, 
/**
 * How the last process ended: `exit N` or `signal N`, or for a
 * scheduled run past its timeout `timeout after Ns (signal N)`.
 */
last_exit?: string, 
/**
 * When the next restart is due, in `backoff`.
 */
next_start_at?: string, 
/**
 * Since when it has been crash looping, if it is.
 */
crash_loop_since?: string, 
/**
 * Why it could not start, if it could not.
 */
error?: string, 
/**
 * A scheduled service: when its last run ended.
 */
finished_at?: string, 
/**
 * A scheduled service: when it runs next.
 */
next_run_at?: string, 
/**
 * The log file on the node's machine.
 */
log?: string, 
/**
 * The node that reported it, and when.
 */
dispatcher?: string, reported_at?: string, };

export type ServiceSchedule = { cron: string, timezone: string, 
/**
 * A run still going this long is stopped (SIGTERM, then SIGKILL after
 * the node's stop grace) and counts as failed.
 */
timeout_seconds: number, 
/**
 * One run at node start when a run time passed while it was down.
 */
catch_up: boolean, };

export type Tunnel = { id: string, name: string | null, 
/**
 * `bot:<name>` or `task:<N>`: what it belongs to and closes with.
 */
owner: string, 
/**
 * The node that binds the target: the one connected when it was added.
 */
node: string | null, 
/**
 * `http://<host>:<port>` on the node.
 */
target: string, 
/**
 * `target` (the app sees the target's host) or `preserve`.
 */
host_header: string, expires_at: string, created_by: string, created_at: string, closed_at: string | null, 
/**
 * `open`, `closed` or `expired`.
 */
state: string, 
/**
 * Bytes from browsers to the app, over the tunnel's life.
 */
bytes_in: number, 
/**
 * Bytes from the app to browsers, over the tunnel's life.
 */
bytes_out: number, 
/**
 * `private` or `public` ([`VISIBILITIES`]).
 */
visibility: string, };

export type TunnelAccess = { 
/**
 * Requests (and WebSockets) since the window's start, among the kept
 * access log lines.
 */
requests: number, 
/**
 * The latest request, if any is kept.
 */
last_at?: string, last_status?: number, };

export type TunnelRequest = { at: string, method: string, path: string, status: number, bytes_in: number, bytes_out: number, duration_ms: number, 
/**
 * How the browser got in: `owner` (the portal hand-off), or `public`
 * (a public tunnel: no sign-in).
 */
who: string, client_ip: string, websocket: boolean, };

export type TunnelStats = { range: string, step_seconds: number, 
/**
 * Points cover `[from, to)`, server time, one per step with zeros
 * where nothing happened.
 */
from: number, to: number, now: number, points: Array<TunnelStatsPoint>, 
/**
 * Up to [`STATS_TOP`] tunnels with the most bytes in the range, most
 * first.
 */
tunnels: Array<TunnelStatsTunnel>, 
/**
 * Requests and bytes are complete from this time on: a tunnel keeps
 * its latest [`REQUESTS_KEPT`] lines, so one that dropped older lines
 * inside the range undercounts before it. `None`: complete.
 */
complete_since: number | null, requests_kept: number, };

export type TunnelStatsPoint = { t: number, 
/**
 * The most tunnels open at once in the step.
 */
open: number, 
/**
 * Tunnel-seconds open in the step up to `now`: over the step's elapsed
 * seconds, the average open (the Node view's running chart).
 */
open_seconds: number, 
/**
 * Requests (a WebSocket counts once, at its start) begun in the step.
 */
requests: number, 
/**
 * Bytes from browsers to apps of those requests.
 */
bytes_in: number, 
/**
 * Bytes from apps to browsers of those requests.
 */
bytes_out: number, };

export type TunnelStatsTunnel = { id: string, name: string | null, requests: Array<number>, bytes_in: Array<number>, bytes_out: Array<number>, };

export type ApiToken = { id: number, principal: string, kind: string, label: string | null, role_override: string | null, run_id: number | null, context_id: string | null, expires_at: string | null, last_used_at: string | null, revoked_at: string | null, created_at: string, 
/**
 * The node a node key speaks for and a run token's run runs on
 * (`node:<id>`, `node_bind.rs`); none for any other token.
 */
node?: string, };

export type PairingCode = { id: number, code: string, expires_at: string | null, server: string | null, 
/**
 * Opens the app connected; none without a server address.
 */
link: string | null, };

export type KeyPerm = { perm: string, resource: string, };

export type KeyAccess = { token: number, 
/**
 * `owner` (the owner, no override: everything), `principal` (its
 * principal's grants, no override) or `narrowed` (an override role).
 */
mode: string, principal: string, 
/**
 * The override role, for `narrowed`.
 */
role: string | null, 
/**
 * Every permission it holds, in [`PERMS`] order: on `*`, then on
 * each bot where it holds one it lacks on `*` (`bot.self` on `*`
 * reaches only its own bot, [`effective_perm`]).
 */
perms: Array<KeyPerm>, 
/**
 * What its principal holds that the override takes away (empty unless
 * `narrowed`).
 */
removed: Array<KeyPerm>, };

export type Chat = { id: number, title: string, 
/**
 * `direct`, `thread` (or `group`, before v52).
 */
kind: string, created_by: string, policy: Policy, archived_at: string | null, created_at: string, updated_at: string, 
/**
 * Current members (left ones are not listed).
 */
members: Array<Member>, 
/**
 * Derived: the newest message id.
 */
last_message: number | null, 
/**
 * Derived: messages newer than the caller's read cursor.
 */
unread: number, 
/**
 * Derived (§10): `working` (a bot member's run in this chat is live),
 * `queued` (a bot member has an undelivered wake here), `archived` or
 * `idle`.
 */
status: string, 
/**
 * A thread's chat.
 */
parent_chat_id: number | null, 
/**
 * A thread's root: the message of its parent it is about.
 */
root_message_id: number | null, 
/**
 * Derived for `direct` chats: counts of non-archived, non-empty child threads.
 */
thread_summary?: ChatThreadSummary | null, };

export type ChatThreadSummary = { total: number, unread: number, working: number, };

export type Member = { principal: string, 
/**
 * `owner`, `member` or `observer`.
 */
role: string, joined_at: string, left_at: string | null, 
/**
 * The newest message id this member has read.
 */
read_seq: number, };

export type Policy = { 
/**
 * `all` or `mention`.
 */
bot_wake: string, 
/**
 * A thread still carries its default title (cut from its root
 * message): a bot woken there is asked to name it. Any explicit title
 * (on create or with `set`) clears it.
 */
title_auto?: boolean, };

export type ChatMessage = { 
/**
 * Global and monotonic: the sync cursor (`after=`).
 */
id: number, chat_id: number, sender: string, kind: string, text: string, refs: unknown, attachments: unknown, reply_to: number | null, edit_of: number | null, cause: number | null, hops: number, flags: unknown, at: string, 
/**
 * The client interface that sent it (`headless_cli`, `telegram`,
 * `axe_desktop_app`, ...; [`Post::client`]); empty on rows from before
 * v48.
 */
client: string, 
/**
 * The build version of that client ([`Post::client_version`]); empty
 * when it sent none (Telegram, older clients, rows from before v57).
 * Optional on the wire: servers before v57 send none.
 */
client_version?: string, 
/**
 * The thread off this message, if any (reads of its chat only).
 */
thread?: ThreadSummary, };

export type ThreadSummary = { chat_id: number, reply_count: number, last_at: string | null, 
/**
 * Replies newer than the caller's read cursor in the thread.
 */
unread: number, };

export type ChatMatch = { id: number, 
/**
 * How often the text is in it.
 */
count: number, };

export type ChatFound = { 
/**
 * Newest first.
 */
matches: Array<ChatMatch>, 
/**
 * Older messages were not read yet: `before` for the next page.
 */
next: number | null, };

export type ServerVersion = { 
/**
 * What `axe --version` prints: the crate version, plus the short commit
 * when the build knew it (`build.rs`). Same as `build.version`.
 */
version: string, 
/**
 * The whole commit the binary was built from, when known. Same as
 * `build.commit`.
 */
commit: string | null, 
/**
 * The build, with the release a node fetches it as.
 */
build?: ServerBuild, 
/**
 * The newest protocol level the server serves ([`PROTOCOL`]).
 */
protocol: number, 
/**
 * The oldest level it serves ([`MIN_PROTOCOL`]).
 */
min_protocol: number, 
/**
 * The oldest level of a node it gives work to ([`MIN_NODE_PROTOCOL`]);
 * 0 from a server that has no separate one.
 */
min_node_protocol?: number, 
/**
 * Optional features ([`CAPABILITIES`]) and `max_blob_bytes:<n>`;
 * empty from a server before protocol 2.
 */
capabilities: Array<string>, 
/**
 * The largest blob the server takes (`POST /api/blobs`), when known.
 */
max_blob_bytes?: number, 
/**
 * The Axe Desktop releases this server works with ([`desktop_compat`]);
 * absent from a `sha-<commit>` build and from servers before it, which
 * a client reads as unbounded.
 */
desktop_compat?: DesktopCompat, 
/**
 * The Axe Mobile releases this server works with ([`mobile_compat`]);
 * absent from a `sha-<commit>` build and from servers before it, which
 * a client reads as unbounded.
 */
mobile_compat?: DesktopCompat, };

export type ServerBuild = { 
/**
 * What `axe --version` prints.
 */
version: string, 
/**
 * The whole commit the binary was built from, when known.
 */
commit: string | null, 
/**
 * What this build is published as: `v<tag>` for a release build (its
 * GitHub release), else `sha-<commit>` (the image
 * `ghcr.io/popodidi/axe:sha-<commit>`; `build.rs`).
 */
artifact: string, };

export type DesktopCompat = { 
/**
 * The oldest compatible Desktop version.
 */
min: string, 
/**
 * The first Desktop version past the range.
 */
max: string, 
/**
 * The Desktop version to offer: the server's own.
 */
recommended: string, };

export type NodeSeries = { 
/**
 * The node the series is of (`?node=`, else the primary node).
 */
node: string, range: string, 
/**
 * `raw` or `rollup`.
 */
source: string, step_seconds: number, 
/**
 * Points cover `[from, to)`, server time.
 */
from: number, to: number, now: number, sample_seconds: number, points: Array<NodePoint>, 
/**
 * The newest sample, whatever the range.
 */
current: NodeSample | null, 
/**
 * This server's `axe --version` string.
 */
server_version: string, };

export type NodePoint = { t: number, 
/**
 * Raw samples behind the point.
 */
n: number, cpu_avg: number | null, cpu_max: number | null, mem_used_avg: number | null, mem_used_max: number | null, mem_total: number | null, load1_avg: number | null, load1_max: number | null, disk_free_min: number | null, task_avg: number, task_max: number, bot_avg: number, bot_max: number, service_avg: number, service_max: number, scheduled_avg: number, scheduled_max: number, 
/**
 * Network bytes per second received (average and peak sample) and
 * sent; null where no sample had them.
 */
net_rx_avg: number | null, net_rx_max: number | null, net_tx_avg: number | null, net_tx_max: number | null, };

export type NodeSample = { at: number, 
/**
 * Busy CPU percent of `cpu_cores` since the previous sample; null on
 * the first.
 */
cpu_percent: number | null, 
/**
 * CPU capacity in cores: a cgroup CPU limit or `AXE_NODE_CPU_CORES`,
 * the tighter, else the host's online CPUs. Null from an older node.
 */
cpu_cores: number | null, 
/**
 * Cores in use since the previous sample; null on the first.
 */
cpu_used_cores: number | null, mem_used_bytes: number | null, mem_total_bytes: number | null, load1: number | null, load5: number | null, load15: number | null, 
/**
 * Free and total bytes of the run workspaces' filesystem (`disk_path`).
 */
disk_free_bytes: number | null, disk_total_bytes: number | null, disk_path: string, runs: NodeRuns, 
/**
 * The node binary's `axe --version` string, e.g. `0.5.4 (5437bf3602b8)`.
 */
node_version: string | null, 
/**
 * `axe --version` of the CLI on the node host; null when not found.
 */
cli_version: string | null, 
/**
 * Bytes per second received on the default route's interfaces since
 * the previous sample; null on the first and from an older node.
 */
net_rx_bytes_per_second: number | null, 
/**
 * Bytes per second sent, as `net_rx_bytes_per_second`.
 */
net_tx_bytes_per_second: number | null, };

export type NodeRuns = { 
/**
 * Task runs (agent sessions and routine pre-checks) per task owner
 * (`unowned` for none; nodes before owner admission: per project).
 */
task: { [key in string]: number }, 
/**
 * Bot runs per bot.
 */
bot: { [key in string]: number }, 
/**
 * Long-running services with a live process, per owning bot.
 */
service: { [key in string]: number }, 
/**
 * Scheduled (cron) service runs in progress, per owning bot.
 */
scheduled: { [key in string]: number }, };

export type Node = { 
/**
 * The node id (`node:<name>` is its principal).
 */
name: string, state: string, created_at: string, last_seen_at: string | null, 
/**
 * Its lease (`dispatcher` row) is live: it heartbeated in the last 60 s.
 */
leased: boolean, 
/**
 * Bots bound to it, not archived.
 */
bots: Array<string>, 
/**
 * Archived bots still bound to it.
 */
archived_bots: Array<string>, 
/**
 * Task runs and bot runs it holds open.
 */
live_runs: number, live_bot_runs: number, 
/**
 * Services it runs: its bots'.
 */
services: Array<string>, 
/**
 * Open tunnels bound to it.
 */
tunnels: number, 
/**
 * Live API keys bound to it.
 */
keys: number, 
/**
 * What it said of itself at its last register (v53): its build
 * (`version::build()`), protocol level, OS and CPU architecture.
 */
last_build: ServerBuild | null, last_protocol: number | null, os: string | null, arch: string | null, 
/**
 * The owner's labels (`gpu`, `lan`): informational.
 */
labels: Array<string>, 
/**
 * Its pinned Ed25519 public key (base64url), when it joined with one
 * (`axe node join`); `None`: a legacy key node.
 */
pubkey: string | null, machine_id: string | null, 
/**
 * The highest reconnect epoch it proved.
 */
reconnect_epoch: number, removed_at: string | null, 
/**
 * Its drain stops its services too (`axe node drain --stop-services`).
 */
stop_services: boolean, 
/**
 * Its speech-to-text model (v56); `None`: the built-in default.
 */
stt_model: string | null, };

export type NodeDetail = { 
/**
 * Its control link is up.
 */
connected: boolean, principal: string, 
/**
 * Its build and protocol level, as it last said them.
 */
build: ServerBuild | null, protocol: number | null, 
/**
 * What it said when it registered with this server run; absent until
 * then, as the next two are.
 */
registered_at?: number | null, host?: string | null, 
/**
 * The oldest level it is served at: below it, it is paused.
 */
min_protocol?: number, 
/**
 * The tcp and shell sessions it takes; null from an older node.
 */
sessions: JsonValue, 
/**
 * Its speech-to-text setting and models (`axe stt list --json`).
 */
stt: JsonValue, 
/**
 * The node id (`node:<name>` is its principal).
 */
name: string, state: string, created_at: string, last_seen_at: string | null, 
/**
 * Its lease (`dispatcher` row) is live: it heartbeated in the last 60 s.
 */
leased: boolean, 
/**
 * Bots bound to it, not archived.
 */
bots: Array<string>, 
/**
 * Archived bots still bound to it.
 */
archived_bots: Array<string>, 
/**
 * Task runs and bot runs it holds open.
 */
live_runs: number, live_bot_runs: number, 
/**
 * Services it runs: its bots'.
 */
services: Array<string>, 
/**
 * Open tunnels bound to it.
 */
tunnels: number, 
/**
 * Live API keys bound to it.
 */
keys: number, 
/**
 * What it said of itself at its last register (v53): its build
 * (`version::build()`), protocol level, OS and CPU architecture.
 */
last_build: ServerBuild | null, last_protocol: number | null, os: string | null, arch: string | null, 
/**
 * The owner's labels (`gpu`, `lan`): informational.
 */
labels: Array<string>, 
/**
 * Its pinned Ed25519 public key (base64url), when it joined with one
 * (`axe node join`); `None`: a legacy key node.
 */
pubkey: string | null, machine_id: string | null, 
/**
 * The highest reconnect epoch it proved.
 */
reconnect_epoch: number, removed_at: string | null, 
/**
 * Its drain stops its services too (`axe node drain --stop-services`).
 */
stop_services: boolean, 
/**
 * Its speech-to-text model (v56); `None`: the built-in default.
 */
stt_model: string | null, };

export type NodeLogs = { node: string, lines: Array<string>, };

export type NodeJoinCode = { code: string, 
/**
 * Unix seconds.
 */
expires_at: number, 
/**
 * The name the node gets, when one was asked for.
 */
name: string | null, server: string | null, 
/**
 * What to run on the new computer.
 */
command: string, };

export type NodeKey = { node: string, token: number, secret: string, 
/**
 * The keys that stop working after `grace_seconds`.
 */
old_tokens: Array<number>, grace_seconds: number, server: string | null, };

export type BotMove = { bot: string, 
/**
 * The runtimes its rules name.
 */
runtimes: Array<string>, 
/**
 * Those the target node lacks.
 */
missing: Array<string>, live_run: number | null, 
/**
 * Its services that the node it leaves may still run, as that node is
 * not connected: each could run twice after the move.
 */
may_still_run?: Array<string>, ok: boolean, problems: Array<string>, };

export type NodeMigration = { from: string, to: string, dry_run: boolean, bots: Array<BotMove>, 
/**
 * Empty on a dry run.
 */
moved: Array<string>, };

export type NodeRemoved = { name: string, revoked_keys: Array<number>, closed_tunnels: number, 
/**
 * Bots paused and unbound (`--force`).
 */
paused_bots: Array<string>, 
/**
 * Archived bots unbound.
 */
unbound_bots: Array<string>, reconciled: boolean, };

export type NodeRemoval = { closed_forms: Array<string>, name: string, revoked_keys: Array<number>, closed_tunnels: number, 
/**
 * Bots paused and unbound (`--force`).
 */
paused_bots: Array<string>, 
/**
 * Archived bots unbound.
 */
unbound_bots: Array<string>, reconciled: boolean, };

export type RuleMatch = { workload?: string, 
/**
 * One of the task's (or bot's) repos.
 */
repo?: string, goal?: string, 
/**
 * One of the task's (or bot's) labels.
 */
label?: string, 
/**
 * A bot's runs. Only rules with `bot` or `channel` set apply to bots.
 */
bot?: string, owner?: string, 
/**
 * The channel of a bot run's context, one of [`CHANNELS`]. With no
 * `bot`, every bot's runs there.
 */
channel?: string, };

export type RuleUse = { 
/**
 * The node of a tuple entry (its id, as `axe node list` shows it);
 * `None`: every allowed node. Never sent to a node: the server
 * projects a list onto the asking node first
 * ([`crate::runtime_config::Layers::of_task_on`]).
 */
node?: string, 
/**
 * A harness or, on a stored rule, an exact runtime name (or the agent
 * template a runtime runs, `claude`). Keep the wire key: older nodes
 * skip a name they do not serve.
 */
harness: string, model?: string, effort?: string, };

export type NewRule = { match: RuleMatch, use: Array<RuleUse>, priority?: number, };

export type Rule = { id: number, match: RuleMatch, use: Array<RuleUse>, priority: number, created_at: string, 
/**
 * The bot whose rule it is (`bot:<name>`); none: the human owner's.
 */
owner?: string, };

export type PinSize = "small" | "2x1" | "2x2" | "wide" | "large";

export type Pin = { 
/**
 * `widget:axe.<name>` (built in), `widget:<id>` (from the store) or
 * `doc:<path>`.
 */
item: string, size: PinSize, };

export type PinList = { pins: Array<Pin>, };

export type SearchKind = "bot" | "task" | "doc" | "blob";

export type SearchItem = { ref: string, kind: SearchKind, id: string, title: string, subtitle: string, path_or_id: string, owner: string, archived: boolean, updated_at: string, };

export type FacetStatus = "ok" | "denied" | "truncated" | "stale" | "error";

export type SearchFacet = { status: FacetStatus, has_more: boolean, next_cursor: string | null, hint: string | null, };

export type SearchResponse = { q: string, items: Array<SearchItem>, facets: { [key in string]: SearchFacet }, next_cursor: string | null, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;
