---
title: "Migrate a self-hosted server to Axe Cloud"
description: "Agent-executable guide to back up a self-hosted axe server and move its bots, docs, goals, services and Telegram onto an Axe Cloud server, keeping your own machine as the node."
---

This guide is written for your coding agent (with a few marked human steps).
It moves an existing self-hosted `axe` server onto an Axe Cloud server
(`https://cloud.axe-os.io`, plan **Server-only**) and keeps your own machine
running as its node, with the same runtime logins, run folders and secrets.

## What moves (and what stays in your backup)

The agent copies your live configuration and working state through the `axe`
CLI:

- **Moves to Axe Cloud:** docs and skills (latest version) with their scope
  attachments, registered repos, selection rules, routines, bots (identity,
  conduct, notebook, labels, backup runtime, retro, access, paused state),
  bot schedules and subscriptions, goals, services (in the state they were
  in), open tasks, referenced blobs, Telegram channels, and your existing node
  (its runtime logins, run folders and sealed secrets stay on the machine).
- **Kept in your local backup:** the full SQLite history (closed task logs,
  chat transcripts, bot sessions) and `docs.git` commit history. Axe Cloud does
  not import a database file; keep the Step 1 backup for reference and
  rollback. Bots start fresh sessions on Axe Cloud; their notebooks carry over.

## Before you start

- **Human steps:** create the instance on `https://cloud.axe-os.io` (Step 2),
  create an owner API key in the new portal, pick a cutover window (your bots
  and long-running services pause for a few minutes), and give your agent the
  BotFather token of each Telegram bot (Step 5), for example through a sealed
  form (`axe form ask`).
- **Agent steps:** everything else.

Confirm the local `axe` CLI is up to date (`axe --version`) and reaches your
current server (`axe setup`). Commands below that start with `old_axe` or
`new_axe` use the helpers defined in Step 1 and Step 4, and `jq` for JSON.

---

## 1. Back up and inventory the self-hosted server (agent)

Never stop or change the old server before a full backup. On the server host,
as the user that runs `axe`:

```sh
export MIGRATE_DIR="$HOME/axe-cloud-migration-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$MIGRATE_DIR/inventory"
chmod 700 "$MIGRATE_DIR"

export OLD_SERVER="${AXE_SERVER:-http://127.0.0.1:8790}"
export OLD_TOKEN_FILE="${AXE_TOKEN_FILE:-$HOME/.config/axe/token}"
old_axe() { AXE_SERVER="$OLD_SERVER" AXE_TOKEN_FILE="$OLD_TOKEN_FILE" axe "$@"; }
```

### 1a. Snapshot the database and data directory

`axe backup` downloads a consistent snapshot of the server's SQLite database:

```sh
old_axe backup "$MIGRATE_DIR/axe.db"
```

Archive the rest of the data directory (default `~/.local/share/axe`; adjust
`OLD_DATA_DIR` if `[server] data_dir` or `XDG_DATA_HOME` differs) and your
`config.toml`:

```sh
OLD_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/axe"
tar -czf "$MIGRATE_DIR/server-files.tar.gz" \
  -C "$OLD_DATA_DIR" \
  $(for p in docs.git blobs channel.key; do [ -e "$OLD_DATA_DIR/$p" ] && echo "$p"; done)
cp -p "${AXE_CONFIG:-$HOME/.config/axe/config.toml}" "$MIGRATE_DIR/config.toml" 2>/dev/null || true
```

> Keep `channel.key` and `server-files.tar.gz` private (`0600`/`0700`); never
> commit or upload them.

### 1b. Export an inventory

```sh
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
for b in $(jq -r '.[]|select(.archived|not)|.name' "$MIGRATE_DIR/inventory/bots.json"); do
  old_axe bot show "$b" --json > "$MIGRATE_DIR/inventory/bot-$b.json"
  old_axe bot access show "$b" > "$MIGRATE_DIR/inventory/bot-$b.access.txt"
done
for s in $(jq -r '.[].name' "$MIGRATE_DIR/inventory/services.json"); do
  old_axe service show "$s" --json > "$MIGRATE_DIR/inventory/service-$s.json"
done
chmod 600 "$MIGRATE_DIR"/inventory/*
```

`service show --json` holds each service's command, folder, schedule and
environment (env values are plain text: keep the folder private).
`telegram-status.txt` starts with `owner: telegram user <id>`: Step 5 reuses
that id.

**Verify:** `$MIGRATE_DIR/axe.db` is non-empty, `server-files.tar.gz` exists,
and `inventory/` holds one `bot-<name>.json` per bot and one
`service-<name>.json` per service.

---

## 2. Create the Axe Cloud instance (human)

1. Open `https://cloud.axe-os.io` and choose **Continue with Google**.
2. On **Instances**, create an instance with plan **Server-only** (your own
   machine stays the node). Enter any promo code on the checkout page.
