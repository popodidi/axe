---
title: "Upgrade to v0.15"
description: "Step by step from v0.14.0 to v0.15.0: back up, upgrade server and nodes (additive schema v57 → v58), and verify."
---

v0.15.0 upgrades the database from schema v57 to v58 in place on first start.
The migration is additive, and there are no breaking CLI, config, token, or
protocol changes from v0.14.0 (`PROTOCOL = 2`, `MIN_PROTOCOL = 0`).

The commands below assume the default paths (`~/.local/share/axe/axe.db`,
`http://127.0.0.1:8790`). Adjust for `$AXE_DB`, `$AXE_CONFIG`, or `$AXE_SERVER`
if customized.

## What changes for operators

| Change | Type | Action |
|---|---|---|
| Schema v57 → v58: adds the shared metadata-only substring search index (`search::SCHEMA`, FTS5 trigram + short-query tables; [`db.rs`](../../../crates/axe-core/src/db.rs)) | Additive | Back up before upgrading; automatic on first server start |
| Shared search (`GET /api/search`) and per-kind IAM enforced on `GET /api/search` and `GET /api/refs` ([API reference](../reference/api.md)) | Security / API | None for standard owner/bot tokens; custom read-only keys only see resource kinds they have permission to read |
| Bots can set/clear their own `backup` runtime and manage own-area routing rules | Additive | None |
| macOS app display name is now **Axe** (preserves in-place upgrades and Keychain continuity) | Desktop | Update via **Axe → Check for Updates** or the release `.dmg` |
| Config, tokens, and protocol | Unchanged | None |

Full release notes: [CHANGELOG (v0.15.0)](../../../CHANGELOG.md#v0150).

## 1. Back up

Even though schema v58 is additive, a v0.14.0 binary refuses to open a schema
v58 database (`database schema 58 is newer than supported 57`). Back up while
v0.14.0 is still running:

```sh
axe --version
mkdir -p ~/backups
axe backup ~/backups/axe-pre-v0.15.db
[ ! -e ~/.local/share/axe/channel.key ] || cp -p ~/.local/share/axe/channel.key ~/backups/axe-pre-v0.15.channel.key
```

Check: `ls -lh ~/backups/axe-pre-v0.15.db` is non-empty.

## 2. Upgrade server and nodes

Stop the server and nodes (or let nodes with `[node] auto_upgrade = "match"` follow the server), then upgrade the binary on the server and each node machine:

```sh
axe upgrade --version v0.15.0
```

Start `axe server` (or `axe mono`) first so it runs the v57 → v58 schema migration and builds the metadata search index on open, then start each `axe node`.

## 3. Verify

```sh
axe --version
curl -sf http://127.0.0.1:8790/healthz
axe node list
axe task list
axe setup
```

Confirm `axe --version` reports `0.15.0` on the server and every node, `/healthz` returns `{"ok":true}`, and every node is `connected`.

## Roll back

Stop the server and nodes, downgrade to v0.14.0, and restore the pre-upgrade backup:

```sh
axe upgrade --version v0.14.0
for f in axe.db axe.db-wal axe.db-shm; do [ ! -e ~/.local/share/axe/$f ] || mv ~/.local/share/axe/$f ~/.local/share/axe/$f.v0.15; done
cp ~/backups/axe-pre-v0.15.db ~/.local/share/axe/axe.db
[ ! -e ~/backups/axe-pre-v0.15.channel.key ] || install -m 600 ~/backups/axe-pre-v0.15.channel.key ~/.local/share/axe/channel.key
```

Start the server and nodes again. Changes made after the backup are not included.
