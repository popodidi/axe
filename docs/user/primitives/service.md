---
title: "Service"
description: "A long-running or scheduled process a bot declares and the node keeps running."
---

A service is a process a [bot](bot.md) declares: a name, a shell command, a
working directory (the bot's run folder by default), environment and a
restart policy. The server stores the declaration; a long-running `axe node`
runs it as its own process group, restarts it by its policy with backoff,
wakes the bot on a crash loop and messages you if it keeps crashing. With
`--cron` it is a scheduled service instead: the node runs it at each cron
time, one run at a time.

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
| `axe service set NAME --bot B --command CMD` | Declare (or replace) a service (`--cwd`, `--env K=V`, `--restart always\|on-failure\|never`) |
| `axe service set NAME --bot B --command CMD --cron "*/5 * * * *"` | A scheduled service (`--timezone`, `--timeout`, `--no-catch-up`) |
| `axe service set NAME --bot B --command CMD --tunnel PORT` | A long-running service with a [tunnel](tunnel.md) to `127.0.0.1:PORT`, its address in `AXE_TUNNEL_URL` |
| `axe service list` | Each service's state, restarts, uptime or last run |
| `axe service set NAME --bot B --command CMD --label web` / `axe service list --all --label web --label ops` | Label a service (`--unlabel` removes; a redeclare keeps them); list only those with every label, or one owner's (`--owner bot:B`) |
| `axe service log NAME` | The tail of its log, read from the node running it |
| `axe service stop NAME` / `start NAME` / `rm NAME` | Turn it off or on, or delete it |

`--bot` defaults to `$AXE_BOT`, so a bot declares its own services.

## A service with a tunnel

`--tunnel PORT` gives a long-running service (a dashboard, a dev server) a
[tunnel](tunnel.md) named `<bot>-<service>` to `127.0.0.1:PORT` on the node.
The tunnel keeps one id, and so one address, for as long as the service
declares it: a restart, a changed definition, `axe service stop` and
`start`, a node restart or a node away for a while all keep it, so a link
sent in chat stays good. It is open while the service is on (the server
renews it as the node reports the service), closed while the service is
stopped, and closed for good with `axe service rm` or a `set` without
`--tunnel` (a later `--tunnel` gets a new address). The service gets the
address as `AXE_TUNNEL_URL` (such as `https://t-<id>.<domain>/`); `axe service set`,
`start` and `list` print it too.

`--tunnel` is refused on a scheduled service (`--cron`), and on a server
with tunnels off (no `[server] domain`, or `[tunnels] enabled = false`, such
as a Telegram-only install): "tunnels are not enabled on this server".

## Example

```sh
axe service set uptime --bot ops --command 'while true; do curl -fsS https://example.com/health >/dev/null || echo down; sleep 60; done' --restart always
axe service list --bot ops
axe service log uptime --bot ops
axe service set board --bot ops --command 'python3 -m http.server 8000' --tunnel 8000
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md) (the
Services entry lists every rule).