3. When the welcome page shows **Ready** (about 1-2 minutes), click
   **Open your axe** to sign in to `https://<uid>.axe-os.app`.
4. In the portal, open **Access → API keys**, create an owner API key, and
   hand it to your agent in a `0600` file, for example
   `~/.config/axe/cloud.token` on the node host.

**Verify (agent):**

```sh
export NEW_SERVER="https://<uid>.axe-os.app"
export NEW_TOKEN_FILE="$HOME/.config/axe/cloud.token"
chmod 600 "$NEW_TOKEN_FILE"
new_axe() { AXE_SERVER="$NEW_SERVER" AXE_TOKEN_FILE="$NEW_TOKEN_FILE" axe "$@"; }
new_axe token list
curl -s -H "Authorization: Bearer $(cat "$NEW_TOKEN_FILE")" "$NEW_SERVER/api/version"
```

Compare the cloud server's `version` with `axe --version` on your node. The
cloud server can be older than your install; a newer CLI and node work with it.
If your node's `config.toml` has `[node] auto_upgrade = "match"`, set it to
`"off"` before Step 3, or the node follows the server's build, down as well
as up.

---

## 3. Cut over: move your node to Axe Cloud (agent, in the cutover window)

From here until Step 5 your bots do not answer, and the node's runs and
long-running services stop; they start again under Axe Cloud in Step 4. The
old server stays up (with no node and no Telegram poller) so Step 4 can read
from it.

1. **Disable Telegram on the old server**, every bot in
   `telegram-status.txt` (Telegram allows one poller per bot token):

```sh
old_axe bot channel telegram set <bot> --disable
```

2. **Stop the old node only** (`axe node` or `axe dispatch` under `systemd`,
   `launchd` or a terminal; with `axe mono`, stop it and start `axe server`
   alone with the same environment). From now on the old server reports every
   service as stopped: take service states from the Step 1 inventory only. Do not delete `~/.local/share/axe`,
   `~/.config/axe/runtimes` or the node's run folders.
3. **Archive the node's run logs.** Axe Cloud numbers bot and task runs
   from 1 again, and a run whose log file already exists fails ("create log
   ...: File exists"); three failures pause the bot. Move the old run logs
   aside (default `~/.local/state/axe/logs`; keep `services/`, which running
   services write to):

```sh
L="$HOME/.local/state/axe/logs"; mkdir -p "$L/pre-cloud"
mv "$L/bots" "$L/pre-cloud/" 2>/dev/null || true
find "$L" -maxdepth 1 -type f -name '[0-9]*-[0-9]*' -exec mv -t "$L/pre-cloud" {} +
```

   Task run folders (`<workspace>/.runs/task-<id>`) are named by task id too:
   a new task with the same id reuses the old folder and sees its files.
   Housekeeping never deletes a folder holding files axe did not generate, but
   move aside old `task-<id>` folders that no service or script still uses.
4. **Join the cloud server** with a 10-minute code. `axe node join` writes the
   node's own key to `node-identity.json` beside your `config.toml` (it never
   leaves the host); if that file already exists, move it aside first:

```sh
new_axe node code --name <node-name>
axe node join "$NEW_SERVER" "<JOIN_CODE>"
```

5. **Start the node against Axe Cloud.** In your `systemd` unit, `launchd`
   plist or shell, set `AXE_SERVER` to `$NEW_SERVER` and remove any
   `AXE_TOKEN` variable (a set `AXE_TOKEN` wins over the identity key; an
   `AXE_TOKEN_FILE` for the old node key may stay, the identity wins over it):

```sh
AXE_SERVER="$NEW_SERVER" axe node
```

**Verify:** the node shows `connected` and its runtimes are listed (bots on a
runtime such as `codex-1` can only be created once it has reported them):

```sh
new_axe node list
new_axe runtimes list
```

---

## 4. Copy state to Axe Cloud (agent)

Read from `old_axe` and the Step 1 inventory, write with `new_axe`, in this
order (later items refer to earlier ones). Set `WHY="migrate from
self-hosted"`.

1. **Repos:** for each entry of `repos.json`:
   `new_axe repo set <name> <url>` (add `--default-branch` if it has one).
2. **Docs:** for each path in `docs.json`:

```sh
old_axe doc show "$p" > "$MIGRATE_DIR/doc.tmp"
new_axe doc set "$p" "$MIGRATE_DIR/doc.tmp" -m "$WHY"
```

3. **Blobs** referenced by docs or open tasks (`blobs.txt`): `old_axe blob
   show <sha256> -o "$MIGRATE_DIR/blob.tmp"`, then `new_axe blob add
   "$MIGRATE_DIR/blob.tmp"` (same bytes, same SHA-256).
