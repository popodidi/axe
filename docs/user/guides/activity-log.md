---
title: "Local activity log"
description: "What axe records about itself on your machine, where it is, how to read it and how to turn it off. Nothing is sent."
---

`axe server`, `axe node` and `axe mono` keep a small log of their own work:
how often each operation ran, how long it took and what failed. It helps you,
or an agent you ask, find out why something was slow or broke.

**It stays on your machine.** axe has no code that sends it anywhere.

## Read it

```sh
axe telemetry inspect          # one line per entry, oldest first
axe telemetry inspect --json   # one JSON object per line
```

Run it on the machine whose log you want: the server and each node keep their
own. The first line says whether recording is on and where the files are. The
counts are per hour and include the current hour so far, up to a minute late.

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
| `machine` | The node's CPU, memory, disk, load and network: hourly average and peak |
| `log`, `panic` | Warnings, errors and crashes, by the line of axe's source code that raised them |
| `process` | axe's version and commit, uptime, CPU time and peak memory |

Each has one entry per hour. An error, or a call slower than 500 ms, also gets
an entry of its own (`op_single`, `http_single` and so on), at most 60 a
minute.

An entry holds only numbers, yes or no, and names from fixed lists in axe's
code. A name that is not on its list is recorded as `other`. Prompts, messages,
error text, file paths, URLs, commands and the names of your bots, tasks and
repos are never in it: no field could hold them. Every field and list is in
`crates/axe-core/src/telemetry/events.json`.

## Where it is, and for how long

The files are in `~/.local/state/axe/telemetry` (`[telemetry] dir`), readable
only by your user. An entry is deleted after 7 days, and all files together
stay under 50 MB: the oldest go first. You can delete the folder at any time;
axe makes it again when it next starts, and entries until then may be lost.

axe writes them in the background. When the disk is full or the folder cannot
be written, entries are lost and nothing else changes.

## Turn it off

Either one is enough, on each machine:

- in the config file (`~/.config/axe/config.toml`):

  ```toml
  [telemetry]
  enabled = false
  ```

- `DO_NOT_TRACK=1` in the environment of `axe server`, `axe node` or
  `axe mono`.

Restart axe after the change. What is already there stays readable until it is
7 days old; delete the folder to remove it at once.
