---
title: "Upgrade to v0.13"
description: "Step by step from v0.12.0 to v0.13.0: back up, upgrade server and nodes, update `axe form ask` scripts, and verify."
---

v0.13.0 upgrades the database from schema v53 to v55 in place on first start
and requires `--channel` on `axe form ask`. Protocol level (`2`), minimum
protocol (`0`), config format, and API/node keys are unchanged from v0.12.0.

The commands below assume the default paths (`~/.local/share/axe/axe.db`,
`http://127.0.0.1:8790`). Adjust for `$AXE_DB`, `$AXE_CONFIG`, or `$AXE_SERVER`
if customized.

## What changes for operators

| Change | Type | Action |
|---|---|---|
| Schema v53 → v54: bot subscriptions move to a shared principal-keyed `subscriptions` table and notification tables are added ([`db.rs`](../../../crates/axe-core/src/db.rs)) | One-way rebuild | Back up before upgrading; rolling back to v0.12.0 requires restoring the backup |
| Schema v54 → v55: adds nullable `runs.end_reason` ([`db.rs`](../../../crates/axe-core/src/db.rs)) | Additive | Automatic on first server start |
| `axe form ask` requires `--channel chat` or `--channel tg`; `--no-telegram` is removed | CLI breaking | Add `--channel tg` wherever `--bot` is passed; replace `--no-telegram` test forms with `--channel chat --chat ID` |
| Exited long-running services (`--restart never`, or `on-failure` after a clean exit) stay `exited` across node restarts, upgrades, or drains | Behaviour | Only `--restart always` auto-starts on node restart; to re-run an exited service, run `axe service stop NAME` then `axe service start NAME` |
| Config, tokens, and protocol | Unchanged | None |

Full release notes: [CHANGELOG (v0.13.0)](../../../CHANGELOG.md#v0130) and [Notifications](../concepts/notifications.md).

## 1. Back up

With v0.12.0 still running:

```sh
axe --version
mkdir -p ~/backups
axe backup ~/backups/axe-pre-v0.13.db
[ ! -e ~/.local/share/axe/channel.key ] || cp -p ~/.local/share/axe/channel.key ~/backups/axe-pre-v0.13.channel.key
```

Check: `ls -lh ~/backups/axe-pre-v0.13.db` is non-empty (keep `channel.key` alongside it if you use Telegram; see [Configuration](../reference/config.md)).

## 2. Upgrade server and nodes

Stop the server and nodes (or let nodes with `[node] auto_upgrade = "match"` follow the server), then upgrade the binary on the server and each node machine:

```sh
axe upgrade --version v0.13.0
```

Start `axe server` (or `axe mono`) first so it runs the v53 → v55 schema migration on open, then start each `axe node`.

## 3. Update scripts

Search scripts, skills, and bot conducts for `axe form ask`:

- Telegram forms: pass `--channel tg` alongside `--bot NAME`.
- Desktop chat or test forms: pass `--channel chat` (and `--chat ID` for a specific chat) instead of the removed `--no-telegram` flag.

## 4. Verify

```sh
axe --version
curl -sf http://127.0.0.1:8790/healthz
axe node list
axe task list
axe setup
```

Confirm `axe --version` reports `0.13.0` on the server and every node, `/healthz` returns `{"ok":true}`, and every node is `connected`.

## Roll back

v0.12.0 refuses a schema v55 database and cannot read the rebuilt `subscriptions` table. Stop the server and nodes, downgrade, and restore the backup:

```sh
axe upgrade --version v0.12.0
for f in axe.db axe.db-wal axe.db-shm; do [ ! -e ~/.local/share/axe/$f ] || mv ~/.local/share/axe/$f ~/.local/share/axe/$f.v0.13; done
cp ~/backups/axe-pre-v0.13.db ~/.local/share/axe/axe.db
[ ! -e ~/backups/axe-pre-v0.13.channel.key ] || install -m 600 ~/backups/axe-pre-v0.13.channel.key ~/.local/share/axe/channel.key
```

Start the server and nodes again. Changes made after the backup are not included.