4. **Rules:** compare `rules.json` with `new_axe rule list --json` and add the
   missing ones: `new_axe rule add --match <key>=<value> --use
   <harness>[:<model>[:<effort>]] --priority <n>` (`--default` for an empty
   match).
5. **Bots:** for each `bot-<name>.json`, write
   `jq '{name,agent,identity,conduct,notes,labels,nudge_after:"\(.nudge_after_seconds)s"}'`
   to a file and create it on your node. Add `--owner-only` when
   `bot-<name>.access.txt` has no `local_bots` grant (new bots are open to
   other local bots by default). Then restore its backup runtime and retro:

```sh
new_axe bot add --file "$MIGRATE_DIR/add-<name>.json" --node <node-name> --owner-only
new_axe bot set <name> --backup <backup> --why "$WHY"
new_axe bot set <name> --retro on --retro-every 7d --retro-at "mon 01:00" --retro-size 5 --why "$WHY"
```

   A new bot runs once right away to introduce itself.
6. **Goals, proposed:** for each goal in `goals.json` that is active, proposed
   or paused, write
   `{name,intent,deadline,budget_cost_week,budget_attention_week,bots,labels,owner}`
   to a file and run `new_axe goal add --file <goal.json>`. Do not activate
   yet: activating adds a `goal-review` schedule to each bot that has no
   schedule for the goal.
7. **Bot schedules:** for each entry of `.schedules` in `bot-<name>.json`
   (add `--goal <goal>` when it has one; pause the ones with `"enabled": false`):

```sh
new_axe bot schedule add <schedule> --bot <name> --cron "<cron>" --timezone <tz> --objective "<objective>" --why "$WHY"
new_axe bot schedule pause <schedule> --bot <name> --why "$WHY"
```

8. **Activate goals** that were active: `new_axe goal activate <goal> --why "$WHY"`.
9. **Routines:** `new_axe routine add --file <routine.json>` for each routine
   template (`routines.txt`).
10. **Services:** for each `service-<name>.json`: owner `.bot`, `--command`,
    `--cwd`, and either `--cron` / `--timezone` from `.schedule` or
    `--restart`; repeat `--env` for each `.env` entry, `--label` for each
    label, `--api-token` if set. A new service starts at once, so stop the
    ones whose `.status.state` in the Step 1 `service-<name>.json` was
    `stopped` or `exited` right after:

```sh
new_axe service set <service> --owner bot:<bot> --command "<command>" --cwd <cwd> --restart on-failure
new_axe service stop <service>
```

    A service's folder, files and sealed secrets live on the node, so they are
    still there when the same machine joined in Step 3.
11. **Subscriptions:** for each entry of `.subscriptions` in
    `bot-<name>.json` (`target_kind` label, service, routine or all):

```sh
new_axe bot subscribe <name> --label <label> --wake escalated --ride new,done --owned-wake done,escalated --batch 5m --why "$WHY"
new_axe bot subscribe <name> --service <service> --wake failed,crash_loop --batch 1m --why "$WHY"
```

    Owner subscriptions (`owner-subscriptions.json`): `new_axe subscription set`.
12. **Doc attachments:** `doc list --json` does not show scopes; list each
    scope (`global`, `label:<l>` for every bot and goal label, `owner:bot:<b>`
    for every bot, `repo:<r>`) and attach what it holds (paths may be folders):

```sh
old_axe doc list --scope owner:bot:<name> --json
new_axe doc attach <path> owner:bot:<name>
```

13. **Open tasks** you want to carry over (`open-tasks.json`):
    `new_axe task add --owner bot:<name> --title "..." --detail-file <spec>`.
14. **Paused bots:** `new_axe bot pause <name>` for each bot whose `.state`
    was `paused`.

**Verify:** the counts match between `old_axe` and `new_axe` for `repo list`,
`doc list`, `bot list`, `rule list`, `routine list`, `service list --all`,
`goal list` and `task list`; per bot, the number of `.schedules` and
`.subscriptions` in `bot show --json` and the `identity`, `conduct`, `notes`,
`agent`, `backup` fields; per scope, `doc list --scope`; and each doc body
(`doc show` on both sides) is identical.

---

## 5. Re-point Telegram (agent, with the human's tokens)

1. **Stop the old server** now and keep it stopped (disable its `systemd` or
   `launchd` unit), so it can never poll again. A node unit that `Wants=` or
   `Requires=` the server starts it again on its next restart; under
   `systemd`, a drop-in on the server unit with
   `ConditionPathExists=!<node-identity.json path>` keeps it down while the
   node is joined to Axe Cloud.
