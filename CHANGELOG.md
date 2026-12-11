# Changelog

User-facing changes per release, newest first. Each `## vX.Y.Z` section is
written in the release's version-bump pull request and opens that release's
GitHub release notes as "What's new" (`scripts/release_notes.py`).

## Unreleased

- The server runs on tokio with Hyper HTTP/1.1 and an Axum router: connections no longer wait out a 25 ms accept poll, and a client that sends `Connection: keep-alive` (browsers) keeps its connection for more requests (others get one response per connection, as before), and API reads use their own read-only SQLite connections beside the single writer (WAL), so a read never waits for a write. New `[server] max_connections` (default 4096, was a fixed 256) and `[server] workers` (async worker threads, default one per core). Requests that find all 64 blocking-pool slots busy for 5 s get 503 with `Retry-After`. New metrics: `axe_blocking_in_flight`, `axe_blocking_wait_seconds`, `axe_blocking_rejected_total`, `axe_db_lock_wait_seconds{conn}`, `axe_runtime_lag_seconds`, `axe_runtime_alive_tasks`, `axe_runtime_global_queue_depth`, `axe_runtime_workers`.
- Behaviour change: the sealed form page moved into this repository (`crates/axe-server/form`) and is hosted by axe. New `[forms] page`: `auto` (default) opens the server's own copy at `<portal>/form/` when `[server] scheme = "https"`, else the public copy at `https://popodidi.github.io/axe/form/` (published from `main`); `instance` and `public` pick one, and `page_url` stays the explicit override (setting both is refused; `instance` without an HTTPS or loopback domain fails at start). Links already sent to `popodidi.github.io/sealed-form` keep working. `POST /api/bots/<name>/tg/send-sealed` now takes the sealed `message` instead of a `link` and builds the link to the server's page, so `axe form send` and `axe web login-link --tg` need a server from this release.

## v0.11.0

- Migration: the database moves from schema v35 to v38; the server upgrades it in place on first open. v36 gives every task without an owner one from its `created` event (data only), v37 adds two indexes and v38 adds node network columns and the `node_net_rollups` table. The first pass after upgrading also deletes replay-cache (`dispatch_ops`) rows older than 1 h, on a long-running server most of the database file: back up first (`axe backup`) and run `VACUUM` afterwards to give the space back.
- Every task has an owner: `axe task add` without `--owner` gives it its creator (the routine's owner, `bot:<name>`, the creating task's owner, else `human`), applied by the server so older CLIs get one too; `axe task set --owner none` is refused.
- New `[node] auto_upgrade` (`off` by default, `breaking`, `match`): the node upgrades itself to the server's build, verifies it, drains, swaps keeping `axe.previous` and rolls back on a failed start. The node no longer exits on version skew: below the server's `min_protocol` it pauses claims and keeps its runs; the CLI on a 426 prints `run: axe upgrade` and exits 2.
- Behaviour change: GitHub Releases now hold only `v*` releases and one rolling `edge` prerelease (the build of `main`'s head, never marked latest); per-commit `sha-*` prereleases are no longer published. Builds of `main` come from the image `ghcr.io/popodidi/axe:sha-<commit>` (`$AXE_IMAGE_REGISTRY` overrides the registry); `axe upgrade` and `install.sh` keep to `v*` releases.
- New `[log]` config: server and node process logs go to stderr (default) or a rotated file, as text or JSON lines; the node's housekeeping lines move from stdout to this log.
- Docs embed stored blobs by sha: `![alt](blob:<sha256>)` previews images, video, audio, PDFs and other files on the doc page and in the Store, read with the viewer's session, so the embed never expires.
- Runtime quota for Codex (5-hour and weekly windows) and Antigravity (per model group), drawn as a budget bar with window, share used and reset in the portal's Runtimes tables; a used-up window holds the runtime until its reset and a weekly window at 80% sends the nearly-out card.
- Portal Stats › Node folds tunnels into the host charts and adds a Network chart (`net_rx_bytes_per_second`, `net_tx_bytes_per_second` in `GET /api/node/metrics`). Fixes: a `[server] domain` that is an IP address gets a startup warning with a working wildcard DNS name, and Telegram boards refresh only on changes they show (`axe_board_passes_total`).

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
