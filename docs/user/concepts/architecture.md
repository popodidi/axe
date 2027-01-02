---
title: "Architecture"
description: "The server, CLI, node and dashboard, and how the node selects, runs and supervises work."
---

| Piece | What it does | Code |
|---|---|---|
| Server | Sole owner of the database; HTTP API, change stream, routine and schedule ticks, Telegram gateway | `server.rs`, `db.rs` |
| CLI | HTTP client; rides out a server restart by retrying with one request id per write, so a write is applied once | `cli.rs`, `client.rs` |
| Node | Holds a lease on the server, claims ready work, supervises agent processes, relays their logs | `dispatch.rs`, `remote.rs`, `agent_proc.rs` |
| Remote control | The server relays `axe rc` calls asynchronously to a client connected over the chat WebSocket with `?rc=1` (Axe Desktop), keeps only the connected client list and in-memory active run ids for run-end cleanup, and forwards cancel/run-end lifecycle signals; the client owns what it exposes, validation and who may change what ([Remote control](../reference/api.md#remote-control)) | `axe-service` `rc_ops.rs`, `axe-server` `server/rc_hub.rs`, `desktop/src/main/rc/` |
| Dashboard | Next.js UI over the GET API, read-only but for the writes `portal_write` lists (`axe-server` `server.rs`); a browser's visible tabs share one change stream, hidden tabs hold none and catch up when shown | `web/`, `web/lib/shared-stream.ts` |

Paths in `crates/axe-core/src/`, `crates/axe-service/src/`, `crates/axe-telegram/src/`, `crates/axe-node/src/`, `crates/axe-server/src/` or `crates/axe/src/` (a file is in one) unless noted.

**Node.** `axe node` (formerly the dispatcher) is the server's
worker on one machine. Wire names keep `dispatcher` (the event actor,
`/api/dispatcher/*`, `dispatch:` claims, `dispatcher.key`). Each node holds its own
server-issued lease (any number at once, [Nodes](../reference/api.md#nodes));
its operations go through a journaled, replayable endpoint so a retry after an
outage is applied once (`remote.rs`). Replies are kept for replay for 1 h
(activity updates, safe to apply twice, and run tokens are not kept); a resend the node sent
more than 50 min earlier with no kept reply gets 409 and the node must
reconcile. While the server is unreachable it
admits nothing and keeps workers running; a node that cannot reach it at
start keeps trying (1 s, doubling up to 30 s, each try a log warning)
instead of exiting, and a node that stops before it connects logs why
(an `ERROR` line ending `stopped: <cause>`) and exits non-zero. A node that finds unresolved
runs refuses to start until `axe node --reconcile-note '<note>'` escalates them;
its error names that command and says whether the server's protocol is newer
than the node's (then install a matching node first). That is for a node that
crashed or was killed: what it ran may still be alive. A node that was told
to stop ended all it ran and wrote that down, so what it could not report
(the server was away, or an answer was lost) it settles by itself at its next
start, once the server let it connect (which it refuses while another process
of that node is connected), with the same result: those runs end `reconciled` and their tasks are
escalated.
Its read operations send no change on the stream.
Worker logs stay on the node host and the server relays reads over the
node's WebSocket without storing them (`run_log.rs`, `relay` in `server.rs`).
It relays many queries (log reads, tunnel opens) at once, each with a
request id the node echoes (`axe-server` `server/node_link.rs`).

**Push dispatch and fencing.** A node never asks for work: the server's
scheduler (`axe-server` `server/scheduler.rs`)
offers each ready task or bot wake to the node it is placed on over the
node's WebSocket (`dispatch_task`, `dispatch_bot`), and the node answers
`accepted` or why not (`busy`, `draining`, ...) and reports its free slots
(`node_telemetry`; `axe node --once` asks for one pass with `node_pass`,
answered by `pass_done`). Work a node refused goes to another allowed node at
once, if one can take it; the node that refused gets it again after a delay
that doubles from 1 s up to 60 s, or as soon as what caused the refusal is
gone (a runtime is healthy again, a slot is free, the node takes work again)
or the work's rules change (`server/refusals.rs`). Each offer takes a lease
on the work under a new, ever-increasing fence (`work_leases`, `lease.rs`); the node names that
fence on every operation of the run and on its run token, and any older
fence is refused (409 `stale_fence`), so a unit of work never runs on two
nodes at once. A bot run's lease lasts 60 s and is renewed while the
node's link answers; when it lapses (the node is cut off), the server ends
the run `fenced`, revokes its token and queues its wakes again, and tells
the node to cancel it when the link is back (`cancel_run`). The node kills
its pushed bot runs itself after 45 s with no word from the server
(`axe-node` `push.rs`; time asleep counts, `push::Moment`), before the lease
can lapse or, after a sleep, as soon as it wakes. A task run's lease
lasts as long as its claim or its open run (an agent that moves its task
on with `axe task wait` still ends its run at its fence). After a server
restart, leases are not expired for 60 s while nodes reconnect and report
their live runs (`reattach_runs`); on every reconnect, and every 5 minutes
on a live link, the server ends the node's open task runs it no longer
reports (`reconciled`), so a run end the server never took heals without a
node restart. A run the server made, or whose agent got its token, less than
2 minutes ago is kept, because the report may be older than it. An older one
the node had not started yet ends, and its agent never starts. A node from
before v0.17 that asks for work instead gets HTTP 426 `upgrade_required` and
pauses (`server/node_gate.rs`): it finishes its runs, gets no new work, and
work with another allowed node goes there ([Upgrade to
v0.17](../getting-started/upgrade-to-v0.17.md)).

**Few writes when idle.** A connected node renews its own lease every few
seconds and sends a CPU and memory sample every 15 s, and each request uses a
token. The server keeps these in memory (`live.rs`), answers from there, and
stores them together every 2.5 min and when it stops, so an idle server
writes its database about once in that time. A node's connect, its disconnect
and the end of its lease are stored at once. A server that is killed loses at
most the last 2.5 min of node samples and tokens' last use. Its nodes keep
their leases: one that was connected has 60 s from the server's next start to
be heard again, and one that had gone stays expired.

**Services and voice over the link.** The server pushes the rest of a node's work the same way: its services
(`services`, the whole numbered list, when a declaration, a binding, a
lease or a token setting changes) and each voice message queued for a live
bot run (`voices`). The node writes only status, when it changes: what its
services do (`service_status`, which names the last list it applied) and
its admission report, sent also with each CPU and memory sample
(`[node_metrics] sample_seconds`). Every (re)connect is one full sync:
services, queued voice messages, pending stops and the node's status, so a
change made while the link was down is not lost. The server renews the
node's bot and service leases just before each frame it sends, at least
every 10 s, so a lease always outlasts the node's 45 s self-fence; a moved
service's lease goes to its new node only once the old one applied the last
list and stopped it (`service::Pushed`, `lease::renew`, `push_work` in
`server/scheduler.rs`). Until a node
applied a list that gives the service a fence, it may run it without the server
for good, so that lease never ends by itself (state `running`, not `shared`),
and a move off such a node is refused while it is not connected
(`lease::kept_away`, `service::check_move`). A removed node (`axe node rm`) gets one last, empty list;
its service leases are free once it applied that, or when they end. That is
60 s after the server's last word, and not the node's 45 s: the server does not
know when the node read that word (`lease::leave_services`,
`node_link::dismiss`).

**Tuple routing.** A rule picks an ordered list of (node, runtime) tuples,
and work runs on the first usable one (`crates/axe-core/src/placement.rs`:
`Plan`, `tuples`, `walk`; the scheduler in `axe-server`
`server/scheduler.rs`). Each `--use` entry is either one tuple
(`node/runtime[:model[:effort]]`, e.g. `mac/claude-1`) or a harness
shorthand (`claude-code[:model[:effort]]`) that expands, in place, to every
runtime of that harness on the owner bot's allowed nodes, in allowed order
(`axe bot set --allow-node`), then in the order the node reports them. The
allowed nodes are the ceiling: tuples on other nodes are dropped, and `axe
rule add` refuses an explicit one (403); allowing a node is the owner's, a
bot may write tuples on its own allowed nodes. The scheduler walks the list
and offers the work to the node of the first tuple whose node is connected,
takes work and has a free slot, and whose runtime is enabled, healthy and not
out of quota by its last report; so when every runtime on one node is out,
work falls over to the next node's tuple. A started task keeps only the
tuples on the node it first ran on (`pinned_node`) and waits there; a task
with a requested node (`axe task add --node`) or a wake for one node (`axe
bot wake --node`) keeps that node's. A pinned task whose node has been
offline for 15 minutes (`AXE_PINNED_OFFLINE_SECONDS`) while its owner allows
another node is escalated (`runtime`), naming `axe task set ID --unpin-node
--reset-session`. A bot's resume puts the tuple holding its session first
among its entry's tuples (a higher entry that recovers still wins); a bot
context that lands on a node other than its session's
(`bot_contexts.session_node`) starts a fresh session there (its session
files stay on the other node), with `$AXE_NODE_PREV` and a prompt notice
naming the node it left; every run has `$AXE_NODE`. The chosen node gets the
list projected onto it (`Layers::on` in `runtime_config.rs`) and applies
runtime health once more (`Dispatcher::pick`). When no tuple is usable, the
first live node with room holds the work until one is.

A [Claude model limit](runtimes.md) applies to one family on one login. Both the scheduler and
the node skip held choices, including pins and saved sessions. An entry
that inherits a model uses that model. When the CLI would choose the model,
axe skips the login while any model is held because the default could incur
extra usage. A bot stays on its own list. If every choice is held, a task
waits for the earliest reset. The task log gives the reason and
`axe rule explain --task 42` shows the model and reset for each skipped choice.

`axe rule explain --task N | --bot
NAME` prints the one list: each tuple with its status (`live`, `offline`,
`full`, `out`, `filtered`, and why) and the chosen one. With none chosen it
says what becomes of the work: it waits, and for which node (offline, full,
draining, or in need of an upgrade); a started task resumes its session; or,
when a live node has no runtime for any entry, that node is offered the task
and escalates it. Waiting would hide a rule that can never fit, so give the
task its own `--use` or add the node to a rule.
Beside each log the node keeps when it saw each line, the run's user
prompt and its system prompt or run instructions; the run page's details
(`/api/runs/<id>/meta`, `/api/bot-runs/<id>/meta`) join them with the run's
events and usage (`run_meta.rs`).

**Selection rules.** One resolver, `runtime_config.rs`, merges a run's
layers: the built-in default harness, the rule (the node config's
limits and the most specific stored rule, `axe rule add/list/rm/log`,
`rule.rs`), the use layer and the task
(its `--agent` pin); the node only applies runtime health to the result
(`Dispatcher::pick`). The use layer is a `use` list stored on the subject
itself, the most specific match: a task's (`axe task add --use`), else its
routine's (template `use`), or for a bot the first due wake carrying one
(`axe bot wake --use`, or copied from its schedule's, `axe bot schedule add
--use`). Its entries are walked first and the matched rule's (or the
default harness) after them, so a down or missing runtime falls back down
the same list with the same health handling and failover; it goes before a
bot's rule entries for that run, and a task's `--agent` pin still picks the
runtime and takes the list's model and effort (clear a legacy pin with
`axe task set ID --no-agent`, or `PATCH /api/tasks/{id}` with `{"clear_agent": true}`). When a task carries its own `--use` entry and that entry is picked, its model and effort win over a routine template's legacy `model`/`effort` fields (leaving the routine and occurrences without a task `--use` unchanged). Runs record it as their
rule: `task use (codex:gpt-5) > rule:1 (default)`.
`axe rule explain --task N | --bot NAME` shows what a task or bot resolves to,
with the use layer's source. Stored rules can [prefer an exact runtime](runtimes.md)
by giving its name in place of a harness in `--use`. The use layer on a task,
routine, wake or schedule still names harnesses.
A rule matches workload, repo, goal, label, bot, owner and channel; a bot sees only rules that name it (`bot=`) or a channel.
`channel=axe_chat|telegram|background` matches a bot run by the channel of its context, with `bot=<name>` for one bot's runs there or alone for every bot's; tasks have no channel, so it goes with none of the task-only keys. Each ready context is placed by its own channel's rule (`lease::ready_bots`), so one bot's contexts may run on different nodes at once. A `use` entry's model may be
`provider/model`, which runs only on a runtime with that provider's login
(see [Runtimes](runtimes.md)). With no matching rule, the default harness
(`claude-code`) picks. For a bot's task, the entries of the bot's own rule
(`bot=<name>`) follow it, so a task still runs when the bot works on another
login and the default harness has none.

**Rule owners.** Every rule has an owner (`rules.owner`, `rule.rs`): the
human owner's (every rule from before schema v49, and any the owner adds)
or a bot's. By default a bot, or a run of a task it owns, adds a rule in its
own area: either `bot=<itself>`, alone or with `channel=` (its own model/effort and failover rule), or
`owner=bot:<itself>` plus optional `label`, `workload` or `repo`
(`rule::check_bot_rule`), and each `--use` entry needs a runtime in its node's
last report that serves it and is neither disabled nor still being added
(`rule_runtimes` in `crates/axe-server/src/server.rs`); anything else is
a 403 naming what to ask the owner. It may also remove any rule confined to its
own area (`rule::in_bot_area`: `bot=<itself>` without `owner=`, or
`owner=bot:<itself>` without `bot=`), including owner-created ones; the owner
adds and removes any rule. A bot's primary and backup are the first two
runtimes of its `bot=<name>` rule (`rule::first_targets`); `axe bot set
--agent`/`--backup` edit that rule (`rule::put_bot_target`). A bot may set
its own backup (`axe bot set <self> --backup <rt|none>`) to an enabled
runtime its node reports. A bot walks its rule's entries in order (preferring
its last `session_agent` among healthy siblings, with no cross-harness
spillover). The owner can delegate primary, backup, and `bot=<target>` rule selection on
specific bots or all bots with
[`bot.runtime`](../reference/api.md#delegating-runtime-selection).
With `label.runtime` on a label or `*`, a bot can add or remove a rule
matching that label alone. Such rules stay shared (`rules.owner` is null).
Adding `owner=bot:<target>` for another bot's tasks requires both grants
to add or remove the rule. The target owns a rule added this way.
Runtime management, logins, repos, bot labels, node placement, other shared
rules and the default rule stay the owner's. Ownership does not change selection: a bot rule competes by
specificity, then priority, then age like any other, so
`owner=bot:x,label=writing` (two keys) beats the owner's `label=writing`
for x's writing tasks, the owner's rule still decides every other bot's,
and an owner rule with more keys (or as many and a higher priority, or
newer) wins over the bot's. `axe rule list` and `explain` and
Telegram's `/runtimes` › Routing show each rule's owner (a bare `bot=<name>`
rule populates the bot's own line in Routing).

**Session continuity.** Every later run resumes the first run's session with
the agent's `resume_cmd`. A failed resume with no axe change
retries fresh in the same pass. Prompts are one line (`[prompts]`); the agent
reads the task itself.

**When the node escalates.** A session that exits with its task still
`in_progress`, a task over `max_runs`, a repo with no worktree base, a spawn
failure, an orphaned claim after restart, and a
SIGTERM. Each gets a block note. A run that a quota, prepaid credit, login
or provider failure ended goes back to `pending` with a timed retry instead,
its run refunded and the class named in its note (`failure.rs`, read by the
harness row's log parser, `log_format.rs`).
On quota exhaustion, if normal runtime selection finds a healthy alternative
allowed by the task's rules and pin, the task is eligible immediately instead
of waiting for reset. The exhausted account or model stays limited. Admission checks
still apply, and a different runtime starts a fresh session in the same worktree.
A run that exits cleanly after its own timed wait (`axe task wait --until`
or `--for`) is refunded too, so a task that waits daily never reaches
`max_runs`; crashes and runs that end any other way still count
(`task_policy.rs`).

**A run that outlives its session.** A session can finish (hand its task
back out of `in_progress` and write the harness's final result) while its
process stays alive, waiting on a background process it started. The task's
lease would hold until that exits, so nothing else could run it. Once the
log has ended on the final result for 30 seconds and the task is no longer
`in_progress` under that run, the node stops the process tree: the run
ends `settled`, a note on the task says why, and a timed wait is refunded as
for a clean exit. A bot run whose log has ended on its final result for 30
seconds is stopped the same way and counts as a clean exit. OpenCode writes
no final event, so its runs are never stopped this way
(`LogFormat::settled`, `agent_proc::Settle`).

**Admission.** A task session starts only when a pool slot is free, the
optional resource gate is open, and no admission hold is set
(`admission.rs`). Bots have their own pool and are held only at the resource
gate's hard floor, so a full task queue never delays a bot's reply. Waiting
tasks stay `pending` and spend nothing. Each scheduler pass offers one
ready task per owner: the owner with the fewest tasks in progress goes first,
ties to the oldest ready task, so one owner's backlog never holds back
another's (`db::ready_tasks`). An owner's turn goes to its oldest ready task
that a node can take now (`scheduler.rs` `Places`). One that has to wait does
not hold back the owner's others: a task still leased to a node (pushed to
it, or its last run not yet ended), one whose node is offline, outdated,
draining or full, one a node just refused, or one whose rule fits only such a
node. It keeps its place, and a pinned task still waits for its own node.
Its run limits come from the node's `[[rule]]` matching the task's labels
and owner. `axe admission show`, `axe task show` and
`axe task list` show why; a pause or hold lasting past `[server]
pause_wake_seconds` (10 min) wakes the owning bot of each ready task on that
node once per episode, naming the node and the cause (`server.rs`
`watch_pause`, per node); a node whose runtimes are all down (out of quota,
needing a login) counts as paused too. A node draining for a restart reports
`node draining for a restart (<unit>) since <time>`, one drained by the
server (`axe node drain`) `node drained (axe node drain; ...) since <time>`;
a node that just started
waits one CPU window, reported as `node restarting`, which is not a pressure
pause and wakes no bot.

The optional `[resources]` gate checks free disk space, available memory
and CPU usage on Linux and macOS. Linux uses `MemAvailable` from
`/proc/meminfo`. On macOS, axe estimates available memory from free pages
(including speculative pages), inactive pages and purgeable pages. It
excludes wired and compressed memory. Both platforms measure CPU usage
over `cpu_window_seconds` using changes in the host's cumulative CPU ticks.
Memory and CPU are measured against the node's capacity, the same as
Stats › Node below: under a cgroup memory limit, available is that limit
less its working set; under `AXE_NODE_MEMORY_BYTES`, that limit less the
host's used memory; under `AXE_NODE_CPU_CORES` below the host's cores (and
no tighter cgroup CPU limit), CPU busy is the host's busy cores as a share
of that limit.

**Node observability.** The node samples CPU (cores in use of its capacity:
a cgroup CPU limit, as in a pod, else the host's cores), memory (used of a
cgroup memory limit when set, else of the host total), load, the run
volume's free disk, network bytes per second received and sent on the
host's default-route interfaces on Linux (`/proc/net/route`, `/proc/net/dev`: the
whole host's traffic, not only axe's), and its running runs by kind (task runs per task owner, bot
runs per bot, services and scheduled service runs per bot) and sends them
with its admission report; the server keeps raw samples and 5-minute rollups
per node, stored every 2.5 min and pruned hourly (`[node_metrics]`, `node_metrics.rs`); charts also show the samples not stored yet; `?node=<id>`
picks a node on `GET /api/node/metrics` (else the primary node) and
`GET /api/node/tunnels` (else every node). Sampling is always on;
`sample_seconds` (default 15) sets its interval and `0` is refused. The web Stats › Node tab
shows CPU in cores, memory and disk used in GiB and network in bytes per second and charts them in the viewer's local time (`GET /api/node/metrics`); when the server has [tunnels](../primitives/tunnel.md) on, a Tunnel traffic chart sits next to Network and open tunnels join the Running by kind chart and the Running now by kind table (`GET /api/node/tunnels`, `GET /api/tunnels`; tunnel requests are charted in the Tunnels view), then the runtimes; the Telegram owner command `/node`
shows a node's latest sample ([Bots](../primitives/bot.md#notes-and-fresh-sessions)).
In a sandbox that hides its cgroup limits (as on an Axe Cloud hosted
node), `AXE_NODE_CPU_CORES` and `AXE_NODE_MEMORY_BYTES` cap capacity
([Configuration](../reference/config.md)). Disk is always the
filesystem holding the run folders (`run_root`).

**Rollouts.** SIGUSR1 starts a bounded drain: nothing new is admitted, and
after `drain_abort_seconds` unprotected task runs are stopped and requeued on
the same session. `axe task protect ID` marks the live run as inside a
non-repeatable step (merge, deploy, migration) so the drain waits for it;
`--clear` ends it. `axe task abort ID` force-stops a run remotely and exits zero
only once termination is confirmed. That covers every process the run started,
also in a group or session of its own. macOS does not say which run a
background process belongs to once its parent has exited. For a task it counts
if it has the run's `AXE_WORKTREE` in its environment or, where macOS hides
that (its own programs, such as `sh`), if it works in the run folder, whoever
started it. Others go on running there, for example one that cleared its
environment, a `sh` that left the folder, one of another user (`sudo`), an app
the run opened, and what a bot run left. An admission hold
(`axe admission hold --for 10m`) gives a quiet queue without aborting
anything. It stops all task admission, so it is short: 30 min by default
and at most, or up to 24 h with `--long` and a `--reason`. When it lapses the
holder (its task or bot) is told (`admission.rs` `check_window`,
`lapse_note`). For a non-urgent restart, wait for an idle queue without a
hold and drain only then. The node never exits on version skew: below the
server's `min_node_protocol` it pauses claims and keeps its runs, and `[node]
auto_upgrade` lets it drain, fetch the server's build (a GitHub release, or
the `ghcr.io/popodidi/axe` image of a `main` commit), swap and
re-exec ([Install](../getting-started/install.md#node-self-upgrade)); its
live task runs carry over the re-exec, and only a rollout drain or a
stop ends them.

**Agent environment.** Sessions get `AXE_ACTOR=agent`, `AXE_SESSION`,
`AXE_TASK`, `AXE_SERVER`, `AXE_WORKTREE`, `TMPDIR` (`TMP`, `TEMP`: the
run's own temp folder, [Run workspaces](run-workspaces.md)) and OpenTelemetry
resource attributes tagging the task, its labels, agent and run (`[otel]`). Each run
gets its own token as `AXE_TOKEN`; the node's own key never reaches it.
