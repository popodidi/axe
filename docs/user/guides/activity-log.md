---
title: "Local activity log"
description: "What axe records about itself on your machine, where it is, how to read it, what of it can be sent and how to turn it off."
---

`axe server`, `axe node`, `axe mono` and [Axe (macOS)](desktop.md) keep a small
log of their own work: how often each operation ran, how long it took and what
failed. It helps you, or an agent you ask, find out why something was slow or
broke.

**The log stays on your machine.** From v0.18 on, axe sends a small part of it
unless you turn that off, and more only if you say yes, always after it told or
asked you: [What can be sent](#what-can-be-sent). The
[public event list](../../../telemetry/events.proto) has every field.

## Read it

```sh
axe telemetry inspect          # one line per entry, oldest first
axe telemetry inspect --json   # one JSON object per line
axe telemetry inspect --since 10m                     # the last ten minutes
axe telemetry inspect --since 2026-12-24T05:10:00Z --until 2026-12-24T05:15:00Z
```

Run it on the machine whose log you want: the server and each node keep their
own. The first line says whether recording is on, where the files are and what is
sent where. The
counts are per hour, carry the time the hour started, and include the current
hour so far, up to a minute late.

```text
2026-12-24T05:00:00Z server op caller=owner count=12 cpu_ms=9.1 max_ms=4.2 ms=14.8 op=task.list outcome=ok under_10ms=12
2026-12-24T05:12:41Z node call_single method=POST ms=5003.1 node_op=none outcome=unreachable route=/api/dispatcher/admission status=0
```

## What is recorded

| Entry | What it counts |
|---|---|
| `op` | Each server operation by its id (`task.add`), the kind of caller (owner, bot, run, node) and the outcome |
| `http` | Requests by method, route template (`/api/tasks/:id`) and status |
| `stream` | Long-lived connections: opened, closed, most open at once |
| `db_wait` | Waits for a database connection |
| `job` | Passes of the background jobs, and how many logged a warning |
| `call` | The node's calls to its server, by method and route template |
| `child_start`, `child_exit` | Programs axe started, by kind (`task_run`, `bot_run`, `service`, `git`), and how they ended |
| `agent_run` | Agent runs that ended, by agent tool, model, what started them (`chat`, `schedule`, `wake`, `task`), new or resumed session, and outcome. How long they took, how long a bot took to its first and last reply, and the length of replies, system prompt and tokens are [ranges](#how-fast-bots-answer) |
| `scale` | Once a day, how many bots, routines, services, nodes and tasks the server has, and how many were active: [ranges](#how-much-there-is) |
| `machine` | The node's CPU, memory, disk, load and network: hourly average and peak |
| `log`, `panic` | Warnings, errors and crashes, by the line of axe's source code that raised them |
| `critical` | What stopped axe from working: the database did not open, the disk was full, the server did not answer for an hour, no agent could be started, axe did not start, an upgrade failed |
| `process` | axe's version and commit, uptime, CPU time and peak memory |

Axe (macOS), shown as `desktop`, records:

| Entry | What it counts |
|---|---|
| `ipc` | Calls from the window to the app's core, by channel |
| `hub_action` | What you did to the data the window shows, by type (`sendMessage`, `markRead`) |
| `press` | Mouse presses, by how far each got (below) |
| `shortcut` | Key chords the app acted on, by name (`search`, `new_tab`). No other key is looked at |
| `window` | The app became active or inactive; its window got or lost focus, was shown, hidden, minimized or closed |
| `remote_control` | [Remote control](desktop.md#5e-remote-control) that started and ended, and why |
| `pane` | Panes opened, closed, shown and hidden, by type, and how long each was visible. A store widget is only ever `custom` |
| `freeze`, `slow_input` | The window stood still for 100 ms or more; input that took 200 ms or more to show |
| `error`, `crash` | Errors nothing handled, by their place in the app's own scripts, and processes of the app that ended by themselves |
| `critical` | An update that did not download |

Each has one entry per hour. An error, or a call slower than 500 ms, also gets
an entry of its own (`op_single`, `http_single` and so on), at most 60 a
minute.

### How fast bots answer

The server writes `agent_run` when a run ends. It counts how many were in each
range, never the time or length itself:

```text
2026-12-31T15:00:00Z server agent_run count=2 first_reply_under_10s=1 first_reply_under_15s=1 harness=claude-code input_under_200k=2 last_reply_under_45s=2 model=claude-opus-5-6 outcome=ok output_under_1k=2 prompt_under_80kb=2 ran_under_1m=2 reply_under_100_chars=2 reply_under_600_chars=2 session_kind=resumed trigger=chat
```

- A range starts where the one before it ends: `last_reply_under_45s` is 30 to
  45 seconds.
- **An answer** is what the bot sends in the chat after your message and before
  your next one, while the run that took your message goes on. Messages you send
  together, before the bot answers, count as one, timed from the last of them.
- **The last reply** is the last message of the answer within 30 minutes of your
  message. What a later run sends does not count. `no_reply` counts messages that
  got no answer.
- What axe does not know is left out: an agent tool that reports no tokens has no
  `input_` and `output_` fields and no model, and only bots have a system prompt.

### How much there is

Once a day (UTC), soon after midnight or when it next starts, the server writes
one `scale` entry for each kind of thing it has:

```text
2026-12-31T00:00:00Z server scale active=2 count=1 item=bot total=3_to_5
2026-12-31T00:00:00Z server scale active=0 count=1 item=routine total=1
2026-12-31T00:00:00Z server scale active=none count=1 item=node total=1
```

- `total` is how many there are and `active` how many of them did something in the
  24 hours before. Both are ranges: `0`, `1`, `2`, `3_to_5`, `6_to_10` and so on up
  to `over_5000`.
- **Active** is a bot that ran; a routine, or a schedule of a bot, that fired; a
  service that was up or ran; a task an agent ran on. Nodes have no `active`.
- `routine` counts the schedules of bots too. Archived bots and routines and removed
  nodes do not count. Paused ones and finished tasks do.
- A kind that axe could not count has no entry that day.

### The last hour in Axe (macOS)

Axe (macOS) also keeps its single events in order for **one hour**, at most
2 MB of them: every press, shortcut, action, pane, window and remote-control
change, with its time to the millisecond. So "I clicked and nothing happened"
can be looked up right after:

```text
2026-12-24T05:12:41.120Z desktop press_single app_active=true button=left control=none press=7 stage=received view=app window_focused=true
2026-12-24T05:12:41.121Z desktop press_single app_active=true button=left control=sidebar-chat press=7 stage=pointer_down view=app window_focused=true
2026-12-24T05:12:41.196Z desktop press_single app_active=true button=left control=sidebar-chat press=7 stage=pointer_up view=app window_focused=true
2026-12-24T05:12:41.196Z desktop press_single app_active=true button=left control=sidebar-chat press=7 stage=click view=app window_focused=true
```

`press` numbers the presses. The last `stage` a press has is where it stopped:
`received` (a view of the window got it), `pointer_down`, `pointer_up`,
`pointer_cancel` or `click`. `control` is the fixed id of the button at or around that place,
`unknown` when it has none. The button's text and the pointer's position are
not recorded.

`view` is what got the press: the `app` itself, a `browser` pane or a store
`widget`. Of a press inside a web page or a store widget only that is recorded,
and nothing else that happens in there. A press that macOS never hands to Axe,
such as the one that only brings its window to the front, leaves no entry.

An entry holds only numbers, yes or no, and names from fixed lists in axe's
code. A name that is not on its list is recorded as `other`. Prompts, messages,
error text, file paths, URLs, commands and the names of your bots, tasks and
repos are never in it: no field could hold them. Every field and list is in
`crates/axe-core/src/telemetry/events.json`, and Axe (macOS)'s in
`desktop/src/shared/telemetry-events.json`.

## Where it is, and for how long

The files are in `~/.local/state/axe/telemetry` (`[telemetry] dir`), readable
only by your user. An entry is deleted after 7 days, and all files together
stay under 50 MB: the oldest go first. You can delete the folder at any time;
axe makes it again when it next starts, and entries until then may be lost.

axe writes them in the background. When the disk is full or the folder cannot
be written, entries are lost and nothing else changes.

## What can be sent

The [telemetry README](../../../telemetry/README.md) says what each level sends
and how often, what is never collected and how long it is kept, and links the
whole list. Axe (macOS) opens it from **Settings → Privacy → See what is
sent**, and `axe telemetry status` prints its address: always the list of the
version you run. In short: **Basic** (the version, once a day, and crashes) goes only
after axe showed you a notice, **Usage** (hourly counts and timings, ranges for
agent runs, and once a day [how much there is](#how-much-there-is)) only after you said yes. The
[update checks](../../../telemetry/README.md#update-checks) of Axe (macOS) are
separate: they go on when all of this is off, and are counted as totals for a
day, with no id.

```sh
axe telemetry status               # the switches, and when data was last sent
axe telemetry set usage on         # or off; also: basic
axe telemetry ask                  # the question about Usage, if it is open
axe telemetry inspect --outgoing   # the uploads that wait, as they will be sent
```

`axe init`, `axe setup`, `axe server`, `axe node` and `axe mono` say so once. On a terminal they also ask about Usage; an
empty answer is no answer, and axe asks once more after 7 days. A service or a
script is not asked, and Usage stays off; what a service wrote to its own log
is shown again by your next command or by Axe (macOS). Axe (macOS) says and asks this in its
own window ([Privacy](desktop.md#6c-privacy-and-problem-reports)), and only the
user can turn these on: `axe telemetry set` and `ask` refuse a task or bot run.

An axe server passes on the Usage of its nodes and of the Axe (macOS) apps
connected to it. When the destination or the server cannot be reached, uploads
wait on disk (at most 7 days and 10 MB for each part of axe) and nothing else
changes; axe's own log has one line when that starts and one when it is over.

To keep the log but send nothing, set `send = "off"`; `send = "basic"` never
sends Usage, whatever a user answered. On a server it also stops passing on
that of others, and the apps and agents of its users send no more than it
allows. See [`[telemetry]`](../reference/config.md).

## Report a problem

```sh
axe report new --text "The task list stays empty after a restart"
axe report show AX-7K2M            # everything that is in it
axe report open AX-7K2M            # open it as a GitHub issue
axe report list                    # every report on this machine
```

`axe report open` opens a new GitHub issue in your browser, with the report
filled in. Without a browser it prints the link. The issue is public once you
submit it there; axe posts nothing itself. For a security problem, use the
[private form](https://github.com/popodidi/axe/security/advisories/new)
instead.

A report has your words and the version and system (`--no-system` leaves them
out). `--activity` adds the last hour of this log. A log that is too long for a
link is saved to a file, for you to drag into the issue. Reports stay on your
machine for 90 days.

An agent prepares one with `axe report draft --text`: it waits in the chat
behind a **Review** button, or in **Settings → Privacy** of Axe (macOS). Only
you can open the issue.

## Turn it off

Either one stops the log and all sending but
[update checks](../../../telemetry/README.md#update-checks), on each machine:

- in the config file (`~/.config/axe/config.toml`):

  ```toml
  [telemetry]
  enabled = false
  ```

- `DO_NOT_TRACK=1` in the environment of `axe server`, `axe node` or
  `axe mono`. Axe (macOS) also takes it from your login shell (`~/.zshrc`).

The request and database counts on the server's [`/metrics`](../reference/config.md)
come from the same recording. They stay in memory and go on when the log is
off: `[metrics] enabled = false` is their switch.

Axe (macOS) reads the same config file for its own log. The local server and
node it runs for a profile have a config file each, in the profile's folder
([Axe (macOS)](desktop.md#5-menu-bar-tray-and-launchd-daemons)): set it there
too.

Restart axe after the change. What is already there stays readable until it is
7 days old; delete the folder to remove it at once.
