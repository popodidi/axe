# Changelog

User-facing changes per release, newest first. Each `## vX.Y.Z` section is
written in the release's version-bump pull request and opens that release's
GitHub release notes as "What's new" (`scripts/release_notes.py`).

## Unreleased

- Every task has an owner. `axe task add` without `--owner` gives the task its creator: the routine's owner, `bot:<name>` from a bot, the creating task's owner from a task session, else the person (`human`). The server applies the default, so older CLIs keep creating tasks and get an owner too. `axe task set --owner none` (and `PATCH /api/tasks/N` with `owner` `none`) is refused. On upgrade the server backfills every task without an owner by the same rules from its `created` event (schema v36, data only).
- Telegram boards refresh only on changes they show: a bot's board pass runs after its own messages, board items and wakes, task and goal changes and runtime changes, not after run activity lines, node heartbeats or other bots' messages (still at least once a minute). `/metrics` counts passes in `axe_board_passes_total{bot}`. Schema v37 only adds two indexes (`events(kind, task_id)`, `bot_events(bot_id, kind)`); a database lowered to v36 still opens with the previous build.
- The server's replay cache (`dispatch_ops`) now expires: node operation replies are kept 1 h, like CLI request ids, and the first pass after upgrading deletes every older row (on a long-running server, most of the database file; take a backup first, and run `VACUUM` afterwards to give the space back to the disk). Activity updates are no longer kept, a replayed bot claim keeps only its run id, and a node resend older than 50 min with no kept reply gets 409 (reconcile the node). New gauges on `/metrics`: `axe_replay_rows`, `axe_db_size_bytes`, `axe_db_free_bytes`.
- New `[log]` config: the server's and the node's process logs go to stderr (default, as before) or to a rotated file (`output = "file"`, `max_size`, `keep`, `max_files`), as text or JSON lines for Loki and Cloud Logging. The node's housekeeping lines move from stdout to this log and report only removals, failures and disk pressure; `axe mono` can log to a file without a `nohup` redirect.
- The node never exits on version skew: below the server's `min_protocol` it pauses claims and new bot runs, keeps its runs and logs why once a minute. New `[node] auto_upgrade` (`off` by default, `breaking`, `match`) lets it upgrade itself to the server's build: it fetches the GitHub release the server names (`v<tag>` or the per-commit `sha-<commit>` prerelease), verifies its sha256, drains (`[node] upgrade_abort_unprotected` aborts unprotected task runs at the drain deadline; default waits for every run), swaps keeping `axe.previous`, re-execs in place and rolls back on a failed start. The CLI on a 426 prints `server needs protocol >= M; run: axe upgrade` and exits 2.

## v0.10.0

- Breaking: projects are retired for labels. Tasks, bots, goals, routines and services carry an `owner`, `labels` and `repos`; `axe label rename OLD NEW` replaces `axe project rename`, `--project` is an alias of `--label`, `axe bot set --project` and `axe goal set --project` are gone, and task, run, bot, goal and subscription JSON no longer has `project`. Bots, goals and services take labels, `axe bot subscribe --label` follows a label, and services get an owner and server-unique names.
- Migration: the database moves from schema v31 to v35. The server upgrades it in place on first open, merging each project into its item's labels (as the first label); the upgrade is one way, so back up the database first (`axe backup`). Upgrade the server and its nodes together: a node from an earlier release cannot claim tasks from this server.
- Breaking: a config with `[telegram]` no longer loads. Telegram channels live in the database: run v0.9.0 once to import an existing `[telegram]` config, or connect a channel with `axe bot channel telegram connect`.
- Breaking: runtimes are always managed. A node runs only the runtimes in its `[runtimes]` directory (default `~/.config/axe/runtimes`); with none, tasks and bot wakes wait. The always-on switches are gone: `transcribe_voice`, `[services] enabled`, `[dispatcher] housekeep`, `axe node --housekeep`, `[cli]`, `AXE_SKILL_REFRESH`, `[blobs] public_url`/`link_url` (removed keys load with a warning for one release), and the `telegram` and `embed-ui` Cargo features.
- Control plane links (portal, blob, doc and login links) all come from `[server] domain`, which may carry a port; `[tunnels] enabled` needs a domain.
- Protocol levels: `GET /api/version` reports the server's `build`, `protocol` and `min_protocol`, and a client below the minimum gets HTTP 426 `upgrade_required`. Over its connection cap the server answers 503 with `Retry-After` (`axe_connections_rejected_total`). The server messages the owner on Telegram when its node goes silent, falls below `min_protocol` or fails a self-upgrade (`[server] node_alerts`, `axe_node_state` on `/metrics`), and holds less memory under parallel requests.
- Portal: a Tunnels view; every view opens with a title section, Bots first; list rows stay one line with label chips and multi-value filters; Settings > Runtimes shows runtime quota; each Stats chart series has its own color. The bot page keeps only the runtime control; other bot edits go through the CLI or API.
- A runtime whose quota report is rejected shows `limited` until its reset, and a bot wake it holds shows when it will run, in `axe runtimes list`, bot `/status` and the portal.

## v0.9.0

- New `axe mono`: the server and a node in one process with built-in defaults and no config file; no sign-in on a loopback address.
- Get started from the portal: a start panel and `axe setup` show what is ready and what each next step unlocks.
- Manage runtimes from the portal: add, log in to, re-login and remove every harness (Claude Code, Codex, Antigravity, OpenCode, Pi).
- Create bots and pair their Telegram chat from the portal; archive bots you no longer use (hidden from lists by default).
- Telegram channels now live in the database, managed through the API, the portal and `axe bot channel telegram`; an existing `[telegram]` config is imported once at startup.
- Migration: the database moves to schema v31; the server upgrades it in place on first open. Back up the database before upgrading.
- The macOS arm64 binary now serves the web portal, like the Linux image.
- Portal and bot fixes: one Stats view with tabs and a phone views menu, owner messages reach a bot while it is still working, and stale portal tabs reload.
