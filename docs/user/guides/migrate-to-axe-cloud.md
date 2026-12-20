---
title: "Migrate a self-hosted server to Axe Cloud"
description: "Agent-executable guide to back up a self-hosted axe server, move bots, docs, Telegram and your existing node to Axe Cloud, optionally add a hosted Scout node, and connect Axe Desktop."
---

This guide is written for your coding agent (with a few marked human steps) to
move an existing self-hosted `axe` server onto Axe Cloud
(`https://cloud.axe-os.io`), keep your own machine running as a connected node,
optionally add a hosted Scout node, and connect Axe Desktop.

## What moves today (and what stays in your backup)

Self-serve migration copies your live configuration and working state through
the `axe` CLI and HTTP API:

- **Moves to Axe Cloud:** docs and skills (latest version) with their scope
  attachments, registered repos, bots (identity, conduct, notebook, labels,
  schedules), selection rules, routines, services, subscriptions, open tasks,
  referenced blobs, Telegram channels, and your existing node (with its local
  runtime logins intact).
- **Kept in your local backup:** full SQLite history (closed task logs, past
  chat transcripts) and `docs.git` commit history. Axe Cloud does not yet
  offer self-serve binary database import; keep the Step 1 backup archive for
  archival reference and rollback.

## Before you start

Split the work between you and your agent:

- **Human steps:** sign in and create the instance on
  `https://cloud.axe-os.io`, enter any promo code at checkout, create an owner
  API key in the new portal, supply BotFather tokens when reconnecting
  Telegram, and open the Axe Desktop `.dmg` on macOS.
- **Agent steps:** everything else (backup, inventory, node join, state copy,
  Telegram cutover, verification).

Confirm the local `axe` CLI is up to date (`axe --version`) and can reach your
current self-hosted server (`axe setup`).

---

## 1. Back up and inventory the self-hosted server (agent)

Never stop or modify the old server before taking a full backup. Set a working
backup directory and point `OLD_SERVER` / `OLD_TOKEN_FILE` at your self-hosted
install:

```sh
export MIGRATE_DIR="$HOME/axe-cloud-migration-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$MIGRATE_DIR/inventory"
chmod 700 "$MIGRATE_DIR"

export OLD_SERVER="${AXE_SERVER:-http://127.0.0.1:8790}"
export OLD_TOKEN_FILE="${AXE_TOKEN_FILE:-$HOME/.config/axe/token}"
```

### 1a. Snapshot the database and data directory

`axe backup` downloads a consistent server-side SQLite snapshot (`POST /api/backup`):

```sh
AXE_SERVER="$OLD_SERVER" AXE_TOKEN_FILE="$OLD_TOKEN_FILE" \
  axe backup "$MIGRATE_DIR/axe.db"
```

Archive the rest of the server's data directory (default `~/.local/share/axe`;
adjust `OLD_DATA_DIR` if `[server] data_dir` or `XDG_DATA_HOME` differs in your
config) together with your `config.toml`:

```sh
OLD_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/axe"
tar -czf "$MIGRATE_DIR/server-files.tar.gz" \
  -C "$OLD_DATA_DIR" \
  $(for p in docs.git blobs channel.key; do [ -e "$OLD_DATA_DIR/$p" ] && echo "$p"; done)
cp -p "${AXE_CONFIG:-$HOME/.config/axe/config.toml}" "$MIGRATE_DIR/config.toml" 2>/dev/null || true
```

> Keep `channel.key` and `server-files.tar.gz` private (`0600`/`0700`); never
> commit or upload them to a public location.

### 1b. Export a structured inventory from the old server

Capture JSON snapshots so the agent can recreate every entity on the cloud
server and verify counts afterwards:

```sh
old_axe() { AXE_SERVER="$OLD_SERVER" AXE_TOKEN_FILE="$OLD_TOKEN_FILE" axe "$@"; }

old_axe repo list --json > "$MIGRATE_DIR/inventory/repos.json"
old_axe doc list --json > "$MIGRATE_DIR/inventory/docs.json"
old_axe bot list --json > "$MIGRATE_DIR/inventory/bots.json"
old_axe rule list --json > "$MIGRATE_DIR/inventory/rules.json"
old_axe service list --all --json > "$MIGRATE_DIR/inventory/services.json"
old_axe task list --json > "$MIGRATE_DIR/inventory/open-tasks.json"
old_axe goal list --json > "$MIGRATE_DIR/inventory/goals.json"
old_axe subscription list --json > "$MIGRATE_DIR/inventory/owner-subscriptions.json"
old_axe routine list > "$MIGRATE_DIR/inventory/routines.txt"
old_axe bot channel telegram status > "$MIGRATE_DIR/inventory/telegram-status.txt"
old_axe blob list > "$MIGRATE_DIR/inventory/blobs.txt"
```

**Verify:** `$MIGRATE_DIR/axe.db` is non-empty, `server-files.tar.gz` exists,
and `$MIGRATE_DIR/inventory/` holds your repos, docs, bots, rules, services,
and Telegram status.

---

## 2. Create the Axe Cloud instance (human)

