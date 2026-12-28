---
name: axe
description: "Use the axe task queue: queue tasks, read their logs, change state, escalate, wait, approve and record evidence. Also use to set up axe on a machine, and for any session started by the axe node ($AXE_TASK or $AXE_BOT is set)."
allowed-tools:
  - Read
  - Write
  - Edit
  - Glob
  - Grep
  - "Bash(axe *)"
  - "Bash(git *)"
  - "Bash(gh *)"
---

# axe

`axe` is a task queue and agent node (formerly the dispatcher), not a workflow engine. A task has a
spec and a state, an optional owner, labels and repos, and every change is logged
(`axe task log <id>`).
The node runs one agent session per task, from spec to done, and resumes
that same session every time the task comes back. The workflow is whatever the
spec says; how a project ships, what needs a human and how to test live in the
project's own instructions (for example its `AGENTS.md`), not in axe.

This skill covers how the tool behaves. Owner workflows (agreeing a spec,
resolving holds, delivery and authorization policy) belong to the deployment's
own skills and instructions.

## First run on one machine

Asked to set up axe, and `axe task list` cannot reach a server: start
`axe mono` (server and node in one process, built-in defaults, no sign-in
on loopback) in the background, its log in a rotated file (`[log]`, the only
config it needs), then report what is ready:

```bash
mkdir -p ~/.config/axe ~/.local/state/axe
[ -e ~/.config/axe/config.toml ] || printf '[log]\noutput = "file"\n' > ~/.config/axe/config.toml
nohup axe mono > ~/.local/state/axe/mono.out 2>&1 &   # portal http://127.0.0.1:8790; log ~/.local/state/axe/log/mono.log
axe bot add cos   # the first bot (chief of staff): every task, routine and service is owned by one
axe setup     # node, runtime, bot, Telegram: done or to do, and what each unlocks
```

