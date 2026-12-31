---
title: "Upgrade to v0.12"
description: "Step by step from v0.11.0 to v0.12: back up, rehearse on a copy, upgrade server and nodes together, replace the instance token with an owner API key and node keys, give old work a bot, and update scripts."
---

v0.12 changes how everything signs in and who owns work. An upgrade from
v0.11.0 is not a binary swap: the server no longer reads an instance token,
so the CLI and every node get `401 unauthorized` until they have new keys.
Follow these steps in order. Each ends with a check; stop at the first one
that fails and [roll back](#roll-back).

**`axe mono` on one machine:** skip steps 5 and 6. On loopback it needs no
sign-in, and `axe mono --auth` writes a new owner key to
`~/.config/axe/token` itself. Back up (step 1) all the same.

The commands assume the default paths: database
`~/.local/share/axe/axe.db`, config and keys in `~/.config/axe/`, server at
`http://127.0.0.1:8790`. If you moved any of them (`$AXE_DB`, `$AXE_CONFIG`,
`$AXE_TOKEN_FILE`, `$AXE_SERVER`), use your paths. Run every command as the
user that runs axe.

## What changes

| Change | Who must act |
|---|---|
| Schema v38 becomes v53, in place, one way: v0.11.0 refuses the upgraded database (`database schema 53 is newer than supported 38`) | Everyone: back up first |
| Every bot lives on one node and uses only that node's runtimes. The upgrade binds each bot to the node it ran on; with several nodes, `axe bot add` needs `--node` and `axe runtimes add` needs `--node` or `--bot` | Installs with more than one node (see [Bots on no node](#bots-on-no-node)) |
| No instance token: the server ignores `~/.config/axe/token` and `$AXE_TOKEN_FILE`. Its first credential is the ops token (`ops.token` beside the database), which can only mint login links | Every `axe server` + `axe node` install |
| The CLI needs an owner API key, each node its own node key; a node refuses to run on the owner key | Same |
| `--owner bot:<name>` is required from a shell on `axe task add`, `axe routine add`, `axe service set`, `axe goal add` and `axe tunnel add`; the `--bot` flag of `axe service set` is gone | Scripts and habits that create work |
| Work still owned by `human` (from before this release) never runs until a bot owns it | Installs with open human-owned tasks, routines or services |
| A node and its server must run the same release | Installs with nodes on other machines |
| A bot cannot wake another bot: it asks with `axe chat send <bot> '…'`. `[experimental] axe_chat`, `--experimental-chat` and `AXE_EXPERIMENTAL_CHAT` are ignored with a warning (chat is always on) | Installs with more than one bot, or that set the flag |

The full list is in the [CHANGELOG](../../../CHANGELOG.md).

## 1. Back up

With the old release still running:

```sh
axe --version                                    # axe 0.11.0 (...)
mkdir -p ~/backups
axe backup ~/backups/axe-pre-v0.12.db            # consistent snapshot, checked
[ ! -e ~/.local/share/axe/channel.key ] || cp -p ~/.local/share/axe/channel.key ~/backups/axe-pre-v0.12.channel.key   # unseals your Telegram tokens
cp -p ~/.config/axe/token ~/backups/token-v0.11   # the old instance token, for a rollback
```

Check: `ls -l ~/backups` lists the database, the token and (with
Telegram) the key. A backup without its `channel.key` loses every Telegram
channel on restore ([Configuration](../reference/config.md)).

## 2. Rehearse on a copy (recommended)

The upgrade runs on the server's first start and cannot be undone, so try
the new release on a copy first. Download it without installing it:

```sh
v=v0.12.0; d=$(mktemp -d)
curl -fsSLo "$d/axe-$v-linux-x86_64.tar.gz" https://github.com/popodidi/axe/releases/download/$v/axe-$v-linux-x86_64.tar.gz
curl -fsSLo "$d/axe-$v-linux-x86_64.tar.gz.sha256" https://github.com/popodidi/axe/releases/download/$v/axe-$v-linux-x86_64.tar.gz.sha256
(cd "$d" && sha256sum -c axe-$v-linux-x86_64.tar.gz.sha256 && tar xzf axe-$v-linux-x86_64.tar.gz)
"$d/axe" --version                               # the new release
```

(macOS: `axe-$v-macos-aarch64.tar.gz` and `shasum -a 256 -c`.) Then start it
on a copy of the backup, on another port, with an empty config and no
sign-in (loopback only). The copy has no `channel.key`, so it never polls
your Telegram bots:

```sh
r=$(mktemp -d)
cp ~/backups/axe-pre-v0.12.db "$r/axe.db"
: > "$r/config.toml"
AXE_DB="$r/axe.db" AXE_CONFIG="$r/config.toml" "$d/axe" server --listen 127.0.0.1:8799 --no-auth > "$r/server.log" 2>&1 &
p=$!
sleep 3; curl -sf 127.0.0.1:8799/healthz; echo                 # {"ok":true}
AXE_SERVER=http://127.0.0.1:8799 "$d/axe" task list --all      # your tasks
AXE_SERVER=http://127.0.0.1:8799 "$d/axe" bot list             # your bots
AXE_SERVER=http://127.0.0.1:8799 "$d/axe" setup                # "Give work a bot": what step 7 will ask
kill $p; cat "$r/server.log"; rm -rf "$r"
```

Check: healthz answers, the lists match the live install and the log has no
`Error`. A failure here costs nothing: the live install is untouched.

### Bots on no node

From v0.11.0 there is one node, so the upgrade binds every bot to it and
there is nothing to do. An install that ran a v0.12 pre-release (an `edge`
build) can hold bots with no node (`node: node:default` in `axe bot show`).
With exactly one node they move to it on the upgrade. With two or more
nodes the server refuses to start, changes nothing and prints:

```text
schema 51: bots atlas, ops live on no node and this server has 2 nodes (desk, laptop), so axe cannot tell where they live. With the axe release you ran before, bind each one: `axe bot set NAME --node ID --why "bind before upgrade"` (ids from `axe node list`), then start this release again. The database is unchanged.
```

Fix it with the release you ran before, then upgrade again:

```sh
axe node list                                       # the node ids
for b in $(axe bot list --all --json | jq -r '.[].name'); do echo "$b $(axe bot show "$b" | grep '^node:')"; done   # node:default needs one
axe bot set atlas --node desk --why "bind before upgrade"     # each bot the message names
```

Check: `axe bot show NAME` prints `node: node:<id>` for every bot the
message named; run the rehearsal again before step 3.

## 3. Stop the nodes, upgrade, restart the server

Upgrade the server and every node in the same window: a v0.11.0 node cannot
work with a v0.12 server (its token is gone, and node registration
changed). Stop each node first, on every machine (however you run it:
`systemctl stop`, Ctrl-C, ...). Then, on the server's machine:

```sh
axe upgrade --version v0.12.0     # verifies the sha256 and swaps the binary
```

Restart `axe server` (on a node-only machine, run `axe upgrade --version
v0.12.0` there too, but leave its node stopped until step 6). The server
upgrades the database on start and logs where its ops token is:

```text
axe server: ops token (login links only) at /home/you/.local/share/axe/ops.token
```

Check: `curl -sf http://127.0.0.1:8790/healthz` answers `{"ok":true}`, and
`axe task list` fails with `unauthorized: set AXE_TOKEN or AXE_TOKEN_FILE
to an API key` (expected: the old token no longer works).

## 4. Where the server is

Set `AXE_SERVER` to the address the server answers on, as the browser would
reach it (this is also the `Origin` the next step sends). On the server's
machine with the default listen address:

```sh
export AXE_SERVER=http://127.0.0.1:8790
```

## 5. An owner API key for the CLI

The ops token signs in a browser session; the session creates an owner API
key; the key goes where the CLI looks for it, `~/.config/axe/token`.

**With a browser:** run `AXE_TOKEN_FILE=~/.local/share/axe/ops.token axe
web login-link`, open the link (prefix the server's address if it prints
only a path), then **Access > API Keys & Sessions > Create**. Copy the key
(it is shown once) and save it with `install -m 600 /dev/stdin
~/.config/axe/token` (paste, then Ctrl-D).

**Without a browser** (an agent, or SSH only), the same steps with `curl`;
nothing secret is printed:

```sh
ops=~/.local/share/axe/ops.token
path=$(AXE_TOKEN_FILE=$ops axe web login-link --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["path"])')
jar=$(mktemp)
curl -s -o /dev/null -w 'sign-in: %{http_code}\n' -c "$jar" "$AXE_SERVER$path"     # sign-in: 303
(umask 077; curl -sf -b "$jar" -H "Origin: $AXE_SERVER" -H 'Content-Type: application/json' \
  -d '{"label":"cli"}' "$AXE_SERVER/api/tokens" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' > ~/.config/axe/token.new)
rm -f "$jar"
[ -s ~/.config/axe/token.new ] && mv ~/.config/axe/token.new ~/.config/axe/token   # only a key that was made
```

Check:

```sh
axe token list    # your key (api_key, owner, cli) and the session that made it
axe task list     # your tasks again
```

The session row (`session ... login link N`) is a 30-day owner sign-in only
the cookie file held, now deleted: revoke it with `axe token revoke <id>`.
A CLI on another machine gets its own key: `axe token create --label
<device>`, saved the same way.

## 6. A key for each node

A node needs a key that speaks for that node only; on the owner key it
exits with `actor "dispatcher" does not match this credential's principal
owner`. The upgrade kept your node's id: find it, mint its key, and start
the node with it.

```sh
axe node list --all       # <id>  active  offline  ...  bots atlas  ...
id=<the node's id>
(umask 077; axe node rotate-key "$id" --grace 0 --json \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["secret"])' > ~/.config/axe/node.token)
AXE_TOKEN_FILE=~/.config/axe/node.token axe node
```

`axe node rotate-key <id>` without `--json` prints the key and this start
command. For a node on another machine, run `rotate-key` on the server's
machine and save the key on that node's machine; a new machine is `axe node
add <name>` instead ([Split server and node](split-server-and-node.md)).

Make the node's start command (its service unit, script or terminal)
always set `AXE_TOKEN_FILE=~/.config/axe/node.token`, and keep the owner key
in `~/.config/axe/token` for the CLI. Under systemd, a drop-in does it:
`systemctl edit <node unit>`, then add `[Service]` and
`Environment=AXE_TOKEN_FILE=<home>/.config/axe/node.token` (a full path:
systemd does not expand `~`).

Check:

```sh
axe node list     # <id>  active  connected  ...
axe setup         # Node: done
```

## 7. Give old work a bot

Every task, routine, service, goal and tunnel is now owned by a bot. Work
created as `human` before this release stays where it is but never runs.
`axe setup` lists each open item with the command that fixes it:

```sh
axe setup         # [!] Give work a bot  attention: 1 open work item no bot owns; give each an active bot: axe task set 2 --owner bot:<name>
axe bot list      # the bots you can give it to; with none: axe bot add atlas
axe task set 2 --owner bot:atlas --state pending --note "owned by atlas after the v0.12 upgrade"
```

A routine is set from its template (the fields `axe routine add` takes):

```sh
axe routine show 3 | python3 -c 'import json,sys; r=json.load(sys.stdin); print(json.dumps({k: v for k, v in r.items() if k in "agent name cron timezone title detail workload repos labels pre_check model effort skills use".split() and v is not None}))' > r.json
axe routine set 3 --file r.json --owner bot:atlas
```

A service: `axe service set <name> --owner bot:atlas --command '<its
command>'` (its command as `axe service show <name>` prints it).

Check: `axe setup` no longer shows "Give work a bot".

## 8. Update scripts and bot instructions

Search your scripts, cron jobs, bot conducts, notes and skills:

- `axe task add`, `axe routine add`, `axe service set`, `axe goal add` and
  `axe tunnel add` from a shell need `--owner bot:<name>` (inside a bot's
  run or a task's run they default to that bot). The `--bot X` of
  `axe service set` is now `--owner bot:X`.
- `axe bot archive <bot>` is refused while the bot owns open work; `--transfer-to
  bot:<other>` gives it all to another bot first.
- A script a bot or service ran with the node's token now gets only its
  own run's token. A service that calls axe opts in with `axe service set
  <name> --api-token`.
- Any script that writes a random `~/.config/axe/token` for the server
  (older install scripts did) must stop: the server ignores it, and the CLI
  would send it and get 401.
- A bot's `axe bot wake <other>` is refused (403): replace it with
  `axe chat send <other> '<request>'` in conducts, notes, skills and
  scripts. Self-wakes and your own wakes are unchanged.
- Chat is always on: remove `[experimental] axe_chat` from `config.toml`
  and `--experimental-chat` / `AXE_EXPERIMENTAL_CHAT` from start commands.
  They are ignored with a warning for one release, then refused.
- Metrics: `axe_thread_cpu_seconds_total{thread="axe-bridge"}` is now
  `thread="axe-wait"`.

## 9. Final check

```sh
axe --version          # the new release, on the server and every node machine
axe task list          # works with the owner key
axe node list          # each node connected
axe setup              # Node done, no "Give work a bot"
```

Queue a task for a bot and watch a node run it: `axe task add --owner
bot:atlas --title "post-upgrade check" --detail "Note the time, then mark this done"`, then `axe task log <id>` until it is done.

## Roll back

The database cannot go back to v0.11.0 in place. Stop every node and the
server, then:

```sh
axe upgrade --version v0.11.0
for f in axe.db axe.db-wal axe.db-shm; do [ ! -e ~/.local/share/axe/$f ] || mv ~/.local/share/axe/$f ~/.local/share/axe/$f.v0.12; done
cp ~/backups/axe-pre-v0.12.db ~/.local/share/axe/axe.db
[ ! -e ~/backups/axe-pre-v0.12.channel.key ] || install -m 600 ~/backups/axe-pre-v0.12.channel.key ~/.local/share/axe/channel.key
install -m 600 ~/backups/token-v0.11 ~/.config/axe/token
```

Start the server and the nodes as before (drop the node's
`AXE_TOKEN_FILE` setting). Work done after the backup is lost.
