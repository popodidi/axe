---
title: "Service"
description: "A long-running or scheduled process the node keeps running, owned by a bot, a person or nobody."
---

A service is a process the node keeps running: a name, an owner, a shell
command, a working directory, environment and a restart policy. The server
stores the declaration; a long-running `axe node` runs it as its own process
group, restarts it by its policy with backoff, wakes the owning bot on a
crash loop and messages you if it keeps crashing. With `--cron` it is a
scheduled service instead: the node runs it at each cron time, one run at a
time.

Service names are unique on the server, so every command takes just the
name. The owner works as a task's: a [bot](bot.md) (`bot:<name>`), a person
(`human`) or none. A bot's service runs in the bot's run folder with the
bot's variables and sealed values, and the bot hears of its failures; any
other service runs in its own folder, `<run_root>/service-<name>/`. A
relative `--cwd` is inside that folder; an absolute one is used as is. Each
service logs to `<log_dir>/services/<name>.log` on the node.

## When to use it

- A poller, a webhook receiver or a small dashboard a bot relies on.
- A script that should run on a schedule on the node's machine and report
  failures to the bot, without creating a task each time (a
  [routine](routine.md) creates tasks; a scheduled service runs a command).

Services live and die with the node: no systemd unit or container per
service. Keep secrets in sealed forms, not `--env`, which is stored in plain
text.

## Main commands

| Command | What it does |
|---|---|
| `axe service set NAME --command CMD` | Declare (or replace) a service (`--cwd`, `--env K=V`, `--restart always\|on-failure\|never`) |
| `axe service set NAME --command CMD --owner human` / `--bot B` | Set its owner: `bot:<name>`, a person, or `none`; `--bot B` is `--owner bot:B` |
| `axe service set NAME --command CMD --cron "*/5 * * * *"` | A scheduled service (`--timezone`, `--timeout`, `--no-catch-up`) |
| `axe service set NAME --command CMD --tunnel PORT` | A long-running service with a [tunnel](tunnel.md) to `127.0.0.1:PORT`, its address in `AXE_TUNNEL_URL` |
| `axe service set NAME --command CMD --api-token` | A bot's service that calls the axe API: it gets its own `AXE_TOKEN`, acting as its owner bot |
| `axe service list` | Each service's state, restarts, uptime or last run, and owner |
| `axe service list --owner human --kind cron --label web` | Only one owner's (`--bot B`), one kind (`daemon` or `cron`), or those with every label |
| `axe service set NAME --command CMD --label web` | Label a service (`--unlabel` removes; a redeclare keeps them) |
| `axe service show NAME` | One service: state, owner, command, working directory, labels |
| `axe service log NAME` | The tail of its log, read from the node running it |
| `axe service stop NAME` / `start NAME` / `rm NAME` | Turn it off or on, or delete it |

A new service's owner is `bot:$AXE_BOT` when a bot declares it, else
`human`; a redeclare keeps the owner unless `--owner` or `--bot` changes it.
A bot cannot redeclare another owner's service by accident: `set` refuses
unless `--owner` moves it, and only the owner moves a service to another
owner (a bot or task run gets 403, for another's service or its own).
A service gets no `AXE_TOKEN*` variable from the node, so by default it
cannot call the axe API. With `--api-token` (a bot's service only; a
redeclare without it opts out) the node gives it `AXE_TOKEN`, a token of
its own that acts as its owner bot, with that bot's permissions and nothing
more (no node token, no owner rights). A fresh one is minted at each start;
stopping, removing, opting out or moving the service revokes it. If it
cannot be minted, the service does not start. `axe service list` marks
such a service `api-token`. See
[Credentials and permissions](../reference/api.md#credentials-and-permissions).
In a bot, `axe service list` shows the bot's own services; `--all` shows
every one.

Upgrading to a release with server-unique names renames a service whose name
another bot's service also had: the oldest keeps the name, each other becomes
`<bot>-<name>` (or `<name>-<id>` when that is taken), recorded in its bot's
events. Its subscriptions stay.

## A service with a tunnel

`--tunnel PORT` gives a long-running service (a dashboard, a dev server) a
[tunnel](tunnel.md) named `<bot>-<service>` (a service no bot owns: named
after the service) to `127.0.0.1:PORT` on the node.
The tunnel keeps one id, and so one address, for as long as the service
declares it: a restart, a changed definition, `axe service stop` and
`start`, a node restart or a node away for a while all keep it, so a link
sent in chat stays good. It is open while the service is on (the server
renews it as the node reports the service), closed while the service is
stopped, and closed for good with `axe service rm` or a `set` without
`--tunnel` (a later `--tunnel` gets a new address). The service gets the
address as `AXE_TUNNEL_URL` (such as `https://t-<id>.<domain>/`); `axe service set`,
`start` and `list` print it too.

`--public` (with `--tunnel`) makes the tunnel public: anyone with the
address reaches it, with no axe sign-in (see [public
tunnels](tunnel.md#public-tunnels)). Each `set` declares it again, so a `set`
without `--public` makes it private. Changing it gives the service a new
tunnel, with a new address, and closes the old one; `axe service list`
marks the tunnel `public`.

`--tunnel` is refused on a scheduled service (`--cron`), and on a server
with tunnels off (no `[server] domain`, or `[tunnels] enabled = false`, such
as a Telegram-only install): "tunnels are not enabled on this server".

## Example

```sh
axe service set uptime --bot ops --command 'while true; do curl -fsS https://example.com/health >/dev/null || echo down; sleep 60; done' --restart always
axe service list --bot ops
axe service log uptime
axe service set board --bot ops --command 'python3 -m http.server 8000' --tunnel 8000
axe service set demo --bot ops --command 'python3 -m http.server 8001' --tunnel 8001 --public
axe service set backup --owner human --command './backup.sh' --cron "0 3 * * *" --cwd data
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md) (the
Services entry lists every rule).
