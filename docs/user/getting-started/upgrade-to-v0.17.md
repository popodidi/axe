---
title: "Upgrade to v0.17"
description: "What v0.17.0 removes since v0.16, and what to use instead."
---

v0.17.0 removes commands, API routes and portal links that had no known use,
and the handling of data older releases left behind. Before you upgrade, look
for the old names in your scripts, services, bookmarks and agent
instructions, and replace them.

## Removed names

| Old | New |
|---|---|
| CLI command `task claim --by NAME` | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `GET /api/overview` (operation `meta.overview`, MCP tool `meta_overview`) | `GET /api/tasks?state=blocked` and `?state=escalated`, `GET /api/runs?live=1`, `GET /api/bots`, `GET /api/admission` |

`POST /api/claim` stays, so the `task claim` command of a v0.16 CLI still
works against a v0.17 server.

## Old portal links

These links answer 404 or open the task list instead of the page they named:

| Old | New |
|---|---|
| `/doc?path=PATH` | `/d/PATH` |
| `/cost`, `/attention`, `/node` | `/stats/cost`, `/stats/attention`, `/stats/node` |
| `/?view=NAME` | `/NAME` |
| `/?bot=NAME`, `/?goal=NAME` | `/bots/NAME`, `/goals/NAME` |
| `/settings?section=keys` | `/access?section=keys` |

## Old data and messages

| Old | New |
|---|---|
| `/board buttons on` and `off` in Telegram | None: the board pin has no buttons |
| Buttons on Telegram messages sent before they were retired (board, `/runtimes` routing, ratings by kind) | Send `/board` or `/runtimes`, or ask the bot |
| Task directories in `<workspace_root>/.worktrees` | Run folders in `<workspace_root>/.runs`; `axe housekeeping` no longer removes the old directories, so delete the ones you do not need |
| Service logs in `services/<bot>/<name>.log` | `services/<name>.log`; an older log stays where it is, unread |
| Remote control value `companion.form=pill` | `companion.form=hidden` |

The server used to convert each bot's board once, from the format before
v0.6. If you upgrade from a release that old, start a v0.16 server on the
database first.
