---
title: "Upgrade to v0.18"
description: "What v0.18.0 removes: the API routes, config key and portal path v0.17 kept only for v0.16 clients, and what to use instead."
---

v0.18.0 deletes what v0.17 kept only so that v0.16 clients went on working.
A v0.17 CLI, node and Axe Desktop use none of it. **Upgrade a v0.16 CLI, node
or Desktop before the server, or right after it.**

Before you upgrade, delete `push_dispatch` from the config of the server and
of every node, and look for the old routes in your scripts.

## Removed names

| Old | New |
|---|---|
| `[node] push_dispatch`, `[dispatcher] push_dispatch` | Delete the line: the server always pushes work. v0.17 warned about it; **v0.18 refuses the config and does not start** |
| `POST /api/claim` (the v0.16 CLI command `task claim`) | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `POST /api/subscriptions/remove` | `DELETE /api/subscriptions` with the same body |
| `GET /api/bots/{bot}/services` | `GET /api/services?owner=bot:NAME` |
| `heartbeat_seconds` in `GET /api/bots/{name}` | None: it was always 0 |
| `heartbeat` when adding a bot, null included | None: leave it out; use `axe bot schedule add` |
| Node operation `rule_import` (between node and server) | None: a v0.17 node no longer sends it; add rules with `axe rule add` |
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