Tell the user to open http://127.0.0.1:8790: its start panel lists the
steps per goal. Docs (`axe doc set`) and the task board work at once. Tasks
run once a runtime is ready (`axe setup` shows "claude-1 ready"): the user
adds one from the portal's **Runtimes** view or with `axe runtimes add
claude-code` and logs it in; a CLI already logged in on the machine is not
picked up by itself. With none, queue a first task anyway (`--owner bot:cos`,
label `demo`, no repo) and tell the user it waits for one. Otherwise follow it
to done and show its `axe task log`. Leave more bots and Telegram to the user
(portal **Bots** → **New bot**, its **Settings** tab pairs Telegram). Tell the user `axe mono`
stops with this machine's session; running it as a service is their call.

## States

- **pending**: the node claims it and starts or resumes its session.
- **in_progress**: a session is working on it.
- **escalated**: a hold for a human. Needs an explicit resume.
- **blocked**: an external wait with no known time. Needs an explicit resume.
- **waiting**: `axe task wait --for/--until` resumes automatically at the time;
  `blocked_by` edges resume it when prerequisites are `done`. Edges never lift
  an escalation.
- **done**: the completion contract. Dependents start when a task is done, so
  set it only when the spec's `done-when` holds.

A session that exits with its task still `in_progress` is escalated by the
node, as are node errors and `max_runs` exhaustion (resume with
`axe task set <id> --reset-runs --state pending`).

A known wait (a queued check, a release, a contended fixture) uses a timed or
dependency wait, not an escalation. Poll in-session only for checks due within
a few minutes; for longer waits, `axe task wait` and exit, so the same session
resumes later without holding a worker slot.

Size a timed wait to what it waits on, not to a round hour. For a CI run, a
deploy, a release step or another short external check, wake when it should
finish: its usual duration from when it started (`gh run view`, recent runs),
or about 15 minutes when unsure, and at most about 15 minutes even when it
is queued behind other runs: queue estimates run long, and a short re-armed
wait costs little. If it is still running or queued on wake, re-arm. Each
wake costs a run against `max_runs`, so do not go much below 10 minutes; for
something due within a few minutes, poll in-session instead. Keep waits of an
hour or more for holds that really are that long: a timed review window, a
scheduled time, a soak period.

```bash
# CI run 123 started 10:02Z and usually takes ~12 min
axe task wait 42 --until 2026-01-05T10:15Z --note "check run 123; green -> merge at head abc123"
axe task wait 42 --for 15m --note "run 123 still queued; recheck, green -> merge"
```

## Commands

Grammar: `axe <noun> <verb>`. Every noun takes the same verbs where they
apply: `add`, `list`, `show`, `set` (change, or write a named doc, repo or
service), `rm`, `log`; any other verb is the noun's own action (`task done`,
`task wait`, `goal activate`, `tg send`). Task verbs need `axe task`.
`axe <noun> --help` lists the verbs, `axe <noun> <verb> --help` the flags; a
usage error lists what the command takes.

| Situation | Command |
|---|---|
| Queue a spec | `axe task add --title "<imperative>" --detail-file <spec>` (`--label <l>` for what it is about, `--blocked-by <ids>` for prerequisites, `--agent <name>` to pick an agent) |
| Owner, repos, labels | `axe task add`/`axe task set` with `--owner bot:<name>` (an active bot; omitted: the routine's owner, `bot:$AXE_BOT`, the owning bot of `$AXE_TASK`; from a shell it is required, and `human`, `none` or a bare name are refused; it cannot be cleared; a bot or task run makes and changes only its own work: for another bot's, ask that bot in chat), `--repo <r>` (repeat; omitted or `--no-repos`: none), `--label <l>` (`--unlabel` on set; also on `bot add/set`, `goal add/set`, `service set`); `axe task list --label <l> --owner <o> --repo <r>` (repeat `--label` = all of them; the same filters on `bot`, `goal`, `routine` and `service list`) |
| axe itself misbehaves (not your task) | `axe report draft --problem <p> --area <a> --text "<what happened>"`: the user reviews it in chat and sends it; never paste secrets or private text. `axe report auto --problem <p> --area <a>` sends one without text, only if the user allowed it (it says so if not). `--help` lists the names |
| Find a task, also an old one | `axe task list --all --search "<text>"` (the server searches ids, titles and specs, ignoring case; combines with the other filters): never `axe task list --all \| grep`, and never download the list to search specs. For JSON add `--no-detail` unless you need the specs: `axe task list --json` carries every spec in full |
| Read a task | `axe task show <id>`, `axe task log <id>` (`--full` for whole event bodies, `--after <event id>` for only the later ones; ids are in `--json`). In this and every other log, a line starting with `  \| ` continues the entry above it and is never an entry of its own |
| Done | `axe task done <id> --note "<what holds now>"` |
| Needs a human | `axe task escalate <id> --blocked ... --resolver ... --resume ... --class decision\|capability\|coordination\|runtime` |
| The owner approves shipping | `axe task approve <id> --sha <head> --scope <target>` (resumes the task); a bot, on the owner's Approve press or message for a task it owns, adds `--approval-ref <press or message id>` (required for a bot, recorded as given) |
| Blocker resolved | `axe task set <id> --state pending --note "<what changed>"` |
| Needs another task first | `axe task wait <id> --on <ids> --note "<why>"` |
| Timed wait | `axe task wait <id> --for 15m\|--until <time> --note "<what to check>"` (sized as above) |
| Evidence | `axe task note <id> "<command and key output>"`, `axe task artifact <id> <url>`; a file: `axe blob add <file> --link 7d` prints its sha256, then a signed link to record |
| Before a non-repeatable step (merge, deploy, migration) | `axe task protect <id> --note "<step>"`; if it fails, do not start the step. After it: `axe task protect <id> --clear` |
| Human attention queue | `axe task list --state escalated` |
| Owner ratings of asks (escalations, cards) | `axe ask list`, `axe ask stats`, `axe ask rate`, `axe ask rec`, `axe ask accept`, `axe ask retro`: [references/asks.md](references/asks.md) |
| Where a repo is cloned from | `axe repo list`; `axe repo set <name> <url> [--default-branch B]` (no credentials in the URL; each host clones with its own Git credentials); `axe repo show <name>`; `axe repo rm <name>` (set and rm are the owner's: a bot or task run gets 403). A machine's `[repos.<name>] url` wins over the registry. `axe repo sync <name>` fetches and fast-forwards the run folder's `repos/<name>` (refused, unchanged, with local changes or commits); bot runs are not fetched at start |
| A long-running program (never a detached process) | `axe service set <name> --command "<cmd>" [--cwd D] [--env K=V] [--restart always\|on-failure\|never] [--owner bot:<name>]` (names are unique on the server; owner `bot:$AXE_BOT` from a bot, required elsewhere); `axe service list [--owner bot:<name>] [--kind daemon\|cron] [--label L] [--all] [--json]`, `show`, `start`, `stop`, `log <name> [-n N]`, `rm`, each by name. The node runs it in its bot's run folder, restarts it with backoff, wakes the bot on a crash loop (then alerts the owner) and before a restart ("Services stop in N s"), and starts it again when it is back (one that exited and was not restarted by its policy stays exited: `stop` then `start` runs it again). Env is stored in plain text: secrets go in sealed forms. A service has no API token unless `--api-token` (a bot's service): then `AXE_TOKEN` acting as its owner bot only. It runs on one node (`--node ID`, required when its bot has several) and never moves by itself: when its bot loses that node it stops until declared again with `--node` |
| A command a bot runs on a schedule on the node (crontab, not a task) | `axe service set <name> --command "<cmd>" --cron "<5 fields>" [--timezone TZ] [--timeout 10m] [--no-catch-up]`: one run per cron time (skipped while the last still runs), killed past its timeout; a timeout or non-zero exit is a `failed` event; missed runs are not replayed beyond one catch-up at node start. `list`/`show` give last run, exit and next run |
| Which harness, model and effort runs work | `axe rule list`; `axe rule add --match <key>=<value> --use [<node>/]<harness\|runtime>[:<model>[:<effort>]]` (keys workload, repo, goal, label, bot, owner, channel; `channel=axe_chat\|telegram\|background` matches bot runs on that channel, with `bot=<name>` for one bot's or alone for every bot's; `--default` matches all; repeat `--use` for ordered fallbacks: a rule picks an ordered list of (node, runtime) tuples and work runs on the first usable one, `<node>/<runtime>` naming one tuple and a bare harness or runtime standing for it on each allowed node in order; a bot's primary and `--backup` are its `bot=<itself>` rule's first runtimes; `--priority` breaks ties); `axe rule rm <id>`; `axe rule log` (runtimes, admission and shared/other-bot rules are the owner's to change: a bot or task run reads them but gets 403 on `runtimes add/login/install/upgrade/retry/rm`, `admission hold/release` and `rule add/rm` outside its own area; a bot, or a run of its task, may set its own `--backup <rt\|none>` on `axe bot set`, add rules confined to its own area — `--match bot=<itself>` (alone or with `channel=`) or `--match owner=bot:<itself>` plus optional `label`/`workload`/`repo` — on enabled runtimes its node reports, and remove any rule confined to its own area including owner-created ones; `axe rule list` shows each rule's owner). With an owner grant of `bot.runtime` on a bot or `*`, it may also set `--agent` and `--backup` and add/remove `bot=<target>` rules (alone or with `channel=`) on the granted bots using enabled runtimes their nodes report. For one item, the same `--use` on `axe task add/set`, `axe routine add/set`, `axe bot wake` (and `wake set`), `axe bot schedule add/set` (`--no-use` clears): its entries go first, the matching rule's follow as fallbacks; `axe rule explain --task <id>\|--bot <name> [--channel <c>\|--context <key>]` shows the source and each tuple with its status (live, offline, full, out, filtered) and the chosen one. Nodes: a bot's work runs only on its owner-approved allowed nodes (`axe bot set --allow-node`, owner-only; a tuple on another node is refused at `rule add` and dropped at resolve time); a bot may add `--match bot=<itself> --use <one of its nodes>/<runtime> ...`; `axe task add/set --node <id>` before a task's first run; a started task stays on its `pinned_node` until `axe task set <id> --unpin-node --reset-session`; `axe task list --node <id>`; `axe bot wake <bot> --node <id>` runs one wake there (the bot's own or the owner's). A run has `$AXE_NODE`; a bot context that moved node starts a fresh session there with `$AXE_NODE_PREV` and a prompt notice: scratch files and secrets from the old node are not there |
| A secret, code or file from the owner (a sealed form is preferred over chat or prompt; if the owner pastes one in chat, follow the bot protocol's "Owner secrets") | `axe form ask --channel chat|tg --purpose "<what for>" --field <name>:<secret\|text\|code\|choice=A\|B\|file>[:required][:env=VAR][:prefix=TEXT][:len=MIN..MAX][:chars=digits\|nospace] --wait` (declare a format for tokens and ids so the page catches bad pastes). `--channel` is required and names where the owner answers: `chat` posts a form card the owner fills in in axe Desktop, in your run's axe chat (`$AXE_BOT_CONTEXT`) or `--chat <id>` (you must be a member; a task run posts as its owner bot); `tg` sends a Telegram button from `--bot <sender>` (a bot that can write to the owner's private chat, e.g. your own `$AXE_BOT` or the task owner's bot). Use the channel the owner is talking to you on; values land as 0600 files in `$AXE_SECRETS_DIR/<name>` (`env=VAR` also on later runs). Read them only in commands (`"$(cat "$AXE_SECRETS_DIR/token")"`), never print them. `--git <host>` stores a git credential the node's clones use (the owner's: a bot or task run asks only for its own bot's or task's secrets, from its own bot). `axe form show\|wait <form>`. To test forms (post-deploy or CI checks), never prompt the owner on Telegram: `axe form ask --channel chat --chat <test chat> ...`, then open the printed link in a browser or `axe form submit` a sealed reply |
| A secret, link or small file to the owner (never in chat as plaintext) | `axe form send --bot <sender> --purpose "<shown in chat, never secret>" --secret-file <f\|-> \| --link <url> \| --file <f> [--ttl 15m]` on the node host: encrypted there to the owner's reply key, sent as an "Open sealed message" button; the owner decrypts it in the form page with a passphrase. Needs the reply key once: `axe form reply-key --bot <sender> --wait` (the owner types a passphrase in a sealed form) |
| Read or change the owner's Axe window (remote control) | `axe rc list` (connected clients); `axe rc show [PATH]` (what it supports, each path's kind and schema, current state, active `rc.leases`); `axe rc set companion.form=side companion.width=420 [--if-rev N]`; `axe rc do search.open`; `axe rc do settings.open section=rules` (any Settings section; `settings.close`); the owner's notification settings, only when asked: `axe rc set settings.rules.telegram=false` (`axe rc show settings.rules`, `settings.notifications`); several steps in one call: `axe rc run 'set companion.form=side' 'do workspace.pane.open widget=axe.pulse' 'wait @2.paneId timeout=5'` (`@N.field`: that field of step N's result; exits 1 naming the step that failed, earlier steps stay); every answer ends with the window as it is now; a short question at the window, answered in the same run: `axe rc ask 'Which side?' --buttons "Left=left,Leave it=no" --on left='set companion.side=left' [--text HINT] [--at chat]` (one at a time; unanswered after a minute it moves to the chat and a press there wakes the bot); `axe rc do ui.highlight at=message-box caption="..."`; `axe rc do chat.open chat=ID [message=ID]`; `axe rc do chat.draft text="..."` (never sent, never over the owner's text); `axe rc end` (end your run's lease; you can take control again); `axe rc watch [PATH…]` (SSE stream of initial `snapshot`, 50 ms coalesced `patch` and `lease` events, ending with `offline` on disconnect); `--client <name\|id>` (or `$AXE_RC_CLIENT`) with several; `--reason "..."`; `--json`. The server only relays: Desktop validates (`rc_invalid`, `rc_unknown`) and owns all policy (owner calls apply directly; task runs get `rc_denied`; bot runs request owner consent — once, this run, or always, with screenshots separately — with a driving indicator, 2 s human-input pause, ⌘. takeover and 10 s Undo). Not connected: `rc_offline` at once, nothing queued |
| The owner needs the web portal (every page and read needs a sign-in) | `axe web login-link` prints a one-time link (10m, `--ttl` up to 1h) that sets a 30-day session in the browser that opens it; `--tg --bot <sender>` sends it sealed instead (as `axe form send`); `--next board` (with `--bot`) lands on that bot's Board tab. The owner's credential only (a bot or run gets 403). Never send the token |
| Which logins (runtimes) the node has and their health | `axe runtimes list` (`--json`): each runtime's harness, state (ok, limited until T, needs_login, degraded, disabled, not_installed with the reason when its CLI is missing or outside axe's pinned line, installing while the node installs it; "not logged in" when it never logged in, `never_logged_in` in `--json`), last failure and quota; a never-checked runtime takes no run before its login probe passes; Telegram `/runtimes` and the portal's Runtimes view: the list with *Log in* / *Re-login* (a sealed form for a token or a provider's API key, or a device sign-in) and *Remove* (confirmed; refused with live runs) per runtime, and *Add* for every harness (Claude, Codex, Antigravity, OpenCode, Pi; next free name, its own login dir, kept in `[runtimes] dir`; removed again when its first login fails, when its login panel is cancelled, or when no login passed before its form expired: 20 minutes after the add with no login started); *Install* for a missing CLI. The node installs each runtime's CLI at axe's pinned version itself (`axe runtimes install <runtime>`), and `axe runtimes upgrade [RUNTIME]` moves it to the latest release in its pinned line (never automatic) |
| Cheaper routine runs | Routine template fields `pre_check` (a command; exit 0 marks the task done with no agent), `model`, `effort` and `skills` (the only skills in the run folder): [references/routines.md](references/routines.md) |
| Write or revise a doc | `axe doc set <path> [file] -m "<why>"` (`--base <version>` refuses the write if the doc moved since). By default, revise a doc by setting the same path again: each write is a new version and the old ones stay readable, so do not create a copy with a suffix (`plan-v2.md`, `design-final.md`, `rfc-old.md`), even to keep the old text for comparison (give its version id instead). History stays with the path: `axe doc log <path>`, `axe doc diff <path> [from] [to]`, `axe doc show <path> --version <v>`, and the web portal's doc page lists versions and diffs. The owner or a bot's conduct may override this default |
| A doc comment to handle (`axe doc comment list <path>`) | Put the content in the doc (`axe doc set`); reply or resolve in one short line (done, resolved, "changed in section X"): `axe doc comment reply <id> --body ...`, `axe doc comment resolve <id> --note ...`. Comments notify no one: acks, progress and results go to the owner's notified channel (a task's notes and its owning bot's chat), never in a thread |
| Attached knowledge | `axe doc attach <path> <global\|label:l\|owner:o\|repo:r>`; a run folder holds each attached skill whole under `skills/<name>/` and lists docs by name and description (load a body with `axe doc show <path>`); `axe context explain <id>` shows what a task's run includes and why; `axe doc rm <path> [--detach]` removes a doc or folder (history kept). A bot or task run attaches, detaches and changes attached skills only on its own bot (`owner:bot:<itself>`); any other scope and `policy/` need the owner's `axe iam grant bot:<name> --perm doc.attach --on <scope\|policy>`, which the 403 prints: ask for it instead of retrying |
| A widget (a live view in the owner's Axe Desktop canvas, shared with everyone on the instance) | `axe widget init <dir>` (starter `manifest.json` + `index.js`: one self-contained ES module `mount(root, host)` that reads data-hub views, no network); `axe widget dev <dir>` (publish, open it in a Desktop pane, republish and remount on every save); `axe widget publish <dir> -m "<why>"` (bundle blob + `widgets/<id>/manifest.json`); `axe widget pack <dir>` (check only, no server); `axe widget list`; `axe widget rm <id>`. The owner opens it from ⌘K's **Widgets** filter or a `widget:<id>` ref in chat (write `widget:<id>` in `axe chat send` text, or `--ref widget:<id>`: a pill that previews it live; Telegram gets a link), a bot through RC `axe rc do workspace.pane.open widget=<id> manifest=doc:widgets/<id>/manifest.json` |

Escalation classes: `decision` is a legitimate human call (product, risk,
authorization); `capability` means the worker lacked tooling, context,
instructions or verification; `coordination` means scheduling, ordering or
recovery failed; `runtime` means axe or the infrastructure failed.

Node task sessions and the node cannot approve a task. A bot approves only
a task it may change (the owned-work gate), with `--approval-ref` naming the
owner's press or message; the ref is recorded, not verified.

Bots are a separate primitive with their own commands under `axe bot`
(and `axe tg` for the Telegram gateway); see `axe bot --help` and
`axe tg --help`. A bot follows a task with `axe bot watch <task>`, or all
tasks it owns with `axe bot subscribe --owned-wake done,escalated`; `axe bot
subscribe --label L` follows the tasks, routines and services carrying label
`L` (`--all` everything). Service and
routine events use the same commands: `axe bot subscribe --service NAME
--wake started,stopped,failed,crash_loop,run_finished` or `--routine ID --wake
fired,failed` (`--all-services`, `--all-routines`; `unsubscribe` takes the
same flags); a new service or bot-owned routine starts subscribed to its
failures. To rename a bot
and keep its work and data: `axe bot rename OLD NEW --why "..."` (refused
while it runs, so a bot renames itself from one of its tasks; IAM access does
not move: the bot is owner-only and without its extra grants until the owner sets
them again). The old name stays
reserved, and the Telegram bot keeps talking for it without a config change.
To retire a bot and keep all its data: `axe bot archive NAME` (refused while
it owns open work, which the error lists; `--transfer-to bot:OTHER` gives it
all to another bot first; kills its live run, cancels queued wakes, pauses
it, its schedules and Telegram channel, and hides it from `axe bot list`;
`--all` shows it);
`axe bot unarchive NAME` turns back on only what archiving turned off.
To rename a label everywhere (tasks, bots, goals, services, routines,
subscriptions, rules, and the `OLD/` docs and `label:OLD` attachments at
once): `axe label rename OLD NEW --why "..." --dry-run`
first, then without `--dry-run` (labels are shared; refused while a task
carrying it runs). The old name is not kept as an alias.

Bots pursuing goals: see [references/goals.md](references/goals.md).

## Rollout interruptions

A node rollout (a bounded drain) aborts unprotected runs after
`drain_abort_seconds` (default 15 minutes) and resumes them in the same session
with no run budget spent. A run told it was interrupted must re-check real
state (PR, deploy record, worktree) before repeating any step. Protect only the
non-repeatable step, not the whole run.

## Spec format

The spec is the session's pinned working plan: what to deliver, how, what is
authorized in advance and where to stop for a human.

```markdown
## Outcome
<observable end state, one or two sentences>

