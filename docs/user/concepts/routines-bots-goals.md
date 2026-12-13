---
title: "Routines, bots and goals"
description: "Routines, bots, services and goals sit next to tasks."
---

Paths in `crates/axe-core/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

These sit next to tasks with their own tables, API and CLI namespace; task
code gains no branches for them.

- **Routines** (`axe routine`, `routine.rs`) create ordinary pending tasks on a
  five-field cron in an IANA timezone. After downtime only the latest missed
  occurrence is created; manual triggers take a retry key. A template can set
  the created task's owner, repos and labels like `axe task add` (`routine::Template`).
  Each task keeps a snapshot of the template it came from. Cost controls on the
  template (`pre_check`, `model`, `effort`, `skills`) are read from that
  snapshot by the node (`dispatch/pre_check.rs`,
  [skills/axe/references/routines.md](../../../skills/axe/references/routines.md)).
- **Bots** (`axe bot`, `bot.rs`, `dispatch/bots.rs`) are persistent
  identities with one agent session resumed on every wake. Wakes come from the
  bot itself, named cron schedules (`schedule.rs`), task-event subscriptions
  (`subscription.rs`) and the Telegram gateway (`telegram.rs`, `board.rs`).
  A voice message reaches the bot as a local transcript marked
  `[voice message, auto-transcribed, may contain errors]`: the node runs
  SenseVoice-Small (sherpa-onnx) in a child process before the run, or, while
  a run is live, as soon as the message arrives so the run's hooks can take
  it mid-run like text (hooks skip it until then), with no API or key, and
  keeps the audio as the message's attachment
  (`transcribe.rs`; always on). The
  server replies "Transcribing…" to the voice message at once and edits that
  reply into the transcript, or a failure line, when the node stores it
  (`telegram.rs` `voice_acks`). An `axe_chat` message with an audio
  attachment takes the same path, keyed on the wake (`voice.rs`). With
  `[experimental] voice_fix` on, a short run on the bot's own runtime then
  corrects the transcript with the bot's glossary, and the bot and the reply
  get only the corrected text, marked `[voice message, auto-transcribed and
  corrected, may contain errors]` (`voice_fix.rs`;
  [Voice notes](../primitives/bot.md#voice-notes)).
  Design: [docs/design/bots.md](../../../docs/design/bots.md).
- **Services** (`axe service`, `service.rs`, `dispatch/services.rs`) are
  long-running processes the node runs: a name unique on the server, an
  owner (an active bot, `bot:<name>`; `bot:$AXE_BOT` from a bot, required
  from a shell), shell command, cwd (default the owning bot's run folder; a
  relative `--cwd` is inside it), env and restart policy (`always`,
  `on-failure`, `never`).
  `axe service set <name> --command <cmd> [--owner bot:<name>] [--cwd D]
  [--env K=V] [--restart P] [--tunnel PORT]`, `list [--owner bot:<name>] [--kind
  daemon|cron] [--label L]`, `show`, `start`, `stop`, `log [-n N]` and `rm`,
  each by name. The server stores the
  declarations; a long-running `axe node` always runs every enabled one as its own
  child process group (`sh -c`, with `AXE_SERVICE`, `AXE_SERVER`,
  `AXE_TUNNEL_URL` for a service with a tunnel, and for a bot's service
  `AXE_BOT` and the bot's sealed values; any other has `AXE_ACTOR`
  `service:<name>`), its output in `<log_dir>/services/<name>.log`
  (rotated past `[services] log_bytes`, one old file kept). An exit is
  restarted by the policy with a delay that doubles per quick crash; a crash
  loop wakes the bot, and one still going `escalate_after_seconds` later
  messages the owner too. Stopping the node sends SIGTERM to every
  service and SIGKILL after `stop_grace_seconds` (keep it under the unit's
  stop timeout); starting it starts every enabled service again. A drain
  (SIGUSR1) first wakes each owning bot ("Services stop in N s") and keeps the
  services running for `stop_warn_seconds`. No systemd unit or container per
  service: they live and die with the node. `[services]` in
  `config.rs` lists every knob and default. A **scheduled service** (`--cron
  "<5 fields>" [--timezone TZ] [--timeout 10m] [--no-catch-up]`, stored in
  `services.schedule`) is the node's crontab: the node runs it at each
  cron time, one run at a time (a run time during a run is skipped), stops a
  run past its timeout (SIGTERM, then SIGKILL) and reports its last exit,
  end and next run; a timeout or a non-zero exit is a `failed` service
  event. Run times missed while the node was down are not replayed: at most
  one catch-up run when it starts (`dispatch/services.rs`). `--tunnel PORT`
  (long-running only, tunnels on) holds a [tunnel](../primitives/tunnel.md)
  `<bot>-<service>` open while the service is on, under one id kept in
  `services.tunnel_id` so its address survives restarts (`service.rs`
  `sync_tunnel`, `tunnel.rs` `hold_in`). Routines stay
  server-side and create tasks. Bot `/status`, `axe bot show` and the
  dashboard's Services page (per node, with recent logs) show each
  service's kind, state (crash-looping included), restarts and uptime, or
  for a scheduled one its last run, exit and next run
  (`Service::summary`, `web/lib/services.ts`).
- **Goals** (`axe goal`, `goal.rs`, `goal_board.rs`) are durable outcomes
  bots share, with weekly budgets and an append-only trajectory. Design:
  [docs/design/goals.md](../../../docs/design/goals.md).

Delivery statistics (`axe stats`, `flow.rs`) and run cost (`usage.rs`) are
computed from the event log and run usage; the only recorded classifications
are an escalation's class (`axe task escalate --class`) and a task's workload.
The Stats › Delivery tab groups completions by runtime; a task done with no
run lands in "No run: pre-check" (a Routine occurrence its pre-check closed)
or "No run: marked done" (`axe task done` without a run), see
`noRunLabel` in `web/lib/stats.ts`.

Run usage comes from the run log. A run's cost is the tool's own figure
first, else axe's price table (`usage::PRICES`), keyed `provider/model` with
time windows such as DeepSeek's peak hours and announced price changes
such as Gemini 3.8 Flash's on 2027-01-01: each run's new tokens are priced
at the price in force when its run started. A Claude run's cost is the `costUSD` that
Claude Code reports when it priced the model from its list
(`costBasis: "list"`); a figure it made up for a model it does not know
counts as none. A run on a provider's login (Claude Code on DeepSeek) records
its models as `provider/model`, without Claude Code's `[1m]` suffix. A model
on such a login with neither figure nor table row is priced by the node at
its provider's own public price when the row has a price lookup
(`Provider::model_price`; OpenRouter's `GET /api/v1/model/<id>`, kept an
hour): its default-conditions price, without per-request overrides such as
long-prompt tiers. A Codex
run's tokens come from the running total in `codex exec --json`. Its model
comes from the Codex session transcript in the runtime's login directory. Its
cost is estimated from the table's OpenAI Standard API prices
(`usage::openai_price`). Neither Claude's nor Codex's figure is what a
subscription plan bills. A model with no figure, no table row and no
provider price (the lookup failed or the provider has none) keeps its
tokens at $0; a Codex run whose transcript is gone does so under the model
`codex`. `axe usage backfill` reads Codex transcripts from the node's
runtimes. An OpenCode run's tokens and cost are the sum of its
`step_finish` lines in `opencode run --format json` (its own model calls
only; the server adds the session's previous run, `Parsed::per_run`), its
output tokens include its reasoning, and its model is the one the node ran
it with (`provider/model`: the rule's, else the runtime's default), since
the log does not name it (`usage::parse_opencode`, `Parsed::with_model`).
A Pi run's are the sum of its assistant `message_end` lines in
`pi --mode json` (also its own model calls only, `Parsed::per_run`), each
naming its provider and model (`provider/model`) and carrying the cost Pi
priced; its output tokens include its reasoning (`usage::parse_pi`).
An Antigravity run's are the sum of its `agent_response` steps' `usage` in
`agy --output-format stream-json` (its own calls only, `Parsed::per_run`:
the `result`'s total runs across the conversation's resumes); its output
tokens include its thinking, its model is `init.model` (the agy name, such
as `gemini-3.8-flash-low`) or else the rule's, and it reports no cost, so
its tokens stay at $0 until axe's table prices `agy` models
(`usage::parse_antigravity`).

Cost covers the whole install by default: the dashboard's Stats › Cost tab and a
bot's Telegram `/cost` (last 7 days) total every bot run and task run. Their
split by bot counts each run once, under one bot: a bot's own runs plus the
runs of tasks it owns (`--owner bot:<name>`), everything else under `no bot`
(`usage::owner_bot`). Telegram `/cost` is short: one headline line (total,
and how many runs have unknown usage) and a bar per day, with no run
counts. Its Bot, Label, Model and Runtime buttons edit the reply in place to
that one breakdown (the top 5 and the rest as one "others" line; Label,
whose rows overlap, only counts the rest), ‹ Total goes back, and Done (on
every screen) removes the buttons and sends nothing; the server answers
the presses, with no bot wake. It has no web link or button. Runs with
unknown usage are counted, never shown as $0. In the model split a run
counts under the model that cost the most in it; a model whose cost comes
only from runs counted under another (Claude Code's Haiku sub-calls) shows
its amount marked `sub-calls` (the Cost tab: `(sub-calls)`), and its row in
`GET /api/stats/cost` has `runs: 0` and `sub_runs`, the runs that used it.
`/cost <bot>` is that bot's own runs only, with the same buttons but Bot.
`GET /api/views/cost?arg=...` renders the same text; `by=owner|label|model|agent`
in `arg` picks a breakdown.

The `label` breakdown is the one that does not add up: a task run counts
under each of its task's labels (tokens are not split), a bot run under its bot's label when it has one, under
`multi-label` when it has several (its session mixes them, as a bot run
whose wakes mix goals counts under no goal) and `unlabeled` when it has
none. `GET /api/stats/cost` says so in `additive` (`label: false`), and the
Cost tab marks the label table as overlapping; use the owner split
for totals that sum to 100%. Every other breakdown, and the series' fixed
`owner`, `source` and `model` splits, partitions the spend; the Cost tab
never stacks its chart by label, and Label is a filter, not a grouping. The
API filters by `owner` (a bot, as in the owner split: the Cost tab's Bot
filter), `label` (runs counted under it), `source`, `bot` (a bot's own runs
only; on the Cost tab that is Source = bot), `routine`, `agent`, `model`,
`workload` and `goal`. Each takes several values, comma-separated
(`label=alpha,beta`), and keeps runs matching any of them; the Cost tab's
filters are multi-selects. Inside a filter, every additive breakdown sums to
the filtered total. `axe ask list` and `axe ask stats` take `--label`: asks about
tasks carrying it and cards from bots carrying it.

The Cost tab's "Per run and per task" charts plot, per day (per week past
31 days), the cost per run and the cost per finished task, each as an "All"
line and one line per model or per runtime. Cost per run is the known cost of
the runs that ended that day divided by those runs; a run counts once, at its
whole cost, under the model that cost the most in it. Cost per task is the
known cost of all runs of the tasks finished that day (last moved to `done`),
whenever those runs ended, divided by those tasks; a task counts under the model
or runtime that cost the most across its runs. Runs with unknown usage are left
out of both ratios and counted separately: a task whose runs are all unknown is
not in the count, and periods with unknown runs are shaded. The series buckets
of `GET /api/stats/cost` carry the figures as `per_run` and `per_task`
(`usage::cost_stats`).

The Stats › Attention tab (`/stats/attention`, beside Cost) shows how much of the
owner's attention axe took across the whole install, never per task. One unit
is one thing the owner did: a Telegram message, photo or file, voice note,
button press or reaction sent to any bot (from the paired Telegram owner,
[Telegram](../guides/telegram.md);
edits are not counted again), or an approval a person gave outside Telegram
(a bot's approval on the owner's message is that message). It plots them per
day (per week past 31 days) by bot and by kind, next to the asks bots raised
(escalations and cards, `ask.rs`) split by the owner's rating into needed,
avoidable (`could_decide`, `should_not_exist`) and unrated, a by-bot table
and each active goal's weekly attention budget. Nothing new is stored: it
reads the message log, the asks and the task events
(`attention::stats`, `GET /api/stats/attention?since&until&step_days&tz&bot`).

Between those charts and the by-bot table, two heatmaps show when activity
happens over the last 14 days, whatever the period: "Owner activity by hour of day" counts the same owner
interactions and "Runs by start hour" counts every task and bot run by its
start (with the bot filter, that bot's runs and the runs of tasks it owns).
Each has the local day across and the local hour 0-23 up, a color scale from
the lowest to the highest non-zero count, and each cell's day, hour and count
on hover, tap or arrow keys. The request adds `heatmap_days=14` (1-90 local
days ending today in `tz`); the reply's `heatmap` holds `days` and, per day,
24 hourly counts in `owner` and `runs`.

Every dashboard chart with a time axis (Cost, Attention, Stats, a bot's Stats
tab, Node) labels and buckets time in the viewer's browser time zone: a day runs from
local midnight to local midnight, and custom From/To dates are local dates.
`GET /api/stats/cost` takes `tz=<IANA zone>` (for example `tz=Asia/Taipei`)
for that: its `step_days` series and its `day` and `week` breakdowns then
follow calendar days in that zone; without `tz` they are UTC, and an unknown
zone is a 400.
