# axe: Bots

Design approved 2026-11-07. This page records why bots are shaped the way they
are; the code is the reference for exact behavior (`axe bot --help`,
`crates/axe-core/src/bot.rs`, `dispatch/bots.rs`, `telegram.rs`).

## Context

Tasks run well in axe, but nothing proactive owns the portfolio between
tasks: the owner (the human operating axe) did intake, unblocking and
follow-ups by hand. A **bot** fills that gap. It is a primitive separate from
tasks:

- a persistent identity with labels (what it works on) and its own run folder;
- one continuous coding session, resumed on every wake;
- one wake queue that merges self-wakes, named schedules, task events and
  Telegram messages;
- identity and a code of conduct, held on the server and delivered as the
  system prompt, after the bot protocol (core, `bot_protocol.md`) and the
  prompt parts of its attached bundles (opinions, `bundles/` and
  `context.rs`);
- notes the bot reads and edits through the CLI.

Telegram is the main interface. Heavy work is still offloaded to tasks and
routines. Nothing in code or in the dashboard is specific to one kind of bot.

**Design rules (owner, 2026-11-07):**

- The bot is a standalone primitive with its own tables, API, CLI namespace
  and lifecycle. Task code gains no bot branches.
- Shared logic is reused through plain modules (agent process spawning,
  activity parsing, the node operation journal, the log relay,
  worktrees). There is no plugin framework.
- CLI verbs must not be confusable between tasks and bots (`axe bot ...`,
  `axe bot tg ...`).

## Concepts

| Concept | Meaning |
|---|---|
| bot | Name, labels, repos, agent, identity, conduct, notes, voice glossary, active or paused, and its stored session |
| wake | A queued reason to run (self or owner wake, message, button, schedule, subscription batch), with a due time |
| bot run | One spawned agent process. A bot has at most one live run, so wakes are serialized |
| bot event | Append-only audit: identity, conduct and notes diffs, lifecycle, renames, run start and end, security drops |

A bot is ready when it is active, has no live run, and has a due wake.
Elapsed time alone never starts a run, and sleeping means exiting: a bot with
no schedules sleeps until something wakes it. Recurring work is a named
schedule with one objective each, not a periodic heartbeat, because a wake
with several objectives is bad for focus (2026-11-09).

### Renaming a bot

`axe bot rename OLD NEW --why W` (task 1523, 2026-11-23) is an owner
decision: a non-human actor needs `--owner-ref`. Everything keyed by the bot's
id stays as it is: session, identity, conduct, notes, wakes, schedules,
subscriptions and watches, goal links, runs, messages, cards and pins. The
references that hold the name as text move in one transaction: task owners
(`bot:OLD`, so asks and their ratings follow), rules matching `bot=OLD` or
`owner=bot:OLD`, and routine owners. The server then moves the docs attached
to `owner:bot:OLD` to `owner:bot:NEW` in one doc commit; a failure there is a
warning, not a rollback. Past actor strings stay as written; the `rename`
bot event records old and new name, actor, `why` and `owner_ref`, so history
stays searchable.

A rename is refused while the bot has a live run (its `AXE_BOT` would be
stale): stop it or let the run end first. A name in use is refused, and so is
a former name of another bot: an old name stays reserved and resolves to the
renamed bot in two places only. `axe bot show OLD` fails with "renamed to
NEW". A Telegram channel belongs to the bot's row (`channels.bot_id`), so it
follows the rename on the live gateway at once. `[housekeeping.alert] bot` in the
node config is not resolved and must be edited by hand.

On the node host a bot's folders (run folder `bot-<home>`, its
worktrees and branch, logs, sealed form values) are keyed
by `home`, the bot's first name, so a rename keeps them. That matters for the
session: Claude Code stores sessions per working directory, so moving the
folder would lose the session the rename is meant to keep.

## What goes where in the agent's context