## Verify
<commands or checks that prove the outcome, and the evidence to record>

## Plan
<optional: the approach as ordered steps; a human gate sits at its step>

## Context
<optional: links, constraints, related tasks, recorded decisions>

## Deliver
target: <a delivery target the project defines>
done-when: <the observable state that completes the task, e.g. "PR merged">
approval: none | owner — <before which step, and the evidence to present>
<param>: <value>
```

Outcome and Verify are required. Without `## Deliver`, the project's default
applies.

The session does everything the spec covers without asking: the Plan's steps,
routine choices delegated to it and, with `approval: none`, shipping. It stops
only at a named gate (`approval: owner` waits for `axe task approve`) or for
something the spec does not cover, after finishing the independent work.

## Where axe runs

`axe server` owns the database and serves the HTTP API; every other command,
including `axe node`, is a client of it.

| Setting | Source |
|---|---|
| Server address | `$AXE_SERVER` (default `http://127.0.0.1:8790`) |
| Write token | `$AXE_TOKEN`, or the file at `$AXE_TOKEN_FILE` (default `~/.config/axe/token`); `axe token create` mints a per-device API key |
| Config | `$AXE_CONFIG` (default `~/.config/axe/config.toml`) |

Node task sessions have `AXE_ACTOR=agent`, `AXE_SESSION`, `AXE_TASK`,
`AXE_SERVER` and `AXE_WORKTREE` (the task's run workspace) set. Bot sessions have
`AXE_ACTOR=bot:<name>`, `AXE_BOT`, `AXE_BOT_RUN`, `AXE_SESSION` and
`AXE_WORKTREE`, and no `AXE_TASK`. Each run also gets its own `AXE_TOKEN`,
which ends with the run: writes are recorded as the run's own actor (naming
another is refused), and the node's routes and `axe token` are refused.
A run controls only its own bot (a task run: the bot that owns its task).
It may wake and message another bot that is open to local bots (the `axe
bot add` default); an owner-only bot (`--owner-only`) takes neither. A 403
naming `missing_perm` on another bot is that bot's policy, not a fault: ask
the owner for `axe bot access allow <bot> <you>` instead of retrying. `--owner-ref "msg #873"`
on a goal, bot or label change names the owner's message behind it: optional and
recorded as given, never checked. Approvals, login links,
backups and `axe bot add` are the owner's alone: a run gets 403. A run
whose own token cannot be minted does not start; services and `pre_check`
get no `AXE_TOKEN*`.

In a Claude Code task session, notes, spec edits and other changes someone
else makes to the task arrive after your next tool call
(`axe task inbox --hook post-tool`, installed in the run folder's
`.claude/settings.json`). They may amend or cancel your work: re-read the spec
before continuing.
