---
title: "Bot"
description: "A persistent agent identity with one session per conversation context, woken by messages, schedules and task events."
---

A bot is an agent that stays. It has a name, labels (what it works on), an
identity and a code of conduct, and one agent session per conversation context
(each Telegram chat, each axe_chat chat, and `background`) that is resumed on every wake there
(see [Contexts](#contexts)). Wakes
come from the bot itself, named cron schedules, task-event subscriptions and
messages (Telegram, optional, and [axe_chat](../guides/axe-chat.md)). A bot keeps notes and its own board: the
lines it writes for you, with what needs your decision first. Heavy work it hands off to [tasks](task.md).

## When to use it

- [Level 1](../levels/level-1-delegation.md): a bot that turns your
  requests into tasks, follows them up and brings back only decisions.
- An owner for a domain (ops, a product area) that should react to events,
  not wait for you to ask.

## Main commands

| Command | What it does |
|---|---|
| `axe bot add atlas` / `axe bot add --file bot.json` (`--owner-only`) | Create a bot (the owner only; a bot gets 403); your first one owns the work you make from a shell (`--owner bot:atlas`). The JSON takes `name`, `agent`, `identity`, `conduct`, `labels` (`--label L` adds more; its runs get the docs attached to each label). Other local bots may message it (a `local_bots` binding on it) unless `--owner-only` |
| `axe bot wake NAME --now --note TEXT` | Wake it with a message (`--in`, `--at` for later; `--context KEY` or `--tg [CHAT_ID]` for a context, default `background`, or the calling run's own context inside a run of the bot). A bot wakes only itself and a task run only its task's owner bot: a bot asks another with `axe chat send NAME 'text'` |
| `axe tg send 'text'` / `axe chat send 'text'` | Talk on Telegram (`--reply-to ID` to quote an earlier message) or in [axe_chat](../guides/axe-chat.md); inside a run both default to the run's own chat; `--ref task:3089` adds a [typed ref](../guides/axe-chat.md#refs) (a link line on Telegram); in `axe tg send` and `axe tg set` text given as an argument, `\n` is a line break (`\\n` a literal `\n`), and `--file` text is sent as is |
| `axe tg send --text-file notes.md` | Send the contents as text (`--file` also works). To attach the file on Telegram, use `axe tg send-file notes.md`. In `axe chat send`, `--text-file` reads the message and `--file` attaches the file |
| `axe bot inbox NAME` / `axe bot wake rm ID` / `axe bot wake set ID --in 4h` | List its queued wakes, cancel one, change one's time or `--note` |
| `axe bot inbox --take --hook pre-tool --format codex` | Run by a live run's hooks, never by hand: `--hook pre-tool`, `post-tool` or `stop`, `--format claude` (default), `codex`, `agy` (Antigravity) or `text` (the message alone, for the OpenCode plugin and the Pi extension); delivers new owner messages mid-run (see below) |
| `axe bot schedule add SCHEDULE --bot NAME --cron … --objective … --why …` | A recurring wake |
| `axe bot wake NAME --now --note TEXT --use codex:gpt-5:high` / `axe bot schedule set SCHEDULE --bot NAME --use … --why …` | Run that wake (or each firing) on a harness, model and effort; its entries go first for that run, and the bot's rule entries follow as fallbacks (`--no-use` on `set` clears it) |
| `axe bot subscribe NAME --why …` / `axe bot watch ID --bot NAME --why …` | Wake on task, service or routine events, or on one task: `--label L` follows the tasks, routines and services carrying label `L` (default: the bot's first label), `--all` everything, `--service NAME` / `--routine ID` one (`--all-services`, `--all-routines`) |
| `axe subscription list --principal bot:NAME` (and `set`, `rm`) | The same subscriptions through the principal-keyed API the owner's notifications use ([Subscriptions and notifications](../concepts/notifications.md)) |
| `axe bot show NAME` / `axe bot log NAME` / `axe bot show NAME --notes` | State, history, notebook; in a log, a line starting with `  \| ` continues the entry above it |
| `axe bot board show` | What the owner should see (`--bot NAME`) |
| `axe bot set NAME --notes-file F --notes-rev N --why …` | Replace its notebook via unified `bot.set` (`PATCH /api/bots/{name}`; 12 KiB cap; over it is refused; `--notes-file -` reads stdin); with `--notes-rev`, refused when another run wrote it since revision N (`axe bot show` prints the revision) |
| `axe bot notes append --bot NAME --text T` | Add lines to the end of its notebook without a revision (`--file F`) |
| `axe bot notes archive --bot NAME --file F` | Append done history to its notes archive, the store doc `bots/NAME/notes-archive.md` |
| `axe bot set NAME …` | Change identity, conduct, repos, labels (`--label`, `--unlabel`), runtime or session rotation (with `--why`). Only the owner changes repos, labels and node. See [Runtime settings](#runtime-settings) for `--agent` and `--backup`. |
| `axe bot pause` / `resume` / `stop` | Control its runs (Telegram `/cancel` aborts the live run and keeps queued messages; an automatic pause alert has a *Resume* button; a bot pauses after 3 failed runs in a row, and when all 3 failed with the same CLI error the alert quotes that error in plain words instead of pointing at `axe bot log`) |
| `axe bot stop NAME --context telegram:42` / `axe bot reset NAME --tg` | Stop one context's live run, or forget one context's session (default `--all`: every context) |
| `axe bot set NAME --node ID --why …` | Move it to another node; its tasks, wakes and services run only there. Refused when the new node lacks its runtime or backup (pass `--agent`/`--backup` with the move), while it runs unless `--stop`, and while the old node is away and may still run its services unless you confirm with `--old-node-stopped` ([why](service.md#moving-a-service-off-a-node-that-is-away)). Its sessions reset, its tunnels close and a wake tells it it moved. `axe bot add` puts a bot on the only node, and with several nodes needs `--node ID`. The owner's alone ([Node binding](../reference/api.md#node-binding)) |
| `axe bot set NAME --allow-node ID --why …` / `--disallow-node ID` | Allow it on another node too, after the ones it has (or no longer; one must stay). Its work runs only on its allowed nodes: a wake goes to the first (node, runtime) tuple of its rule whose node is live with room and whose runtime is healthy (a harness entry tries each allowed node in this order), and a started task stays on the node it first ran on. Disallowing a node closes the bot's tunnels there and stops its services there until the owner moves them ([Which node runs it](service.md#which-node-runs-it)). The owner's alone ([Tuple routing](../concepts/architecture.md)) |
| `axe bot wake NAME --now --note TEXT --node ID` | Run that wake on one of its allowed nodes only: it waits while that node is offline or full, and other wakes of the context run where its tuples put them. The owner's or the bot's own (another bot gets 403); a node outside its allowed nodes is refused |
| `axe bot contexts NAME` | Its contexts: session, live run, queued wakes and `node=` (the node of its latest run) |
| `axe bot set NAME --max-concurrent-runs 2 --home-context telegram:42 --why …` | How many contexts may run at once (default 3), and the chat a background run messages you in |
| `axe bot archive NAME` (`--transfer-to bot:OTHER`) / `axe bot unarchive NAME` | Retire a bot you no longer use, keeping all its data (runs, messages, notes, board, declarations); also *Archive* in the portal's bot Settings. See [Archiving a bot](#archiving-a-bot) |
| `axe bot access show NAME` / `axe bot access allow NAME bot:OTHER --why …` / `axe bot access deny NAME bot:OTHER` | Which bots may message it: `local_bots` (every local bot, the `bot add` default), an allowlist of bots, or `owner_only` (`--owner-only`, or `deny NAME local_bots`); `agent` lets task runs in. See [Bot access](../reference/api.md#bot-access) |
| `axe bot access audit-wakes --days 30` | The cross-bot wakes of the last 30 days |
| `axe bot list --all` | Include archived bots (hidden by default) |
| `axe bot list --label web --label ops --repo axe` | Only bots with every label (repeat `--label`) and, with `--repo`, working in that repo |
| `axe bot list --node mac` | Only bots allowed on node `mac` (the `NODE` column is the first) |
| `axe context explain --bot NAME` | What its runs get from the doc store and why: its repos, `owner:bot:NAME`, its labels in order, `global` |

## Runtime settings

A bot walks the ordered `--use` entries of the rule that matches the run (its
`bot=<name>` rule, unless a `channel=` one wins:
[Runtimes](../concepts/runtimes.md)): (node, runtime) tuples, runtimes or
harnesses. Its primary runtime (`--agent`) is its `bot=<name>` rule's first entry and its backup (`--backup`) the next runtime after it:
setting either (`--agent`, `--backup` on `axe bot set NAME`) edits the rule. `/status`
and the portal's `wake_hold` reflect the earliest recovery across all candidate
runtimes of its rule, and `api_error` retries step
immediately through all candidate hops before backing off.

A bot can choose its own backup from enabled runtimes its node reports,
or clear it with `--backup none`, and manage its own `bot=<self>`
rules (alone or with `channel=`).
Only the owner can delegate changes to the primary runtime, another bot's
backup, or another bot's `bot=<target>` rules. For example, the owner runs
`axe iam grant bot:ops --perm bot.runtime --on bot:worker` to let `ops`
change runtime settings and `bot=worker` rules on `worker`. Then `ops` can run

```sh
axe bot set worker --agent codex-1 --backup claude-1 --why "Switch the primary to Codex"
```

Both runtimes (and every `--use` entry in a `bot=worker` rule) must be enabled
on the worker's node. Changing the primary requires an idle bot and starts a
fresh session on the next run. `axe bot log worker` shows who changed each
setting and why. See
[Delegating runtime selection](../reference/api.md#delegating-runtime-selection)
for how to grant access to all bots or revoke a grant.

## Board lines and task events

Nobody tags a task for a bot's board. When a task event (a subscribed or
followed wake, or a `new` or `done` ride-along) reaches a bot, the wake marks
it with the bot's open board lines whose ref the task cites, for example
`#2992 axe-os new: Build P1b -> board item 436 (doc:docs/x.md)`;
ride-alongs list these as `board:` lines. A task cites its own id, the tasks
it is blocked by, its goal, and the task numbers, goal and doc paths or page
links in its title and spec. The bot updates the marked lines in the same run.
Rules: `crates/axe-core/src/task_refs.rs`.

## Which context a task event wakes

A task event reaches a bot at most once, through its most specific match: a
watch on the task (`axe bot watch`), then a label subscription (owned events
included, `--owned-wake`), then `--all`. An event the watch does not wake on
falls through to the label rules. The wake lands in the matching
subscription's context, so a task watched from a chat reports back to that
chat only. A `new` or `done` ride-along never starts a run: it waits for the
next `background` run that starts for another reason; a chat's run leaves it
waiting. An escalation with no card yet also wakes a bot that has a
pinned Telegram board to post one;
for a watched task, that nudge goes to the watch's context too, due with its
pending task-event batch, so one run there handles both and the owner gets
one card. See `fan_out` in `crates/axe-core/src/subscription.rs` and
`card_needs` in `crates/axe-core/src/board.rs`.

## Archiving a bot

`axe bot archive NAME` retires a bot without deleting anything. Work is
always owned by an active bot, so it is refused while the bot owns open work
(tasks not done, goals not done or dropped, routines not archived, services,
open tunnels), listing it:

```text
error: cannot archive bot:foo: owns 2 open tasks (#3162, #3201) and 1 service (sync); pass --transfer-to bot:<other> to reassign them
```

`--transfer-to bot:OTHER` gives all of it to that active bot first, in the
same step (each item gets an owner event; services restart in the new bot's
run folder). Then it kills the live run, cancels its queued wakes, pauses the bot (no wake
starts a run), pauses its enabled schedules and disables its Telegram channel (the token, chats and routing stay stored).
While archived, `resume`, `wake` and turning its channel back on are
refused with a pointer to `unarchive`.

An archived bot is hidden from `axe bot list` (which says how many are
hidden; `--all` shows them as `archived`), the portal's Bots view (its
*Archived (N)* toggle shows them), the label filter, and Attention's Who
and bot filter (the totals keep its interactions). An escalation card goes to
another bot following the task first.

`axe bot unarchive NAME` turns back on only what archiving turned off and
is still off: the bot is active again only if it was active before, and only
the schedules and channel that archive stopped come back (and the services
an archive from an earlier release stopped). Wakes
queued while it was archived (task events of its subscriptions) are dropped,
so it does not wake on a backlog. Both steps are `archive` / `unarchive`
events in `axe bot log`. There is no hard delete.

## Contexts

A bot is one brain with many conversation contexts. Its identity, conduct,
notes, board and goals are shared; each context has its own resumed
session, one live-run slot and its own failure count:

- `telegram:<chat_id>`: each Telegram chat; its messages wake it there.
- `axe_chat:<chat>`: each [axe_chat](../guides/axe-chat.md) chat it is in.
- `background`: schedules, subscriptions, service and goal notices, and
  wakes from outside a run, unless bound (`--context` on `wake`,
  `schedule add`, `subscribe`). One bound to a chat the bot is not in, for
  example because it was taken out, runs here too; it goes to the chat again
  once the bot is back in it.

A [sealed form delivery](../concepts/sealed-forms.md#when-a-form-arrives)
wakes the asking bot in the original chat or thread, or in `background`
when there is no matching chat. A live run can take the notice after a tool
call or at stop. Otherwise it waits for the next run in that context.

Up to `max_concurrent_runs` (default 3) contexts of a bot run at once, an
owner message's context first. A run's hooks take only its own context's
wakes, so a message in one chat never interrupts a run in another. Inside a
run, `$AXE_BOT_CONTEXT` names its context, and `axe bot wake` and
`axe bot watch` bind to it by default, so a follow-up or a watched task's
news comes back to the chat that started it. Each wake prompt carries a
`[other contexts: ...]` line with what the other contexts are doing.
Notes are shared, so a rewrite gives the revision it read
(`--notes-rev`) and a stale one is refused; `axe bot notes append` never
conflicts. See `crates/axe-core/src/bot_context.rs`.

A bot allowed on several nodes keeps one session per context, on the node
that ran it last (`session_node`). A run on that node resumes it; a run on
another node starts fresh, replaces it when it ends, and its prompt opens
with a notice naming the node it left: run-folder scratch files and secrets
from there are not here (durable state is in axe and pushed branches). Every
run has `$AXE_NODE` (the node it runs on) and, after such a switch,
`$AXE_NODE_PREV`; for a bot on several nodes the prompt also names the node
and the secret names in `$AXE_SECRETS_DIR` there (`bot::node_lines`). A bot
on one node gets the prompt it always had.

Every run and every wake belongs to exactly one context.
`GET /api/bots/<name>/contexts` lists them, each with a `label` for people
(e.g. `Owner Telegram chat`, `Background`, `Bot chat with <bot>`, a group
chat's title; `label` in `bot_context.rs`). Bot runs (`GET /api/bot-runs`) and
wakes (`GET /api/bots/<name>/wakes`) carry their `context` key, and
`?context=<key>` returns one context's only; runs also take a time range and
pages ([Run lists](../reference/api.md#run-lists)). The portal's bot page filters
its Runs and Wakes tabs this way
([Bots from the portal](../guides/bots-from-the-portal.md#a-bots-wakes-and-runs-tabs)).

## Notes and fresh sessions

A bot's notes are its working memory: open threads and judgment, capped at
12 KiB. A run that exits cleanly with 120k tokens of context or more
retires the session (not on Codex, which compacts by itself), and the next wake starts fresh with the notes in its first prompt.
That prompt also carries the last messages of the run's own chat, on Telegram or
in axe_chat: at most 10 and 4,000 characters, each with its sender, marked as
history. A new thread starts with the chat before it. The bot reads more with
`axe chat log`, `axe tg log` or `axe bot log` when it needs to
(`recent_text` in `crates/axe-core/src/bot.rs`).

`axe bot set NAME --shrink-at 200k`
overrides that threshold per bot, and `axe bot show NAME` prints the `rotation` in
effect. Done history goes to the bot's notes archive with
`axe bot notes archive`: one dated entry per call in the store doc
`bots/NAME/notes-archive.md` (`NAME` is the bot's first name after a rename),
read and searched with `axe doc show` and `axe doc list`, and never put in a
prompt. Notes already over the cap stay readable; the next
`axe bot set --notes-file` must fit. See `NOTES_CAP`, `Rotation` and
`notes_archive_path` in `crates/axe-core/src/bot.rs`.

Owner messages that arrive while a run is live reach it through hooks the
node installs for Claude Code, Codex, OpenCode, Pi and Antigravity runs
(OpenCode through a plugin the node writes for each run, loaded from inline
config; Pi through an extension loaded with `-e`; Antigravity through
`.agents/hooks.json` in the bot's run folder). A message starts a new run
about 0.5 seconds after the last one of a burst in its chat (at most 15
seconds after the burst's first), so forwarded messages, a media group or a
quick edit land in one run; a hook takes it at once.
If one is waiting when the model calls a tool, that call is denied with the
message as the reason (every call of a parallel batch is denied, and the
message is delivered once). One that arrives while a tool runs or the model
writes is added before the next model call (Claude Code `PostToolBatch`,
Codex per-tool `PostToolUse`, an OpenCode or Pi `steer` message after each
tool, an Antigravity `PreInvocation` user message), and the stop hook keeps
the run going when it took one (OpenCode: a message when the run's session
is about to go idle; Pi: from `agent_before_settle`; Antigravity: `Stop`
`continue`). A voice message is taken once the node has transcribed it, which
it does as soon as the message arrives while a run is live. A running tool is
never interrupted. A runtime without hooks gets mid-run
messages in its next run. See `inbox`, `hook_output` and `hook_plugin` in
`crates/axe-core/src/bot.rs`.

You see only what a bot sends (`axe chat send`, `axe tg send`), never the
text a run ends with. When a run took your message and tries to end with
nothing sent to that chat since (no message, edit or reaction), the same stop
hook holds it once and says that its final text was not delivered: the bot
sends its answer, or ends again when the message needs none (a "thanks", an
FYI), which leaves nothing in the chat. It happens at most once per
run, and not for button presses, reactions, schedules or messages from other
bots. The server decides it from the stored messages, so both the server and
the node need a version that has it; a runtime without hooks has only the bot
protocol's rule. See `unanswered` in `crates/axe-core/src/bot.rs`.

The last lines of a bot's system prompt say how a message to you looks: the
answer first, then at most four short lines, more only when you ask. The bot's
conduct may say otherwise. In axe_chat a long text needs
[`--long`](../guides/axe-chat.md#long-messages).

Telegram owner commands (`/status`, `/node`, `/cost`, `/runtimes`,
`/board`, ...) are answered by the server without waking the bot. Each one is
recorded in `axe bot log NAME` as a `command` event with the command name
only, never its argument.
`/node` shows one node: its load, runs and versions from its newest sample.
It opens on the node this bot lives on, or on the node with the newest sample
when that one has not reported for two minutes; `/node ID` names one. With
several nodes there is a button for each one that is not removed, offline ones
too, and a press shows that node in the same message. **Done** removes the
buttons, as on `/cost`. `GET /api/views/node?bot=NAME&arg=ID` renders the same
text.
`/status` shows a wake held because no runtime of its rule is healthy
as "Wake held until <time> (runtime limited)", not due now; the portal's bot
reads carry the same hold as `wake_hold` (`runtime::wake_hold`).
`/cancel` aborts that chat's live run (with none there, every live run of the
bot) and keeps the session and queued messages,
which run next; the bot stays active ("Nothing is running" when idle). `/stop`
still works as `/cancel` but is not in the menu; `/pause` and `/resume` were
removed from Telegram and only say so (`axe bot pause` / `resume` remain).
A bot's page on the web portal has its board, profile (with its schedules
and its open [tunnels](tunnel.md)), wakes, runs, events and stats, read-only,
and a Settings tab for its basics and its Telegram channel; the portal also
creates bots ([Bots and Telegram from the portal](../guides/bots-from-the-portal.md)).
Axe (macOS) does both in **Settings** → **Bots** ([Bots](../guides/desktop.md#bots)).
Links to the web portal in Telegram (command replies, goal and task links
on the board pin, a form's task, `/web`) appear only when the control plane
is on: `[server] domain` set ([configuration](../reference/config.md));
without it none do. Blob links and sealed form buttons are not portal
links. One gate: the gateway's portal URL (`Gateway::new` in
`crates/axe-telegram/src/telegram.rs`).
While a bot works on an accepted owner message the chat shows Telegram's
`typing` status, and the owner's private chat also shows a status line
while the run that message woke is live, until the bot's next message
there: one silent bot message, edited in place, with one word, "Thinking…"
first, then another every few seconds. With the channel option
`thinking_activity` on (off by default) it adds a second, italic line
with what the run is doing now, as on the portal's bots list (for example
"Run the unit tests", or "Bash: cargo test" for a step its agent did not
describe, cut to 60 characters with "…"), and a turning braille
spinner before the word ("⠋ Thinking…", a frame every second; it stops
turning if Telegram rate-limits the chat). A message sent while a run is
live goes through at once, and the line says "Queued for
the bot…" until the run takes it at its next step, then `Read: "<first 40
characters>"` for one word cycle; it starts no extra run. While the node
drains for a restart or upgrade, a message no live run holds makes the line
say "Queued: node restarting…" instead (also with no run live), until a
run takes it once the node is back. Each new owner
message moves the line below it. The line is deleted when the bot answers;
if the run ends without sending a message there (for example it only
edited a card), its last frame is "Read, no reply needed" for about 10
seconds, then it is deleted: nothing stays in the chat. A button press that
the run answers only by editing its card leaves nothing either. The line is
not a Telegram draft: while a bot's draft shows, Telegram holds the owner's
own messages until the draft ends. The server sets no ack reaction in any
chat; reactions are left for the bot's real replies. Groups get `typing`
only. See `TgBot::accepted` and `typing_loop` in
`crates/axe-telegram/src/telegram.rs`.

The bot protocol (runs, wakes, memory, authority, Telegram) is built in;
bundles in the [store](store.md) only add opinions. It holds the rules a bot needs
before it acts, at most 11 KB (`BUILT_IN_RULES_BYTES` in `crates/axe-core/src/bot.rs`,
checked in CI). How to do rarer things (sealed forms, services, routing, goals, retro
ratings, control of Axe (macOS)) is on pages of the [axe skill](../../../skills/axe/SKILL.md),
which a bot opens with `axe skill show <page>`. It mentions only what the
bot has: the Telegram sections when the bot has an active Telegram channel,
retro feedback when the card is on and can reach you, portal, doc, blob and sign-in links
when the server has `[server] domain`, and tunnels when they are on. The node
learns the server's side when it registers, and the bot's Telegram channel on
each run's claim. The system prompt ends the protocol with an environment
line, `Portal links: on (<portal URL>)` or `Portal links: off (no domain)`;
a task's `AGENTS.md` carries the same line.

## Weekly retro

Choose where each bot asks you to rate its decisions. Telegram is the
default, including for bots created before this setting existed.

```sh
axe bot set atlas --retro-delivery desktop --why "Review asks in Axe Desktop"
axe bot show atlas
axe ask retro --bot atlas --dry
```

- `desktop` posts one card in your direct chat with the bot in Axe Desktop.
  It works without a Telegram channel. Unread chat notifications for the
  card never forward to Telegram.
- `telegram` sends the card through the bot's paired Telegram channel.
- `both` posts in Desktop and sends a linked copy when Telegram is connected.
  A rating, page change or dismissal on either copy updates the other.

The default schedule is Monday at 01:00 UTC, with up to five unrated asks
from the last seven days. Change it with `--retro-at`, `--retro-every` and
`--retro-size` on `axe bot set`. Cards show ten asks per page. The server
skips an empty card. Use `--retro off` to stop scheduled cards.
`axe ask retro --bot atlas` sends a card now to the configured destinations,
even with the schedule off. Add `--dry` to preview it.

Only the owner can rate an ask. Choose **Needed** if the bot was right to
ask, **Decide** if it could have decided, or **Drop** if the ask should
never have come up. You can accept the suggestions on a page or change a
rating. **Dismiss** leaves skipped asks unrated. Rating the last ask or
dismissing a partially rated card wakes the bot once to review the feedback.
If you leave a partially rated card open, the bot gets that wake at its next
slot. Dismissing an unrated card sends no wake.

An older Desktop shows the card as text. A server without Desktop retro
support keeps its existing Telegram delivery.

## Driving a client

The bot role holds `rc.read` and `rc.drive`, so a bot run's `axe rc` call
reaches the owner's connected client (Axe Desktop) with the verified bot
and run id attached ([Remote control](../reference/api.md#remote-control)).
When at least one Axe Desktop with Remote control enabled is connected, the
server reports those eligible clients on `bot_claim` (never for task runs):
the node includes the `rc` lines of the bot protocol (pointing at
`axe skill show desktop`) and exports `AXE_RC_CLIENT` when exactly one eligible
client is connected. A bot the owner always
allows, or the one giving [the tour](../guides/desktop.md#the-tour), also gets
what the window shows as its run starts, in the run's prompt.
Desktop enforces three consent scopes locally: an ungranted call waits up to
`--consent-timeout` (default 60 s, max 120 s; `--no-wait` disables waiting)
while prompting the owner to choose **Allow once** (that exact action/request
only, consumed once), **Allow this run** (all supported window and settings
controls, the notification settings too, until this run ends), or **Always allow** (the same controls across
runs on that Desktop until revoked, matching the local **Settings → Remote
Control** per-bot list). `private` reads stay owner-only and `data` writes are
denied. Ending control (when the bot run finishes, `⌘.` takeover,
revocation, disconnect, 2 min idle, Remote control Off, or Desktop restart)
clears prompts and indicators immediately and is final for that run. After its
own `axe rc end` a bot may take control again in the same run.

With `axe rc ask` a bot asks a short question in the window and goes on with the
answer in the same run. Unanswered after a minute, it becomes a message with
buttons in the chat the run works for (else the bot's own chat with the owner),
and a press there wakes the bot as any [chat button](../guides/axe-chat.md)
does. See [Remote control](../guides/desktop.md#5e-remote-control).

## Voice notes

A Telegram voice note, or an [axe_chat](../guides/axe-chat.md) message with a
recorded voice note attached, reaches the bot as a local transcript marked
`[voice message, auto-transcribed, may contain errors]`; the audio stays the
message's attachment. On Telegram the server replies "Transcribing…" at once
and edits that reply into the transcript. The bot's node transcribes it with
that node's speech model (`sensevoice-small` unless one is set:
[Speech-to-text models](../reference/api.md#speech-to-text-models)).
`axe transcribe voice.ogg` runs an
installed model on a file on your machine (`--model ID`, default
`sensevoice-small`; `axe stt install ID --local` installs one;
`--language zh|en|ja|ko|yue`, default auto; `--json` for the language and
length too).

## Example

```sh
cat > bot.json <<'JSON'
{
  "name": "ops",
  "labels": ["web"],
  "identity": "You are ops. You look after the web project.",
  "conduct": "Turn requests into tasks with an Outcome and a Verify. Follow them to done. Escalate only decisions."
}
JSON
axe bot add --file bot.json
axe bot wake ops --now --note "Queue a task to document the dev loop in web"
axe node
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md), the
[bots design](../../../docs/design/bots.md) and
[runtimes from Telegram](../guides/runtimes-from-telegram.md).
