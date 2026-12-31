---
title: "Upgrade to v0.18"
description: "What v0.18 removes, what it still keeps for Axe apps and CLIs from v0.14 on, and what to use instead."
---

**A server now works with the Axe apps and CLIs of the last two weeks of minor
releases.** A v0.18 server works with v0.14 and newer, so you do not have to
upgrade them together. Nodes older than v0.17 stay paused, as with v0.17.

From a release before v0.17, follow [Upgrade to v0.17](upgrade-to-v0.17.md)
first.

v0.18.1 is the first release of v0.18: v0.18.0 was tagged but never published.

## Upgrade, step by step

An agent can follow these steps. Upgrade the server first, then the nodes.
`axe mono` is one process: steps 1 to 5 are all it needs.

1. On the server host and on every node, look for the removed config key, and
   delete each line it finds. v0.18 does not start with it:

   ```sh
   grep -n push_dispatch "${AXE_CONFIG:-$HOME/.config/axe/config.toml}"
   ```

2. Back up. This is the only way back: v0.18 moves the database from schema 65
   to 66 (three indexes for weekly retros, no data is rewritten), and v0.17 does
   not open the result.

   ```sh
   axe backup ./axe-backup
   ```

3. To send nothing from the first start on, set `DO_NOT_TRACK=1` in the
   environment of the server and of every node now
   ([what is sent](#new-a-daily-version-check)).
4. Upgrade the server ([Install](install.md)), start it and check it:
   `axe --version` on its host prints 0.18.1, and `GET /api/version` reports
   `"protocol": 5` and `"min_node_protocol": 4`.
5. If a bot keeps shared skills or docs up to date, allow it once
   ([below](#bots-attach-docs-only-to-themselves)).
6. Upgrade each node when it suits you: `axe upgrade` on its host, then restart
   it. A node with `[node] auto_upgrade = "match"`, one in a container and the
   one in Axe (macOS) upgrade as with v0.17. v0.17 nodes keep working. Protocol 5
   only adds the limits of single Claude models to what a node reports, so a
   v0.17 node does not show them.
7. Check: `axe node list` shows every node live.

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
| `POST /api/claim` (the v0.16 CLI command `task claim`; from v0.20 not with a node key) | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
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
