---
title: "Upgrade to v0.17"
description: "Upgrade the server and its nodes together; what v0.17 removes since v0.16, and what to use instead."
---

**Upgrade every node with the server.** A v0.17 server gives work only to
v0.17 nodes: a v0.16 node connects, finishes the runs it has and then waits
until it is upgraded ([steps](#upgrade-the-server-and-its-nodes)). The CLI of
v0.16 and Axe Desktop's chat keep working.

The first v0.17 release is v0.17.1; v0.17.0 was never published.

v0.17 also removes commands, flags, config keys, API routes and portal links
that had no known use, and the handling of data older releases left behind. Before you upgrade, look
for the old names in your scripts, services, bookmarks and agent
instructions, and replace them.

## From a release before v0.16

**Run v0.16 once first.** It converts what v0.17 no longer does: databases
below schema 50 (v0.11 and older) and the bot boards of releases before v0.6.

1. Back up: `axe backup ./axe-backup`.
2. Install v0.16 on the server host (`axe upgrade --version v0.16.0`) and start
   the server. `GET /healthz` answers once the database is upgraded.
3. Stop it and go on with v0.17 below.

A v0.17 server that finds an older database does not start and leaves the
database as it was:

```text
database schema 31 is too old: this release upgrades schema 50 and newer. Start axe v0.16 on it once, then this release. The database is unchanged.
```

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

   The backup is the only way back: v0.17 upgrades the database to schema 65
   and v0.16 does not open the result.
2. Upgrade the server ([Install](install.md)) and check it answers:
   `axe --version` on the server host, and `GET /api/version` reports
   `"min_node_protocol": 4`.
3. Upgrade each node. Its runs are kept:

   | Node | Do |
   |---|---|
   | `axe node` under systemd, launchd or by hand | `axe upgrade` on its host, then restart the node |
   | `[node] auto_upgrade = "match"` or `"breaking"` | Nothing: it replaces itself with the server's build within a few minutes |
   | In a container | The v0.17 image |
   | Axe Desktop's local node | Update Axe: the node is part of the app. An Axe from before v0.17 is [installed by hand once](#axe-on-a-mac-install-it-by-hand-once) |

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

## Axe on a Mac: install it by hand once

Axe is signed and notarized from v0.17.1 on. An Axe from before that is
unsigned and cannot replace itself, so this one update is by hand:

1. Download `Axe-Desktop-0.17.1-arm64.dmg` from the
   [release](https://github.com/popodidi/axe/releases/tag/v0.17.1), or choose
   **Download DMG** in **Settings** → **Updates**.
2. Quit Axe, open the `.dmg` and drag Axe into Applications, replacing the old
   app. Profiles, chats and settings stay. macOS may ask again for permissions
   such as the microphone.
3. Open Axe. It starts without the **Open Anyway** step, and later updates
   download in the background: **Restart to install** applies them.

## Removed names

| Old | New |
|---|---|
| CLI command `task claim --by NAME` | None: a node claims ready tasks and runs them (`axe node`, or `axe node --once` for one pass) |
| `[node] push_dispatch` | None: the server always pushes work |
| `POST /api/dispatcher/services` and the node operations `ready`, `bot_ready`, `bot_control`, `bot_queued_voices` (between node and server) | None: the server pushes them over the node's link |
| `GET /api/overview` (operation `meta.overview`, MCP tool `meta_overview`) | `GET /api/tasks?state=blocked` and `?state=escalated`, `GET /api/runs?live=1`, `GET /api/bots`, `GET /api/admission` |

### Commands and flags

A removed command or flag fails as an unknown one, and the message names it.

| Old | New |
|---|---|
| CLI command `dispatch` | `axe node`. **Change the unit or script that starts a node before you upgrade it**, or the node does not start |
| CLI command `bot tg` | `axe tg` |
| `--project NAME`, `--all-projects` | `--label NAME`, `--all` |
| `bot add` and `bot set` flag `--inline-notes` | None: a fresh session's first prompt always carries the bot's notes |
| Server flags `--experimental-chat` and `--experimental-voice-fix`, and their environment variables | None: axe chat is always on, voice correction is gone |

### Config keys and files

The server, the node and the CLI refuse a config with a removed key and name
the key. Before you upgrade, run `axe config` with the new binary against each
host's config file.

| Old | New |
|---|---|
| `[defaults] agents`, `strategy` | `axe rule add --default --use HARNESS`. With no rule the default harness (`claude-code`) picks |
| `[[rule]] agents`, `strategy` | `axe rule add --match label=NAME --use HARNESS`; a `[[rule]]` keeps its run limits |
| `[[rule]] match = { project = "NAME" }` | `match = { label = "NAME" }` |
| `[metrics] projects` | `labels` |
| `{project}` in an agent's command | None: write the value. In `[prompts]` it is no longer replaced and reaches the agent as written |
| `[telegram]` | Connect each bot with `axe bot channel telegram connect` (v0.16 already refused it) |
| `[blobs] public_url`, `link_url` | Delete them (v0.16 already ignored them, with a warning): every link derives from `[server] domain`, so set that if it is not set |
| Unknown keys in `[worktrees]` | None: only `branch_prefix` and `run_root` exist |
| `[defaults] transcribe_voice`, `[services] enabled`, `[node] housekeep` and `[dispatcher] housekeep`, `[cli]`, `[experimental]` | None: they already did nothing |
| `project` or `projects` in a bot, goal or routine file | `labels = ["NAME"]` |

A v0.16 node copies the agent lists of `[defaults]` and `[[rule]]` into the
server's rules when it starts, so an install that has run v0.16 has them there:
`axe rule list` shows them. Delete the keys from the config.

### API routes

| Old | New |
|---|---|
| `POST /api/rules/{id}/remove` | `DELETE /api/rules/{id}` |
| `POST /api/goals/{name}/drop` | `DELETE /api/goals/{name}` |
| `POST /api/routines/{id}/archive` | `DELETE /api/routines/{id}` |
| `GET /api/routines/{id}/history` | `GET /api/routines/{id}/tasks` |
| `POST /api/docs/rm` | `DELETE /api/docs/{path}` |
| `POST /api/docs/comments/{id}/rm` | `DELETE /api/docs/comments/{id}` |
| `PUT /api/bots/{name}/notes` | `PATCH /api/bots/{name}` with `notes` |
| `POST /api/bots/{name}/schedules/{sched}/remove` | `DELETE /api/bots/{name}/schedules/{sched}` |
| `POST /api/bots/{name}/subscriptions/remove` | `DELETE /api/bots/{name}/subscriptions` |
| `POST /api/bots/{name}/board/items/{id}/drop` | `DELETE /api/bots/{name}/board/items/{id}` |
| `/api/bots/{bot}/services/{name}` and its `start`, `stop` and `logs` | `/api/services/{name}`, same methods; to declare one, name the bot in `owner` |
| `project` in a request's query or body | `label`; the old name is ignored |

`POST /api/subscriptions/remove` and `GET /api/bots/{bot}/services` stay for
v0.16 clients. New code uses `DELETE /api/subscriptions` and
`GET /api/services?owner=bot:NAME`.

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
| Database columns `bots.heartbeat_seconds`, `bots.glossary` and `board_views.keyboard` | None: nothing read them. `heartbeat_seconds` is gone from `GET /api/bots`; `GET /api/bots/{name}` still has it, always 0, for v0.16 clients |
| `heartbeat` when adding or editing a bot | `axe bot schedule add` |
