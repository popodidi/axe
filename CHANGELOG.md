# Changelog

User-facing changes per release, newest first. Each `## vX.Y.Z` section is
written in the release's version-bump pull request and opens that release's
GitHub release notes as "What's new" (`scripts/release_notes.py`).

## Unreleased

### Highlights

- **Each node picks its speech-to-text model.** Voice messages are transcribed with the model set for their bot's node: SenseVoice-Small (the default), Whisper Small or Whisper Large-v3-Turbo on any node, Apple's on-device speech on macOS 26+. A node reports the models it supports and their install status; `PATCH /api/nodes/<id>/stt` sets one (`null` for the default), which then downloads on the node with progress (`GET /api/nodes`), and `/stt/install`, `/stt/cancel` and `DELETE /stt/<model>` manage downloads. Nothing downloads until picked. Cancelling a download stops it and leaves no partial files, and each engine and model has its own lock, so two downloads of one model never race. Schema v56 (additive). See [Speech-to-text models](https://github.com/popodidi/axe/blob/main/docs/user/reference/api.md#speech-to-text-models).

### Fixes

- **Picking a chat or thread in axe Desktop no longer scrolls through it.** A ⌘K pick of a thread in another chat, or of another thread in the open chat, could glide the lane through its whole history to the end, because the list kept the last chat's position and took your own newer messages there as just sent. Now each chat and thread opens at its latest message at once, and the chat beside an open thread stays where it was. (task 3790)

## v0.13.0

Upgrading from v0.12.0: the server moves the database from schema v53 to v55 in place on first open (v54 moves bot subscriptions into a shared `subscriptions` table unchanged and adds notifications; v55 adds each run's `end_reason`); back up first (`axe backup`). `axe form ask` now needs `--channel chat` or `--channel tg`, and `--no-telegram` is gone: add `--channel tg` where you pass `--bot`; a test form that used `--no-telegram` goes to a test chat with `--channel chat --chat ID`. (#533, #548, #552)

### Highlights

- **Notifications for the owner.** The owner subscribes like a bot does: `axe subscription set --all` (escalations), `axe subscription set --all-chats --events message,mention`, `axe subscription set --all-services` (failures). A match writes one notification record (`GET /api/notifications`) instead of waking a bot, and the owner's chat WebSocket streams new ones and reads, so reading one on any surface marks it read everywhere. Acting on a task or replying in a chat marks its notifications read. Bot and owner subscriptions now share one `subscriptions` table; existing bot subscriptions move over unchanged. Axe Desktop shows them too. See [Notifications](https://github.com/popodidi/axe/blob/main/docs/user/concepts/notifications.md). (#548, #551)
- **Notifications on Telegram when you are away.** Turn on the Telegram delivery subscriber (`POST /api/notification-sinks` with a bot and `delay_seconds`) and a notification still unread after the delay goes to your private chat; one read elsewhere first never goes. See [Notifications](https://github.com/popodidi/axe/blob/main/docs/user/concepts/notifications.md#telegram-fallback). (#550)
- **Sealed forms in axe Desktop chat.** `axe form ask --channel chat` posts the form as a card in your chat with the bot (or `--chat ID`); axe Desktop verifies it, you fill it in (secrets, multi-line text, files) and it is sealed on your Mac, so the server sees only ciphertext. The card shows when the form is delivered or expires, and form links pasted in chat show as cards too. `--channel tg --bot NAME` sends the Telegram button as before. (#533)
- **Pair Axe Desktop with a one-time link.** `axe token pair` prints an `axe-desktop://connect` link (owner only, 10 minutes, single use); opening it on the Mac connects Desktop to the server and trades the code for Desktop's own API key, so no key is copied. `axe token list --kind pairing` lists unused codes. (#536)
- **Refs in axe Desktop chat show what they point at.** A `task:42` in a message is a chip with its state and title; other refs sit under the text as compact cards (one or two) or chips (the first four, then **+N more**), and hovering one shows its owner, state, labels and description. Routines are refs too: `routine:N` or a `/routines/N` link, resolved by `GET /api/refs` with their schedule and next run. (#535)
- **The portal manages nodes.** A **Nodes** page lists every node's state, release (an old protocol flagged), labels, bots, runs and last seen, with an alert for an offline or outdated node, and per node its metrics, runtimes and own log. Add node gives the 10-minute `axe node join` line to copy; Drain, Undrain, Rotate key, Reconcile and Remove are buttons. With several nodes, Settings → Runtimes is a nodes-by-tools matrix, Settings → Rules shows each rule's bot, node and whether a runtime is ready there, Bots and Tasks show and filter by node, and a bot's Settings → Placement moves it to another node after a runtime check. (#519)

### Changes and fixes

- **Bots use chat threads, and more fixes.**
  - A bot posts in the thread on a message with `axe chat send --thread MSG` (opened on first use); `axe chat log` marks messages that have one, and the bot protocol says when to open one. (#524, #539)
  - **A watched escalation sends one card.** When a bot watches a task from a chat (`axe bot watch`) and also follows it by ownership or label, the escalation's "post a card" nudge now goes to the watch's context, with its task-event wake, instead of also waking `background`. Before, both contexts posted a card for the same escalation. (#556)
  - **Every task run records why it ended.** `GET /api/runs`, the `run_end` event in `axe task log` and the portal's run views show `end_reason`: `exit`, `signal`, `drain`, `kill`, `node_stopped`, `reconciled` or `spawn_failed`, so a run cut by a rollout no longer looks like a crash. Schema v55 (additive). (#552)
  - **The axe Desktop thread pane slides in without squeezing the chat.** With the chat card wide (Expanded), opening a thread showed the pane at once and squeezed the chat to nothing for a moment, then snapped back. Now the pane slides in and the chat narrows with it in one smooth motion; closing reverses it. (#553)
  - **A node restart no longer runs finished services again.** A long-running service that exited and was not restarted by its policy (`--restart never`, or `on-failure` after a clean exit) stays `exited` across a node restart, upgrade or drain; only `--restart always` starts it again. Before, the node started it again as it came back. To run one again: `axe service stop NAME`, then `axe service start NAME`. (#544)
  - Axe Desktop chat stays live after sleep or idle, keeps the end in view when an image loads late, has clearer bot buttons, a server-paged ⌘K that focuses the picked chat's composer and lists bots made elsewhere, voice input you review before sending, a real app icon, and a two-column Settings sheet. (#523, #526, #527, #530, #534, #540, #542, #543, #545, #546, #547, #549)
  - `axe chat edit --clear-buttons` works again; chat status follows bot run start and end; the board no longer goes stale. (#529, #537, #538)

## v0.12.0

Upgrading from v0.11.0 needs new keys and a backup first: follow
[Upgrade to v0.12](https://github.com/popodidi/axe/blob/main/docs/user/getting-started/upgrade-to-v0.12.md)
step by step.

### Highlights

- **Every piece of work belongs to a bot.** Tasks, routines, services, goals and tunnels are owned by an active bot. Create your first bot (`axe bot add cos`), then name it from a shell: `axe task add --owner bot:cos …`; a bot's own runs default to itself. `axe setup` lists older work no bot owns, with the command that fixes each item. (#459)
- **API keys, an Access page, and bots kept away from owner actions.**
  - Each key, browser session and run has its own token: `axe token list|create|revoke`. The server no longer has an instance token. `axe token create --role roles/stats.reader` makes a read-only stats key for an exporter or dashboard. (#421, #448, #455)
  - The portal's new **Access** page lists the permission bindings and each key's real access. (#449, #453)
  - Bots cannot mint login links, back up, create bots, change runtimes or security settings, or touch another bot's work unless you grant it (`axe iam`, `axe bot access`). A refusal says why and what to grant, and the alert comes from the calling bot's chat. (#423, #425, #434, #435, #436, #438, #439, #442, #454)
  - When you press Approve in Telegram, your bot records the approval with `--approval-ref`. (#462)
- **One bot, many conversations, more than one machine.**
  - Each Telegram chat has its own session, and up to 3 run at once (`axe bot set --max-concurrent-runs`). `/cancel` stops only that chat's run. (#427)
  - `axe node add laptop` enrolls a node and prints its key; `axe bot set NAME --node laptop` moves a bot there. Drain, re-key and remove nodes with `axe node drain|rotate-key|rm`; `axe iam grant ops --perm node.manage` lets the ops token do it for an orchestrator. (#444, #446, #447, #451, #472)
  - `axe tunnel add PORT --public` opens a tunnel that needs no sign-in. (#445)
  - A node joins with a 10-minute code: `axe node join <server> <code>` on the new host makes the node's own Ed25519 key there (it never leaves the host), so no key is copied; a taken name gets `-2`. The server refuses and tells you about a clone or restored backup of a node (an older reconnect epoch), a node's key used from another machine, and a second connection while the node's live one answers (it no longer replaces it). Every node is watched on its own: alerts and `axe_node_state{node=…}` name the node, and a paused node (or one with no healthy runtime) wakes only its own bots. `axe node logs ID` shows a node's own log; `?node=` picks a node's metrics and tunnel charts, and nodes keep their build, protocol, OS and architecture across server restarts.
  - Multi-node from the CLI: `axe node code` prints the `axe node join` line for a new host; `axe node migrate OLD NEW --why …` moves every bot of a node after checking each one's runtimes on the new node (`--dry-run`, `--stop`); `axe node set ID --label gpu --label lan=office` labels a node; `axe node drain ID --wait` waits for its runs to finish; `axe node logs ID -n 50`. `axe bot list`, `axe service list|show` and `axe tunnel list` show each one's node and take `--node ID`; `axe runtimes list` shows every node's runtimes, grouped; `axe form ask --git HOST --node ID` picks the node a git credential lands on (refused unnamed while several are connected); a bot's Telegram `/runtimes` shows and manages its own node's runtimes. `axe setup` and `axe init` point to `axe mono` on one machine and `axe node join` for more.
- **Axe Desktop, a new macOS app (arm64) beside Axe Core.** Download the `.dmg` from the release.
  - It keeps profiles for your local axe and remote servers (keys in the Keychain), chats with your bots in a HUD with threads, and lives in the menu bar; its local server and node run under launchd. (#500, #501, #504)
  - First run walks you through picking a profile, signing in a runtime and creating your first bot; with bots but no chat, it opens one. (#510, #512, #517)
  - It bundles `axe` and links it into your PATH; that copy updates with the app, which checks GitHub Releases for new builds and offers them. (#503, #505, #509)
  - It runs a local node for a remote server without a key to copy. Turning on **Also run a local node on this Mac** for a remote profile enrolls the Mac with its own Ed25519 key (kept with the other keys in the Keychain); a taken host name gets `-2`. Turning it off drains it and keeps it enrolled unless you also remove it on the server. An `axe-desktop://connect?server=…&code=…` link opens **Connect to …?** and enrolls the Mac with the link's join code. A local profile's chat says when no runtime is signed in, with a link to Runtimes. A node inside the app never replaces its own binary: when the server needs a newer protocol, Desktop shows **Update Axe Desktop required (426)**. (#520)
- **Bots talk in chat.** A bot asks another with `axe chat send <bot> '…'` in their own chat, with loop guards and rate limits; bots no longer wake each other. The loop guard's hop count follows what woke each bot run, so an exchange stops after 4 hops but the next ask in the same chat gets through. `axe chat list` and `axe chat log` show every chat, live over a WebSocket; your Telegram chats are unchanged. The `[experimental] axe_chat` flag is gone: chat is always on. A chat has two members: two bots' chat no longer includes you (you read it, and cannot post in it), group chats are disabled, and a message can open one thread (`POST /api/chats/<id>/messages/<msg>/thread`) that is its own bot session. One WebSocket (`GET /api/chat/ws`, protocol 2) streams every chat you see; `GET /api/version` lists the server's `capabilities`. Chat buttons can be pressed over the API, and WebM voice notes are transcribed. (#428, #429, #431, #433, #457, #460, #458)

### Changes and fixes

- **More changes and fixes.**
  - The `axe` binary (server, node and CLI) is now called **Axe Core**, beside **Axe Desktop**. Both share one release cycle: each GitHub release, `Axe vX.Y.Z` and the rolling `main` build `Axe edge`, holds both, one notes section each. Desktop's edge builds move from separate `desktop-v…` prereleases into `edge`; an Edge-channel Desktop installed before this finds no newer build: install the `.dmg` from `edge` once. The command, crates, `v*` tags, Axe Core asset names and install URLs are unchanged.
  - Faster, lighter server: it runs on tokio, browsers keep their connections, reads never wait on writes, and slow downloads no longer tie up a thread. New `[server] max_connections` and `workers` settings; `[server] db_cache_mib` sizes the database caches, now 48 MiB in all instead of 192 MiB. The portal's task list reads about a tenth of the bytes (no task details) and then only the tasks that changed. (#419, #420, #422, #424, #426, #430, #432, #485, #487)
  - The sealed form page is served by your own axe on HTTPS (`[forms] page`). (#418)
  - `axe tg` replaces `axe bot tg` (the old name works for one release); `axe tg send --ref task:N` adds links. (#429, #433)
  - A task stopped by a used-up quota retries on a healthy alternative runtime. (#461)
  - Bots route their own work: a bot adds and removes its own selection rules (`axe rule add --match owner=bot:<itself> [--match label=…] --use …`, on runtimes that exist and are enabled); `axe rule list|explain` and the Routing view show each rule's owner, and you can remove any rule. (#467)
  - Doc comments: select text on a Markdown doc's page to comment on it, or comment on any whole doc; one Comments pane lists the threads. **Ask a bot** sends the open comments to a bot you pick, as one background wake; the bot puts its changes in the doc, replies in one short line per thread and reports where you get notified (Telegram, if paired). Delete a comment or a reply (its author or the owner) after a confirm. In a wide window the pane is the right rail's Comments tab (an Info | Comments switch), beside the doc; on a phone the Comments button in the top bar opens it, and posting no longer opens it. CLI: `axe doc comment list|show|add|reply|resolve|reopen|rm|ask`. Based on CliffLin's #466. (#474, #477)
  - The portal's confirms, New bot, new API keys and the run page open as dialogs (Esc closes only the topmost layer); outcomes and copies show as notifications; long owners and labels show tooltips; chart bars and routine schedules open popovers with their figures and next runs. (#471)
  - `axe upgrade` can follow `main`: `[upgrade] channel = "edge"` in the config file (or `axe upgrade --channel edge` for one run) installs the rolling `edge` prerelease for your platform, checked against its sha256, and the daily hint announces a newer `main`. The `edge` prerelease now has a macOS arm64 binary too, like releases. `axe upgrade --channel stable` goes back to the latest release.
  - The portal's Services, Tunnels and Goals panes copy a link, name, command or address from their menu; goal budgets, a public tunnel and a stale node explain themselves in tooltips; a crash-looping service says so first. Failed loads and saves say what went wrong and what to do ("Could not reach the server. Check the connection, then try again.") instead of raw errors, keeping the server's message and status code. (#490)
  - The portal's side panels slide in like the task pane, the task panel has one type scale, Settings sections sit in Panels, every control that waits on the server shows it is busy, and the doc rail's focus rings and width are fixed. (#452, #498, #513, #515, #482)
  - `axe backup` works on a busy server and reports errors. (#417)
  - Telegram `/cost` has Done on every screen; a model used only inside runs (Claude Code's Haiku sub-calls) shows its amount marked `sub-calls` instead of `?`. (#450, #464)
  - `axe tg send` and `axe tg set` turn a literal `\n` in their text argument into a line break. (#464)
  - While the node drains for a restart or upgrade, the Telegram status line says "Queued: node restarting…". (#464)
  - Chart colors are back to the soft teal theme. (#437)
  - A task artifact that links a store doc (`/d/<path>`, `/doc?path=`, `doc:<path>`) previews the doc instead of saying it is not in the store. (#492)
  - The portal's search boxes keep up with fast typing: no more dropped keys, the list filters and the server search run once typing pauses (or on Enter), and a search no longer adds a Back step per key. (#511)

### Breaking & upgrade notes

- **Upgrade steps** ([Upgrade to v0.12](https://github.com/popodidi/axe/blob/main/docs/user/getting-started/upgrade-to-v0.12.md)):
  - Back up first (`axe backup`, and keep `channel.key`). Schema v38 becomes v53 in place, one way: v0.11.0 refuses the upgraded database, so going back means restoring that backup. Rehearse on a copy of it first.
  - No instance token: the server ignores `~/.config/axe/token` and `AXE_TOKEN_FILE`, and the old token gets 401. Sign in with the ops token (`AXE_TOKEN_FILE=<db dir>/ops.token axe web login-link`), create an owner API key on **Access** and save it as `~/.config/axe/token`. Give each node its own key (`axe node rotate-key <id>`) and start it with `AXE_TOKEN_FILE` set to it. `axe mono` is not affected.
  - Upgrade the server and its nodes together: a v0.11.0 node does not work with this server.
- **Behaviour changes:**
  - `--owner bot:<name>` is required from a shell for `axe task add`, `routine add`, `service set` (its `--bot` is gone), `goal add` and `tunnel add`. Work still owned by `human` does not run until you give it to a bot (`axe setup` shows each item), and `axe bot archive` asks for `--transfer-to` while the bot owns open work.
  - A bot's `axe bot wake <other>` gets 403: it asks with `axe chat send <other> '…'`, so rewrite cross-bot wakes in conducts, notes, skills and scripts. Self-wakes and your own wakes still work. Remove `[experimental] axe_chat`, `--experimental-chat` and `AXE_EXPERIMENTAL_CHAT`: they are ignored with a warning for one release, then refused.
  - Bot runs get only their own token. A service that calls axe opts in with `axe service set --api-token`.
  - Metrics: `axe_thread_cpu_seconds_total{thread="axe-bridge"}` is now `thread="axe-wait"`. `axe_node_state` has a `node` label, one series set per active node.
  - `axe node drain` is a soft drain the node now follows: no new task, scheduled service runs held, bots keep answering (each is told), long-running services and tunnels stay up; `--stop-services` stops them too until `axe node undrain`. A drained node's bots now take wakes (before: none).
  - Every bot lives on one node and uses only that node's runtimes. `axe bot add` puts a bot on the only node; with several it needs `--node ID` (the portal's New bot asks for the node), and `--node default` is refused. A primary, backup or bot-owned rule naming a runtime the bot's node lacks is refused with the node and what it has, also when moving a bot (`axe bot set --node`). With several nodes connected, `axe runtimes add|login|install|retry|rm` and `axe admission hold|release` need `--node` (before: the first enrolled node); `axe runtimes add --bot B` goes to B's node. `axe rule explain` prints the node and the entries it cannot serve. The upgrade binds bots on no node to the only node; with several it stops and names them ([Bots on no node](https://github.com/popodidi/axe/blob/main/docs/user/getting-started/upgrade-to-v0.12.md#bots-on-no-node)).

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