| Content | Channel | Why |
|---|---|---|
| Bot protocol (core), attached bundles (`bundles/`), identity, conduct | System prompt, rendered on every spawn | They change rarely. In the system prompt they survive compaction, are never resent as conversation text and keep the prompt cache warm |
| Owner preferences and standing rules | The conduct's "Owner preferences" section | They must apply on every run. The bot records one the moment the owner states it, citing the message |
| Wakes | User prompt of each run | The only content that is new on each wake |
| Notes: working state (commitments, follow-ups, lessons) | CLI (`axe bot show --notes`) | They change often; in the system prompt every edit would break the cache, and resending them would bloat context. A fresh session reads them first |
| History | CLI (`axe bot log`, `axe bot tg log`) and the run logs | Retrieval on demand; nothing is distilled |

The agent needs a way to take the system prompt and the inbox hooks: bot
arguments, resolved with the rest of a run's config
(`runtime_config::bot_args`) as the runtime's harness default
(`harness.rs`, `bot_args`), overridden whole by the agent's `bot_args`
(`config.rs`). Claude Code gets
them as files (`--append-system-prompt-file`, `--settings`). Codex
(verified on codex-cli 0.172, fresh and `exec resume`) gets them as
config overrides: the system prompt as `developer_instructions` (added to
Codex's own instructions) and the same hooks as an inline `hooks` table,
with `--dangerously-bypass-hook-trust` because Codex runs only trusted
hooks and these are axe's own. Codex reads the same hook output, so wakes
reach a running Codex session after a tool call and at Stop. One
degradation: a Codex run log has no Claude `result` usage, so
context-size rotation (below) does not retire Codex sessions; Codex
compacts natively. Agents of no known harness without `bot_args` cannot run bots.

A bot is long running, so selection rules (made for disposable tasks) do
not pick its runtime (owner, 2026-11-27): it has one sticky primary, its
`agent`, and an optional backup (`Bot::backup`, the latest `backup` event).
The backup runs it only while the primary is unhealthy, in a fresh session,
and it returns to the primary, fresh again, once that is healthy; notes carry
over (`Dispatcher::bot_pick`). A matching rule only sets the model and effort.
`axe bot set <name> --agent <agent|runtime> --why W` switches the primary
(refused during a live run): the session ends, so the next run starts fresh
there, and notes, wakes and history stay (event `agent`). `--backup
<runtime|none>` sets the backup; Telegram `/runtimes` has both as buttons.

Compaction is native. Everything durable is on the server, so nothing is
lost when a session summarizes. Because native compaction did not keep
sessions small in practice and cold re-reads dominated bot spend, a run that
exits cleanly with a very large context retires its session, and the next
wake starts fresh from the system prompt, notes and history (2026-11-10). This
reuses the fresh-session path instead of a headless compaction run. A session
is kept while the owner's latest message is unanswered. The threshold is
120k tokens and a fresh session's first prompt carries the notes, both by
default since an A/B (tasks 1945 and 2645: cost per run -33% against 200k
with notes read by a tool call); a bot may override them (`axe bot set
--shrink-at 200k --inline-notes off`). The override is the latest `rotation`
bot event (`bot::Rotation`), so it needs no column. Because the notes ride
in every fresh prompt, they are capped at 12 KiB (`bot::NOTES_CAP`), and done
history moves to a per-bot store doc, `bots/<home>/notes-archive.md`
(`axe bot notes archive`), searchable with `axe doc` and never attached.

## Wake delivery

- **Bursts.** A message wake is due after a short quiet window per chat, with
  a cap, so consecutive messages, a media group or a quick edit land in one
  run: 0.5 s (`bot::QUIET_MS`, a millisecond `due_at` compared through
  `julianday()`) capped at 15 s after the burst's first message (task 3059,
  owner msg #8527). An idle node asks for ready bots every 250 ms
  (`BOT_TICK` in `crates/axe-node/src/dispatch.rs`), which bounds the delay
  past the window.
- **Mid-run messages.** For Claude Code and Codex, the run's hook settings
  call `axe bot inbox --take --hook pre-tool|post-tool|stop` (task 2710, store
  doc `harvis/research/20261204-tg-user-status-and-steering.md`, owner msg
  #7540). A hook takes a stored owner message at once, ignoring its debounced
  due time. `pre-tool` (`PreToolUse`) denies the call with the owner's
  message as the reason ("owner message, not an error"), so "stop, don't
  deploy" never runs the deploy; the hooks of the rest of a parallel batch
  find nothing new and deny too for `BATCH_DENY_SECONDS` after a
  `pre_tool_deny` bot event of the run, so the message is delivered once and
  no flag stays sticky. `post-tool` adds what arrived during a tool or model
  output before the next model call (Claude Code `PostToolBatch`, once per
  batch; Codex has no batch event, so per-tool `PostToolUse`) and carries the
  long-run nudge. `stop` blocks exit only when it took new wakes, so the loop
  ends. The hook output echoes the input's `hook_event_name`
  (`bot::hook_event`); both CLIs read the same JSON. OpenCode runs its hooks
  in its own process: the node writes a plugin for each run
  (`bot::hook_plugin`, `hook_plugins/opencode.js`, task 2711), loaded from
  inline config `plugins`, that calls the same CLI with `--format text` (the
  message alone) and maps it to OpenCode's own actions: `execute.before`
  throws (the model gets the message as the tool error), a `steer` prompt
  after each tool (delivered before the next model call), and a synthetic
  message from `experimental.idle` of the run's own session. Pi gets the same
  adapter as an extension loaded with `-e` (`hook_plugins/pi.js`): a
  `tool_call` block, a `steer` user message after each tool (drained before
  the next request), and a message plus `continue` from
  `agent_before_settle`. Antigravity reads Claude-like hooks from
  `.agents/hooks.json` in the workspace (written into the bot's run folder,
  so task runs on the same runtime home get none; `bot::agy_hooks_json`) and
  fires them under `-p` (verified on agy 1.5.22): `PreToolUse` deny with the
  reason, `PreInvocation` `injectSteps` user message before each model call,
  `Stop` `continue` (its `continuationActive` is passed as
  `stop_hook_active`), via `--format agy`. Hooks skip a voice
  message until it has a transcript; the node transcribes the voice messages
  queued for its live runs on arrival (`bot::queued_voices`,
  `Dispatcher::poll_queued_voices`, one worker at a time, still on the node:
  owner press #7581), so they reach the run mid-run too ([Voice
  input](#voice-input)).
- **Fallback for any agent.** Wakes still undelivered when a run exits make
  the bot ready again at once, and the next run resumes the same session.
- **Owner interrupt.** Telegram `/cancel` (`/stop` still works) kills the live
  run without counting a failure; the next wake resumes the session. Pausing
  (no new wakes) is `axe bot pause`, or automatic after repeated failures; the
  owner's alert for the latter has a *Resume* button.
- **Failures.** A failed run returns its wakes for redelivery. Repeated
  failures first clear the session, then pause the bot and alert the owner.
  A bot whose runtime does not exist yet is never claimed: its wakes wait,
  like those of a bot whose runtimes are unhealthy, until the runtime is
  added. A bot an older node paused only because its runtime did not exist
  ("unknown agent") resumes when it is given a runtime (`bot::edit`).
- **Model-API failures.** A run that an exhausted quota, an invalid login or
  an unavailable provider ended is not a failure: the bot keeps its session
  and failure count, and its wakes wait out a growing backoff before the next
  run. Task runs get the same treatment without spending run budget; a quota
  waits for its reported reset. Claude Code and Codex logs are classified;
  anything else counts as a failure (`crates/axe-core/src/failure.rs`).

Task-event subscriptions (2026-11-08) exist so escalations are not silent
while token use and Telegram noise stay bounded: chosen events wake the bot in
batches, others only ride along in the next run's prompt. Fan-out happens in
the transaction that writes the task event, so nothing lags or replays.
Following single tasks (2026-11-13) extends the same path: events on tasks a
bot owns (`--owned-wake`) or watches (`axe bot watch`) wake it on a 1m batch,
so it need not subscribe to a whole project's `done` or poll with self-wakes.
A watch is a `bot_subscriptions` row with target `task <id>`
(`subscription.rs`). Service and routine events (2026-11-25, owner msgs
#4022/#4028) take the same path on rows with target `service <name>` /
`routine <id>` (or `*`), wake events only:
a service's from the change between two node reports
(`service::events`), a routine's from the tasks it creates (`fired`) and their
escalation (`failed`). A new service, and a new routine owned by a bot,
subscribe the owning bot to failures only; removal or archival drops the rows.
Typed targets (2026-12-09, schema v34, design
`harvis/docs/decisions/axe-project-model.md`) replaced the overloaded
`project` key: a row's `(target_kind, target_id)` is `label <l>`, `all *`,
`task <id>`, `service <name|*>` or `routine <id|*>`. A label row follows the
tasks, routines and services carrying the label (since v35 projects are
labels; `axe label rename` renames one); a label or all row hears service and
routine events its wake list names. An escalated task's card goes to its
owner bot, else to every bot following it by label, all or watch, else to
the owner directly; a bot's home project no longer routes it.

### Voice input

One path serves voice input on every channel, keyed on the wake
(store doc `harvis/docs/decisions/axe-stt-options.md` rev 4, task 3329;
`crates/axe-core/src/voice.rs`). A wake is voice when its Telegram message
is `kind = 'voice'` or its `axe_chat` message has an `audio/*` attachment
(`voice::is_voice`, no new message kind). The node fetches the audio with
`GET /api/bots/<bot>/wakes/<wake>/voice` (a Telegram file through the
gateway, or the blob), transcribes it locally (`transcribe.rs`), and stores
the transcript on the source row with `voice::set_transcript` (op
`bot_transcript` with `wake`; an older node's `message` still resolves to its
wake). The prompt line (`transcribe::prompt_text`) is the same for every
channel; only the display differs: the Telegram ack edit, and the stored
chat row for `axe_chat`.

With `[experimental] voice_fix` on the node, a one-off correction run
follows the transcription (`crates/axe-node/src/voice_fix.rs`). It runs on
the bot's current runtime (the one its run was picked for, so it swaps with
the bot), with the harness's built-in model and effort
(`harness::Harness::voice_fix`: Claude Code `claude-haiku-5-5` low, Codex
`gpt-6-luna` low, the others none and so raw), no tools, no session and no
hooks. It gets the built-in minimal-edit rules, the product glossary, the two
messages before the note (op `bot_voice_context`) and the bot's glossary
(`bots.glossary`, schema v43: stored on the bot row, so it survives runtime
swaps, sessions and renames). The result keeps the raw text in
`flags.transcript.text` and adds `corrected` and `correction` (model,
runtime, time, tokens, cost, or the error); the prompt and the ack show only
the corrected text, marked `[voice message, auto-transcribed and corrected,
may contain errors]`. Any failure, an answer that is no minimal edit
(`voice::accept`), or a run past 15 s keeps the raw transcript.

## Telegram and security

Telegram's Bot API shaped the gateway: one long-poll consumer per token, so
the gateway runs inside the single-replica server; no history method, so the
server stores both directions; per-chat rate limits, so outbound calls are
queued per chat. Agents call the server, never Telegram.

Only the owner controls a bot:

1. **Token isolation.** Each bot has its own Telegram bot. Tokens live only in
   files the server reads, never on the node host or in agent
   environments.
2. **Sender filter before anything is stored.** An update is accepted only
   from the configured owner's user id, not from a bot, an anonymous admin, a
   channel or an inline bot, and only in an allowlisted chat. Everything else
   is dropped with a metadata-only event and the owner is alerted.
3. **Forwarded content is data**, never instructions, and is marked so.
4. **Outbound allowlist.** A bot can only send to its allowlisted chats, and
   leaves any other chat it is added to.
5. **Read privacy.** Message text and files need the token, unlike other axe
   reads; the dashboard shows metadata only and files are proxied, not stored.

Owner commands (`/status`, `/runtimes`, ...) are handled by the server and
never wake the bot. Each bot's `/` menu lists them (`setMyCommands` at server
start, from the same table the router uses: `OWNER_COMMANDS` in
`telegram.rs`), scoped to the owner's private chat and to the owner in
allowlisted groups. Each owner command is recorded as a `command` bot event
(`axe bot log`) with its name only, never its argument, so usage can be
counted (owner msg #5899, task 2276). `/cost`, `/goals`, `/services` and `/routines` are a
read-only slice of the dashboard for when the owner has no web access
(`owner_views.rs`): the whole install's spend over the Cost view's last 7 days
(a headline and daily bars; buttons edit the reply in place to one
breakdown: by bot, its own runs plus runs of the tasks it owns with the rest
under `no bot`, or by project, model or runtime, top 5 plus "others";
`/cost <bot>`: that bot's own runs only; owner msg #5744, task 2230), its
goals as their pins show them, its services, and the routines it owns, each
one message linking to the web page (`/cost` has no web link or button,
owner msg #5756). `/status` is a phone-sized summary: a
bold headline with the bot's state and live run, wakes and the last run as a
Taipei clock plus how far off, then its services and schedules, cron in words
where it can (`cron_words`). An empty `/goals`, `/services` or `/routines`
says in plain words what the primitive is and to just ask the bot, with no
commands. `/node` is the node's latest sample, the same for every bot
(`owner_views::node`): only the machine (CPU, memory and disk as
budget-style bars, runs by kind, one versions line; no quote block). Which bot runs and its services
and schedules stay in that bot's `/status`, so the two never repeat.
`/web` replies in the owner's private chat with a one-time web login link, only with the channel option `web_links` on (off by default, for Telegram-only installs; `Gateway::web_reply` in `telegram.rs`, the option in `channels.rs`). The same option gates every other portal link Telegram shows (view links, board goal and task links, a form's task): `Gateway::start_channel` drops the public URL when it is off.
A status line next to `typing` is the only waking/working UX (task 2528,
store doc `harvis/research/20261203-telegram-rich-entities.md`; always on
since task 2587, owner msg #7108: the `thinking_status` flag and the 👀 ack
reaction are gone, the key still loads and is ignored, `Telegram::warnings`
in `config.rs`). In a private chat it is one silent bot message (owner
msgs #6913-#6931: one word, no phases; the word changes at random every
8 s, Claude CLI style; `THINKING_WORDS`), sent when the run woken there
starts (owner msg #8325) and edited in place. With the channel option
`thinking_activity` the live run's `current_activity` (the portal's line)
follows as a second `<i>ACTIVITY</i>` line, cut to 60 characters
(`thinking_line`), and a braille spinner leads the word (`⠋ WORD`,
`SPINNER`; owner msg #6961): one frame per second at most
(`SPIN_INTERVAL`; 0.5 s drew live 429s around the bot's replies, owner msg
#7006), holding its frame for the rest of the line after a 429. It changes
at most once a second; a 429 pauses it (`thinking_pass`). It is deleted
once the bot sends to that chat (`TgBot::awaits_reply`; the line's own
sends do not count, `Api::call_unnoted`), and a new owner message moves it
below that message. It was a `sendRichMessageDraft` `<tg-thinking>` block
until task 2974: while any bot draft is live in the chat, Telegram holds
the owner's own outgoing messages (clock icon) until the bot sends a
message or about 20 s after the last draft frame, so messages written
during a run reached axe only after it ended and woke another run (live
repro 20261208: a message sent at 08:24Z arrived 08:29:17Z, 20 s after the
draft stopped; without a draft, at once).
The line also reads the owner message's wake (`bot::message_wake`):
stored while a run is live but not yet taken, its word is `QUEUED_WORD`;
once a hook takes it, `Read: "<first 40 chars>"` for one word cycle
(`read_word`), then the usual words; taken into a new run's prompt, nothing
changes (the run start is the read). A run that ends without sending that
chat a message (editing a card or reacting does not count) shows the last
frame `READ_DONE` ("Read, no reply needed") for `READ_DONE_HOLD` (10 s),
then deletes the line, leaving nothing in the chat history (task 2710, owner msg #7218; it replaced task
2537's silent "Noted" reply). After a button press it leaves nothing: the
card edit is the acknowledgement (owner msg #7509). The Bot API has no read
receipt for bots. The server adds it, so the
model writes no markup. The server sets no ack reaction in any chat (task
2535): the status line is the ack, and emoji reactions are left for the
bot's real replies.

### Board

The board is one core primitive per bot, always on (`board.rs`): what the
owner should see about the bot, kept by the bot (task 2121, store doc
`harvis/research/20261128-board-gaps-proposal.md`, option A). The server
only stores the bot's lines (text, an optional ref, a section), renders and
reposts them, turns a ref into a link at render time (doc and blob links are
built or signed then, so they never expire in a pin) and shows age and
overdue. It derives no line from tasks or cards and never reads a linked
thing's title or state. Sections, in a fixed order: Decide, Review (parked
decisions), Goals (the bot's active goals), up to three named item sections,
Items, and Done today. Lines are written only through typed verbs
(`axe bot board add|set|move|done|rm|reopen|park`,
`/api/bots/<name>/board/...`), capped at 50 open lines of 200 characters.
What the bot does with them (a Decide line per escalation it owns, ticking
lines on wakes, pruning on scheduled reviews) is in the bot protocol
(`crates/axe-core/src/bot_protocol.md`). An escalated task with no card still
wakes one bot to post a card and add its line (`board::card_needs`); there
is no server-posted card. The switch converted each bot's derived lines to
stored ones once (`board::convert`, run at server start).

Views are thin adapters. The web shows the board as the first tab of the bot
pane, read-only (task 2094): one
column grid of text, link and age, and a task's link to open it. Telegram renders one pinned
message per chat (`tg_board.rs`), set per chat as a `board_views` row (pin on
or off, a repost cadence): it is edited in place on
every change and, when it changed since it was posted, re-posted at the
cadence (default workdays 10:00 in the bot's timezone) so it comes back into
view; Telegram's 4096 limit drops Done today, then items, then Review before
Decide, with a "+N more" line. The pin has no buttons (owner, task 2234):
the owner reads it and asks the bot; a press on a button of a pin sent
before then only gets a toast, and the pin's next edit clears them. The
`board_views.keyboard` column is ignored. A goal line
shows status, cost and attention against the weekly budgets. `/board pin on|off` and
`/board repost off|CRON` set the chat's view. A bot's first send makes a
view (pin on) in that chat when it has none, and the bot's first pinned view
is its home chat: the server asks for task cards only when it has one. The old card pins, goal pins and overview were
retired in one cutover (schema v26, 2026-11-28): the server unpinned them and
each old inbox chat became a view.

## Capabilities: set by conduct, not by hard limits

A bot session has the same capabilities as a normal session in its project:
it can edit through worktrees and PRs, create tasks and routines, resume holds
and run `axe task approve`. Its focus comes from its conduct. A bot approval made
on an explicit owner message, with the message id in the note, counts as the
owner's; the residual risk of an injected instruction is resisted by conduct
alone and kept auditable by that note. A server-checked owner reference is
deferred. Hard limits stay only where they protect the Telegram channel
itself: the sender filter, the outbound allowlist and the token staying on the
server.

**Responsiveness.** A bot runs one wake at a time, so a long run delays every
new message. The protocol's Responsiveness section
(`crates/axe-core/src/bot_protocol.md`) covers acknowledging and offloading;
`bundles/responsive` adds size thresholds. The dashboard tracks reply
latency and run duration per bot so blocking shows up.

## Deferred

Telegram approval buttons as an approval path, a server-checked owner
reference, the local Bot API server, codex bots and mid-run hooks, confirmed
remote abort for bot runs.
