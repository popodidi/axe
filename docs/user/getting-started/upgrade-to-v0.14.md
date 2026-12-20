---
title: "Upgrade to v0.14"
description: "Step by step from v0.13.0 to v0.14.0: back up, upgrade server and nodes (additive schema v55 → v57), and verify."
---

v0.14.0 upgrades the database from schema v55 to v57 in place on first start.
Both schema steps are additive, and there are no breaking CLI, config, token,
or protocol changes from v0.13.0 (`PROTOCOL = 2`, `MIN_PROTOCOL = 0`).

The commands below assume the default paths (`~/.local/share/axe/axe.db`,
`http://127.0.0.1:8790`). Adjust for `$AXE_DB`, `$AXE_CONFIG`, or `$AXE_SERVER`
if customized.

## What changes for operators

| Change | Type | Action |
|---|---|---|
| Schema v55 → v56: adds nullable `nodes.stt_model` for per-node speech-to-text models ([`db.rs`](../../../crates/axe-core/src/db.rs)) | Additive | Back up before upgrading; automatic on first server start |
| Schema v56 → v57: adds `client_version` on `chat_messages` and `bot_wakes` ([`db.rs`](../../../crates/axe-core/src/db.rs)) | Additive | Automatic on first server start |
| New operator tools: `axe stt`, `axe rc`, `axe call`, `axe mcp`, and `axe chat prune` (clean up empty draft threads created before v0.14.0) | Additive | Optional; see [MCP](../guides/mcp.md), [API reference](../reference/api.md#remote-control), and [Axe chat](../guides/axe-chat.md#client) |
| Node self-upgrade run handoff (`axe node --handoff-level`): active task runs stay alive across self-upgrades once the node runs v0.14.0+ | Additive | Automatic on subsequent self-upgrades |
| Config, tokens, and protocol | Unchanged | None |

Full release notes: [CHANGELOG (v0.14.0)](../../../CHANGELOG.md#v0140).

## 1. Back up

Even though schema v56 and v57 are additive, a v0.13.0 binary refuses to open a
schema v57 database (`database schema 57 is newer than supported 55`). Back up
while v0.13.0 is still running:

```sh
axe --version
mkdir -p ~/backups
axe backup ~/backups/axe-pre-v0.14.db
[ ! -e ~/.local/share/axe/channel.key ] || cp -p ~/.local/share/axe/channel.key ~/backups/axe-pre-v0.14.channel.key
```

Check: `ls -lh ~/backups/axe-pre-v0.14.db` is non-empty.

## 2. Upgrade server and nodes

Stop the server and nodes (or let nodes with `[node] auto_upgrade = "match"` follow the server), then upgrade the binary on the server and each node machine:

```sh
axe upgrade --version v0.14.0
```

Start `axe server` (or `axe mono`) first so it runs the v55 → v57 schema migration on open, then start each `axe node`.

## 3. Verify

```sh
axe --version
curl -sf http://127.0.0.1:8790/healthz
axe node list
axe task list
axe setup
```

Confirm `axe --version` reports `0.14.0` on the server and every node, `/healthz` returns `{"ok":true}`, and every node is `connected`. Optionally preview empty legacy draft threads with `axe chat prune` (pass `--apply` to remove them).

## Roll back

Stop the server and nodes, downgrade to v0.13.0, and restore the pre-upgrade backup:

```sh
axe upgrade --version v0.13.0
for f in axe.db axe.db-wal axe.db-shm; do [ ! -e ~/.local/share/axe/$f ] || mv ~/.local/share/axe/$f ~/.local/share/axe/$f.v0.14; done
cp ~/backups/axe-pre-v0.14.db ~/.local/share/axe/axe.db
[ ! -e ~/backups/axe-pre-v0.14.channel.key ] || install -m 600 ~/backups/axe-pre-v0.14.channel.key ~/.local/share/axe/channel.key
```

Start the server and nodes again. Changes made after the backup are not included.
