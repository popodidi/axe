# Changelog

User-facing changes per release, newest first. Each `## vX.Y.Z` section is
written in the release's version-bump pull request and opens that release's
GitHub release notes as "What's new" (`scripts/release_notes.py`).

## Unreleased

- Every task has an owner. `axe task add` without `--owner` gives the task its creator: the routine's owner, `bot:<name>` from a bot, the creating task's owner from a task session, else the person (`human`). The server applies the default, so older CLIs keep creating tasks and get an owner too. `axe task set --owner none` (and `PATCH /api/tasks/N` with `owner` `none`) is refused. On upgrade the server backfills every task without an owner by the same rules from its `created` event (schema v36, data only).
- Portal lists stay one line per row: Owner shows only the owner, and labels get their own Labels column of compact chips (Tasks, Routines, Goals). Owner, Label and Task type filters take several values, and the Delivery report groups by Owner instead of Label; Cost no longer stacks its chart by Label, since labels overlap; its Owner and Bot filters are one Bot filter (a bot plus the tasks it owns), and every Cost filter takes several values. `GET /api/stats/cost` filters take comma-separated values and keep runs matching any.
- Projects are retired: tasks, bots, goals, routines and services carry an `owner`, `labels` and `repos`. On upgrade the server merges every task's, bot's, goal's and routine's project into its labels (as the first label) and drops the `project` columns and the services' old bot column, in one transaction (schema v35). It is one way: back up the database first (`axe backup`).
- `axe label rename OLD NEW` replaces `axe project rename`: it renames a label in every task, bot, goal, service, routine, subscription, rule and its `OLD/` docs at once (`POST /api/labels/OLD/rename`).
- `axe task add` needs no `--project`: give `--label` (`--project` still works as an alias of `--label`, as on `axe task list`, `axe stats`, `axe ask` and `axe bot subscribe`). Bot and goal files and routine templates with a `project` key get it as their first label. `axe bot set --project` and `axe goal set --project` are gone: use `--label` and `--unlabel`.
- Task, run, bot, goal and subscription JSON no longer has `project`; `axe task list` and `axe bot list` show labels instead. `axe stats` and `/api/stats/flow` report on a `--label`. Agent runs get `<prefix>.labels` in place of `<prefix>.project` in their OpenTelemetry attributes.
- Upgrade the server and its nodes together: a node from before this release cannot claim tasks from it.
- Node and CLI protocol levels: `GET /api/version` and the node's register reply now carry the server's `build` (with `artifact`, the release a node fetches it as), `protocol` and `min_protocol`; the node and CLI send `x-axe-protocol` on every request. A client below `min_protocol` gets HTTP 426 `upgrade_required` for work and keeps its heartbeat and run bookkeeping; this release serves every level (`min_protocol` 0). A node that still schedules by project now gets that typed 426 instead of a 400. `GET /api/node` shows the node's registered level and build.
- Portal: every view opens with a title section like Settings, with the list views' search and filters in it (Tunnels gain an owner filter); the Store uses the same header with its stats row below, and Bots is the first view.
- Portal: Settings > Runtimes shows each runtime's quota where its harness reports one (Claude: share of the weekly window and when it resets), and the Cost view's list bullets sit inside their card.
- A runtime whose latest quota report is `rejected` with a reset still ahead shows `limited` until that reset (`axe runtimes list`, `/runtimes`, the portal) before a run fails on it, and the owner gets its limited card. A bot whose wake that limit holds shows "Wake held until <time> (runtime limited)" in `/status` and "Held until" on the portal, not "Wake due now".

## v0.9.0

- New `axe mono`: the server and a node in one process with built-in defaults and no config file; no sign-in on a loopback address.
- Get started from the portal: a start panel and `axe setup` show what is ready and what each next step unlocks.
- Manage runtimes from the portal: add, log in to, re-login and remove every harness (Claude Code, Codex, Antigravity, OpenCode, Pi).
- Create bots and pair their Telegram chat from the portal; archive bots you no longer use (hidden from lists by default).
- Telegram channels now live in the database, managed through the API, the portal and `axe bot channel telegram`; an existing `[telegram]` config is imported once at startup.
- Migration: the database moves to schema v31; the server upgrades it in place on first open. Back up the database before upgrading.
- The macOS arm64 binary now serves the web portal, like the Linux image.
- Portal and bot fixes: one Stats view with tabs and a phone views menu, owner messages reach a bot while it is still working, and stale portal tabs reload.