2. **Connect each bot on Axe Cloud** with its BotFather token, read from a
   `0600` file or stdin. Reuse the owner id from `telegram-status.txt` so
   nobody has to tap Start, and the chats listed for the bot (see
   [Telegram](telegram.md#scripted-installs)); add `--ops` for the bot that was
   the ops bot:

```sh
new_axe bot channel telegram connect <bot> --token-file /path/to/token --owner <user_id> --ops
```

   Without `--owner`, open the printed `https://t.me/<bot>?start=...` link and
   tap **Start**.
3. Delete the token files (`rm -f /path/to/token`).

**Verify:** `new_axe bot channel telegram status` shows every bot `active`
with no error; send each bot a message in Telegram and get a reply. If a bot
answers with "paused after 3 consecutive failed runs", read `new_axe bot log
<bot>`: "File exists" means Step 3.3 was skipped; archive the logs, then
`new_axe bot resume <bot>`.

---

## 6. Switch your CLI and keep a rollback window

```sh
export AXE_SERVER="$NEW_SERVER"
export AXE_TOKEN_FILE="$NEW_TOKEN_FILE"
axe setup
```

Keep the old server's unit disabled and `$MIGRATE_DIR`, the old data
directory and the old `config.toml` untouched for at least 7 days.

**Rollback** (about a minute, nothing lost on the old side; anything done on
Axe Cloud since the cutover stays there):

1. Disable Telegram on Axe Cloud for every bot:
   `new_axe bot channel telegram set <bot> --disable`.
2. Stop the node, then move its cloud identity aside, or it keeps
   authenticating as the cloud node and the old server answers `unauthorized`:
   `mv ~/.config/axe/node-identity.json ~/.config/axe/node-identity.json.cloud`
   (it sits beside your `config.toml`).
3. Re-enable and start the old server (remove any drop-in you added in Step 5
   to keep it down), then re-enable Telegram on it:
   `old_axe bot channel telegram set <bot> --enable`. The server must be up
   first: against a stopped server the CLI retries for two minutes and fails.
4. Point the node back at the old server (`AXE_SERVER` and its old token, as
   before Step 3, and `[node] auto_upgrade` if you changed it) and start it;
   check `old_axe node list` shows it
   `connected`.

---

## Optional: a hosted node

If you later want a cloud-hosted Linux node next to your own machine, switch
the instance's plan to **Scout** (or **Dev** / **Pro**) in
`https://cloud.axe-os.io` → your instance → **Plan**. Axe Cloud then adds a
node named `cloud`; add and sign in a runtime on it from the portal's
**Runtimes** view, and move a bot there with
`new_axe bot set <bot> --node cloud --why "..."`. Its run folders and secrets
do not follow it from your machine.

### Move everything onto the hosted node

To retire your machine as a node, move its bots and services in this order.
Keep your machine connected and idle afterwards as the rollback.

1. **Runtimes first.** `bot set --node` is refused unless the target node has
   the bot's primary **and** backup runtimes, so add and sign in every runtime
   the bots use (`new_axe runtimes list` on both nodes). A static login (a
   Claude setup token or an API key) can be signed in on both nodes; a
   ChatGPT login for Codex rotates its refresh token, so sign it in fresh on
   the hosted node rather than reusing your machine's.
2. **Claude Code as root.** The hosted node runs its agents as root inside a
   sandbox, and Claude Code refuses `--dangerously-skip-permissions` as root
   unless `IS_SANDBOX=1` is set. Until the hosted image sets it, every Claude
   run fails at once and the bot pauses after three failures. Wrap `claude` on
   the node so it runs with `IS_SANDBOX=1`.
3. **Files outside the run folders.** The node's home is `/root`, with run
   folders under `/root/workspace/.runs`. Copy each bot's run folder
   (`bot-<name>`, including its `.secrets`) and each service's folder, plus
   anything the bots' notes, skills or scripts use outside them: tools in
   `~/.local/bin`, state in `~/.local/state`, global CLIs (reinstall at the
   same version), fonts or browser caches. A service command or script with
   absolute paths (`/home/<user>/...`) needs those paths on the node: keep
   service folders as real directories there (a `task-<id>` folder under the
   node's own run folders can be reused by a new task with the same id) and
   link bot folders to the node's. The node's Debian has no `curl`; install it
   with `apt-get` before an npm package whose installer downloads with it.
4. **Bots without services**, one at a time:
   `new_axe bot set <bot> --node cloud --why "$WHY"`, then check its next run
   succeeds (`new_axe bot show <bot>`: `failures: 0`).
5. **A bot with services:** its services move with it and a running one
   restarts on the node at once. For exactly one restart of a long-running
   service, stop it, copy its folder once more, move the bot, then start it:

```bash
new_axe service stop <service>
new_axe bot set <bot> --node cloud --why "$WHY"
new_axe service start <service>
```

   Run these with the shell's stop-on-error (`set -e`): if the move is
   refused, the service must not start again on your machine.

**Verify:** `new_axe node list` shows your machine with no bots and no
services and `cloud` with all of them; `new_axe service list --all` shows the
same states as before; each bot answers one Telegram message.