1. Open `https://cloud.axe-os.io` and choose **Continue with Google**.
2. On **Instances**, create your instance:
   - **Name:** any label.
   - **Plan:** choose **Server-only** if you will run agents on your own node,
     or **Scout** (or **Dev** / **Pro**) if you also want a hosted Linux node.
     You can switch plans later at any time (prorated).
   - **Server disk:** start with the included size (you can grow it later).
   - **Monthly usage budget:** optional cap on metered usage (store, extra
     disk, egress) above plan allowances.
3. Click **Continue to payment**. If you have a promo code, enter it on the
   Polar checkout page before completing payment.
4. Wait for the welcome page to reach **Ready** (~1–2 minutes), then click
   **Open your axe** to sign in to your new portal at
   `https://<uid>.axe-os.app`.
5. In the portal, open **Settings → API Keys** (or **Access → API Keys**),
   create an owner API key for migration, and save it to a `0600` file for your
   agent (for example `~/.config/axe/cloud.token`):

```sh
export NEW_SERVER="https://<uid>.axe-os.app"
export NEW_TOKEN_FILE="$HOME/.config/axe/cloud.token"
chmod 600 "$NEW_TOKEN_FILE"
```

**Verify (agent):**

```sh
AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe token list
```

---

## 3. Connect your existing node to Axe Cloud (agent)

Connecting your existing machine first registers the node and its already
logged-in runtimes (`~/.config/axe/runtimes/`) on the cloud server, so bots
created in Step 4 bind to it immediately.

1. Drain or stop the old local server and node so the machine does not claim
   work from two servers at once. If you run `axe mono` or `axe server` +
   `axe node` under `systemd`, `launchd`, or a terminal, stop those processes
   now (do not delete `~/.local/share/axe` or `~/.config/axe/runtimes`).
2. Mint a 10-minute join code on the cloud server (or copy the command from
   **Get a join command** in the Axe Cloud console):

```sh
AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe node code
```

3. On your node host, back up any existing node identity file if present, then
   run the printed join command:

```sh
axe node join "$NEW_SERVER" "<JOIN_CODE>"
```

   `axe node join` generates an Ed25519 key on the host (never transmitted to
   the server) and pins it on the cloud server.

4. Start `axe node` pointed at the cloud server (update your `systemd` unit,
   `launchd` plist, or shell environment so `AXE_SERVER` is `$NEW_SERVER`; the
   node authenticates with its Ed25519 identity key, not your old local token):

```sh
AXE_SERVER="$NEW_SERVER" axe node
```

**Verify:**

```sh
AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe node list
AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe runtimes list
```

Your existing node should show online, with its local runtimes (Claude Code,
Codex, etc.) ready — no re-login needed. See
[Split server and node](../getting-started/split-server-and-node.md) and
[Nodes from the portal](nodes-from-the-portal.md) for node management details.

---

## 4. Migrate state to Axe Cloud (agent)

Keep the old server temporarily reachable on loopback (or read from
`$MIGRATE_DIR/inventory/`) while copying state into `$NEW_SERVER`. If you
stopped the old server in Step 3, you can start it briefly without a node
(`axe server`) to read doc bodies and bot details, then stop it again before
Step 5.

Define helpers for the two servers:

```sh
old_axe() { AXE_SERVER="$OLD_SERVER" AXE_TOKEN_FILE="$OLD_TOKEN_FILE" axe "$@"; }
new_axe() { AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe "$@"; }
```

### 4a. Repos

Recreate each registered repo from `$MIGRATE_DIR/inventory/repos.json`:

```sh
new_axe repo set <name> <url>
```

Verify with `new_axe repo list`.

### 4b. Docs, skills, and scope attachments

Copy each doc's latest content from the old server into the cloud store:

```sh
old_axe doc show <path> > "$MIGRATE_DIR/tmp.doc"
new_axe doc set <path> "$MIGRATE_DIR/tmp.doc" -m "migrate from self-hosted"
```

Re-apply scope attachments (`global`, `label:<l>`, `owner:bot:<name>`,
`repo:<r>`) listed by `old_axe doc list --scope <scope>`:

```sh
new_axe doc attach <path> <scope>
```

### 4c. Blobs (if referenced)

If your docs or active tasks reference blobs from `old_axe blob list`, copy
each needed blob by SHA-256:

```sh
old_axe blob show <sha256> > "$MIGRATE_DIR/tmp.blob"
new_axe blob add "$MIGRATE_DIR/tmp.blob"
```

Because blobs are content-addressed, the resulting SHA-256 on Axe Cloud matches
the original.

### 4d. Bots

For each active bot in `$MIGRATE_DIR/inventory/bots.json`, inspect its full
definition with `old_axe bot show <name> --json` and notebook with
`old_axe bot show <name> --notes`. Write a JSON file (`name`, `agent`,
`identity`, `conduct`, `notes`, `labels`) and create it on Axe Cloud, bound to
your node (`--node <node-name>` if you have more than one node):

```sh
new_axe bot add --file "$MIGRATE_DIR/<name>.json"
```

