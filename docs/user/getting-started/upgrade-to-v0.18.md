---
title: "Upgrade to v0.18"
description: "What v0.18.0 removes, what it still keeps for Axe apps and CLIs from v0.14 on, and what to use instead."
---

**A server now works with the Axe apps and CLIs of the last two weeks of minor
releases.** A v0.18 server works with v0.14 and newer, so you do not have to
upgrade them together. Nodes older than v0.17 stay paused, as with v0.17.

Before you upgrade, delete `push_dispatch` from the config of the server and
of every node. Back up the database before upgrading the server. Schema 66
adds indexes for retro cards. Returning to the previous server requires
restoring the backup.

## Bots attach docs only to themselves

A bot, or a run of its task, now attaches and detaches docs and skills only on
itself. On `global`, a label, a repo or another bot it gets a 403, and so does
a change to a skill or bundle prompt attached there or to anything under
`policy/`. What is attached now stays attached and keeps reaching runs, and
your own commands work as before.

If your bots maintain shared skills, allow each one once, per scope:

```sh
axe doc list --scope label:web                              # what the scope has
axe iam grant bot:ops --perm doc.attach --on label:web
```

The refusal prints the exact command. Run the grant after you upgrade the
server: v0.17 does not know the permission. No schema change comes with it. See
[Delegating doc scopes](../reference/api.md#delegating-doc-scopes).

## Removed names

| Old | New |
|---|---|
| `[node] push_dispatch`, `[dispatcher] push_dispatch` | Delete the line: the server always pushes work. v0.17 warned about it; **v0.18 refuses the config and does not start** |
| Node operation `rule_import` (between node and server) | None: a v0.17 node no longer sends it; add rules with `axe rule add` |

## Deprecated names

They still work, for Axe apps and CLIs from before v0.17. A later release
removes them, so replace them in your scripts.

| Old | New |
|---|---|
| `POST /api/claim` (the v0.16 CLI command `task claim`) | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `POST /api/subscriptions/remove` | `DELETE /api/subscriptions` with the same body |
| `GET /api/bots/{bot}/services` | `GET /api/services?owner=bot:NAME` |
| `heartbeat_seconds` in `GET /api/bots/{name}` | None: it is always 0 |
| `heartbeat` when adding a bot (only null is accepted) | None: leave it out; use `axe bot schedule add` |
| Portal path `/runtimes` | `/settings?section=runtimes` |

## New: a daily version check

v0.18 is the first version that sends us something: once a day the version and
the system, and crashes, without an id and only after a notice. A server or node
that runs as a service writes the notice to its log. To send nothing from the
first start on, set `DO_NOT_TRACK=1` in the environment of the server and of
every node. To keep the local activity log and only send nothing, use the config
instead, once v0.17 is stopped (it refuses the key):

```toml
[telemetry]
send = "off"
```

[What is sent](../../../telemetry/README.md) has every field.

## Nodes of protocol 3

A node below protocol 4 gets no work from the moment it registers. v0.17 made
an exception for builds between v0.16 and v0.17 that spoke protocol 3 and were
already pushed all of their work; they now pause as a v0.16 node does. Upgrade
them: [what a paused node looks like](upgrade-to-v0.17.md#upgrade-the-server-and-its-nodes).
