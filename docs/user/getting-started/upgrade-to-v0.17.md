---
title: "Upgrade to v0.17"
description: "What v0.17.0 removes since v0.16, and what to use instead."
---

v0.17.0 removes commands and API routes that had no known use. Before you
upgrade, look for the old names in your scripts, services and agent
instructions, and replace them.

## Removed names

| Old | New |
|---|---|
| CLI command `task claim --by NAME` | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `GET /api/overview` (operation `meta.overview`, MCP tool `meta_overview`) | `GET /api/tasks?state=blocked` and `?state=escalated`, `GET /api/runs?live=1`, `GET /api/bots`, `GET /api/admission` |

`POST /api/claim` stays, so the `task claim` command of a v0.16 CLI still
works against a v0.17 server.
