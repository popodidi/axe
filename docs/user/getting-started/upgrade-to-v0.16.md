---
title: "Upgrade to v0.16"
description: "Step by step from v0.15.0 to v0.16.0: back up, upgrade the server then nodes (schema v58 → v64, one-way), and verify."
---

v0.16.0 upgrades the database from schema v58 to v64 in place on first start.
Two steps rewrite data (v62 and v63), so a v0.15.0 binary cannot use the
upgraded database: back up first, and roll back only by restoring that backup.
The node and CLI protocol moves from 2 to 3 (`PROTOCOL = 3`, `MIN_PROTOCOL = 0`
in [`version.rs`](../../../crates/axe-core/src/version.rs)): v0.15.0 nodes keep
working against a v0.16.0 server, so upgrade the server first, then nodes.

The commands below assume the default paths (`~/.local/share/axe/axe.db`,
`http://127.0.0.1:8790`). Adjust for `$AXE_DB`, `$AXE_CONFIG`, or `$AXE_SERVER`
if customized.

## What changes for operators

| Change | Type | Action |
|---|---|---|
| Schema v59, v60, v61, v64: work leases and fence tokens, allowed nodes and task pins, session nodes, run and event indexes ([`db.rs`](../../../crates/axe-core/src/db.rs)) | Additive | Automatic on first server start |
| Schema v62: every service gets a node (its owner bot's first allowed node), then `services.node` is required ([`service.rs`](../../../crates/axe-core/src/service.rs)) | One-way | Back up before upgrading |
| Schema v63: `--on` node rules, `node=` / `node-label=` match keys and each bot's `agent` / `backup` become ordered (node, runtime) lists in rules that choose what they chose, then those columns are dropped ([`rule_migrate.rs`](../../../crates/axe-core/src/rule_migrate.rs)) | One-way | Back up before upgrading; check `axe rule list` afterwards |
| `--agent` and `--backup` on `axe bot set NAME` now edit the bot's `bot=NAME` rule; a harness entry in a `bot=` rule fails over to that harness's other healthy runtimes (name a runtime, e.g. `--use claude-1:opus`, to pin one) | Behavior | Review `bot=` rules that should not fail over |
| Protocol 2 → 3: exact runtime entries; v0.15.0 nodes skip them and keep polling | Protocol | Upgrade the server first, then nodes |
| Push dispatch (`[node] push_dispatch`, on by default for v0.16.0 nodes) | Additive | None; set it to `false` to keep a node polling |
| `axe routine list` prints a table | CLI | Scripts that parse its output add `--json` |
| Axe Desktop is now **Axe** (`Axe.app`) and **Axe Edge** (`Axe Edge.app`); Settings has no update channel | Desktop | Install Axe from the release `.dmg`; see [Install](install.md) |

Full release notes: [v0.16.0](https://github.com/popodidi/axe/releases/tag/v0.16.0).

## 1. Back up

A v0.15.0 binary refuses to open a schema v64 database (`database schema 64 is
newer than supported 58`), and v62/v63 change data in place. Back up while
v0.15.0 is still running:

```sh
axe --version
mkdir -p ~/backups
axe backup ~/backups/axe-pre-v0.16.db
[ ! -e ~/.local/share/axe/channel.key ] || cp -p ~/.local/share/axe/channel.key ~/backups/axe-pre-v0.16.channel.key
axe rule list | tee ~/backups/axe-pre-v0.16.rules.txt
```

Check: `ls -lh ~/backups/axe-pre-v0.16.db` is non-empty.

## 2. Upgrade the server, then nodes

Stop the server and upgrade its binary:

```sh
axe upgrade --version v0.16.0
```

Start `axe server` (or `axe mono`) so it runs the v58 → v64 migration on open.
Then upgrade each node machine the same way (or let nodes with
`[node] auto_upgrade = "match"` follow the server) and start each `axe node`.

## 3. Verify

```sh
axe --version
curl -sf http://127.0.0.1:8790/healthz
axe node list
axe rule list
axe task list
axe setup
```

Confirm `axe --version` reports `0.16.0` on the server and every node,
`/healthz` returns `{"ok":true}`, and every node is `connected`. Compare
`axe rule list` with `~/backups/axe-pre-v0.16.rules.txt`: node rules and each
bot's primary and backup runtime now appear as ordered `--use` entries, and
`axe rule explain --bot NAME` shows the list a bot runs on.

## Roll back

Stop the server and nodes, downgrade to v0.15.0, and restore the pre-upgrade
backup (the upgraded database cannot be used by v0.15.0):

```sh
axe upgrade --version v0.15.0
for f in axe.db axe.db-wal axe.db-shm; do [ ! -e ~/.local/share/axe/$f ] || mv ~/.local/share/axe/$f ~/.local/share/axe/$f.v0.16; done
cp ~/backups/axe-pre-v0.16.db ~/.local/share/axe/axe.db
[ ! -e ~/backups/axe-pre-v0.16.channel.key ] || install -m 600 ~/backups/axe-pre-v0.16.channel.key ~/.local/share/axe/channel.key
```

Start the server and nodes again. Changes made after the backup are not included.
