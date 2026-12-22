---
title: "Upgrade to v0.17"
description: "Upgrade the server and its nodes together; what v0.17.0 removes since v0.16, and what to use instead."
---

**Upgrade every node with the server.** A v0.17 server gives work only to
v0.17 nodes: a v0.16 node connects, finishes the runs it has and then waits
until it is upgraded ([steps](#upgrade-the-server-and-its-nodes)). The CLI of
v0.16 and Axe Desktop's chat keep working.

v0.17.0 also removes commands, API routes and portal links that had no known use,
and the handling of data older releases left behind. Before you upgrade, look
for the old names in your scripts, services, bookmarks and agent
instructions, and replace them.

## Upgrade the server and its nodes

Nodes used to ask the server for work every few seconds. The server now
pushes everything to them, and that polling is gone from both sides, with no
fallback. Upgrade the server first, then every node right after it: a v0.17
node on a v0.16 server gets no work either (its log says so). `axe mono` is
one process, so step 2 is all it needs.

1. List the nodes and what they run, and back up:

   ```sh
   axe node list
   axe backup ./axe-backup
   ```

2. Upgrade the server ([Install](install.md)) and check it answers:
   `axe --version` on the server host, and `GET /api/version` reports
   `"min_node_protocol": 4`.
3. Upgrade each node. Its runs are kept:

   | Node | Do |
   |---|---|
   | `axe node` under systemd, launchd or by hand | `axe upgrade` on its host, then restart the node |
   | `[node] auto_upgrade = "match"` or `"breaking"` | Nothing: it replaces itself with the server's build within a few minutes |
   | In a container | The v0.17 image |
   | Axe Desktop's local node | Update Axe: the node is part of the app |

4. Check: `axe node list` shows every node live on the new version, and a
   small task runs (`axe task add --node ID` picks the node).

**What a paused node looks like.** It stays connected and its open runs go on
to their end, but no task and no bot run starts on it. Its log says once a
minute `server needs protocol >= 4, this node is 3: run axe upgrade`; the
portal's **Nodes** view marks its release and shows an alert,
`axe_node_state{state="upgrade_required"}` is 1 and the owner gets one
message. Its requests for work get HTTP 426 `upgrade_required`. Meanwhile:

- Tasks that have not started, and bot wakes, go to another allowed node of
  their bot (`axe bot set NAME --allow-node ID`). With none, they wait.
- A task that already ran on the paused node waits there. After 15 minutes it
  is escalated; upgrade the node, or move the task with
  `axe task set ID --unpin-node --reset-session` (its session and files on the
  old node are left behind).
- Its services keep running if their bot is allowed on that node only.
  Services of a bot allowed on several nodes stop after about a minute.

**To resume it**, upgrade it (step 3). It goes on under the same identity, and
work that waited starts within seconds; nothing has to be queued again.

The setting `[node] push_dispatch` (older: `[dispatcher] push_dispatch`) is
gone. A config that still has it works, with a warning: delete the line.

## Removed names

| Old | New |
|---|---|
| CLI command `task claim --by NAME` | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `[node] push_dispatch` | None: the server always pushes work |
| `POST /api/dispatcher/services` and the node operations `ready`, `bot_ready`, `bot_control`, `bot_queued_voices` (between node and server) | None: the server pushes them over the node's link |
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