Recreate any bot schedules (`axe bot schedule add`), subscriptions
(`axe subscription set` or `axe bot subscribe`), and cross-bot access grants if used.

### 4e. Rules, routines, services, and open tasks

- **Selection rules:** recreate each rule from `rules.json` with
  `new_axe rule add` (`--default` or `--match <key>=<value>`, `--use ...`,
  `--on ...`, `--priority ...`).
- **Routines:** recreate each routine template with
  `new_axe routine add --file <routine.json>`.
- **Services:** recreate each daemon or cron service from `services.json` with
  `new_axe service set <name> --command ... --owner bot:<name>` (plus `--cron`,
  `--cwd`, `--env`, `--restart` as needed).
- **Open tasks:** for any `pending`, `blocked`, or `escalated` tasks in
  `open-tasks.json` that you want to carry over, recreate them with
  `new_axe task add --owner bot:<name> --title "..." --detail-file <spec>`.

**Verify:** compare counts between `old_axe` and `new_axe` for `repo list`,
`doc list`, `bot list`, `rule list`, `service list --all`, and `task list`.

---

## 5. Re-point Telegram (agent + human)

Telegram allows only **one** `getUpdates` poller per BotFather token. Always
disable the channel on the old server before connecting it on Axe Cloud to
avoid `409 Conflict` errors.

1. **Disable Telegram on the old server** (for every bot listed in
   `$MIGRATE_DIR/inventory/telegram-status.txt`):

```sh
old_axe bot channel telegram set <bot> --disable
```

   Then stop the old `axe server` process so it cannot poll again.

2. **Connect each bot on Axe Cloud.** Place the BotFather token in a temporary
   `0600` file (or pass it over stdin) and run:

```sh
new_axe bot channel telegram connect <bot> --token-file /path/to/token
```

   Open the printed `https://t.me/<bot>?start=...` link in Telegram and tap
   **Start**. (For a scripted cutover that preserves your numeric owner and
   chat IDs without tapping Start, pass `--owner <user_id>` and `--chat <id>`;
   see [Telegram](telegram.md#scripted-installs).)

3. Mark your ops bot if needed:

```sh
new_axe bot channel telegram set <bot> --ops
```

4. Delete any temporary plaintext token files (`rm -f /path/to/token`).

**Verify:**

```sh
new_axe bot channel telegram status
```

Every migrated bot should show `active` with no `last_error`. Send a test
message in Telegram and confirm the bot replies via Axe Cloud.

---

## 6. Optional: add a hosted Scout node (human)

If you started on **Server-only** and want a cloud-hosted Linux sandbox
alongside your own node:

1. In `https://cloud.axe-os.io`, open your instance and go to the **Plan**
   card.
2. Select **Scout** (or **Dev** / **Pro**) and choose **Save plan**. The
   subscription switches immediately (prorated) and Axe Cloud provisions a
   hosted node named `cloud`.
3. Open your portal (`https://<uid>.axe-os.app`) → **Runtimes**, add a runtime
   on the `cloud` node, and sign in.
4. Bind any bot you want running in the cloud to that node:

```sh
new_axe bot set <bot> --node cloud --why "run on hosted Scout node"
```

---

## 7. Download and connect Axe Desktop (human, macOS)

1. Download the latest `Axe-Desktop-*-arm64.dmg` from
   [GitHub Releases](https://github.com/popodidi/axe/releases), open the
   `.dmg`, and drag **Axe** into `/Applications`.
2. On first launch (while builds are unsigned), right-click **Axe** in
   `/Applications` → **Open** (or **System Settings → Privacy & Security →
   Open Anyway**). See [Axe (macOS)](desktop.md) for full details.
3. Connect Desktop to your Axe Cloud instance using either path:
   - **Fastest (one-click API key pairing):** run `new_axe token pair` on your
     machine and open the printed
     `axe-desktop://connect?server=...&pair=...` link on your Mac. Desktop
     trades the 10-minute pairing code for its own API key stored in macOS
     Keychain.
   - **From the Axe Cloud console (also enrolls your Mac as a node):** click
     **Connect Axe Desktop** on your instance in `https://cloud.axe-os.io`.
     This opens an `axe-desktop://connect?server=...&code=...` link that adds
     the profile and can enroll the Mac as a node; paste an owner API key from
     the portal's **Settings → API Keys** when prompted.

**Verify:** the profile switcher in Axe Desktop shows your cloud instance
connected, and your bots appear in the chat sidebar.

---

## 8. Cut over your local CLI and keep a rollback window

Point your shell at Axe Cloud by default:

```sh
export AXE_SERVER="$NEW_SERVER"
export AXE_TOKEN_FILE="$NEW_TOKEN_FILE"
axe setup
```

Keep the old `axe server` stopped (disabled in `systemd`/`launchd`) and keep
`$MIGRATE_DIR` untouched for at least 7 days.

**Rollback:** if you need to return to your self-hosted server during the
rollback window:

1. Disable Telegram on Axe Cloud (`new_axe bot channel telegram set <bot> --disable`).
2. Re-enable Telegram on the old server (`old_axe bot channel telegram set <bot> --enable`)
   and start the old `axe server` and `axe node` again.
