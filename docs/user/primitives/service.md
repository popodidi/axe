---
title: "Service"
description: "A long-running or scheduled process the node keeps running, owned by a bot."
---

A service is a process the node keeps running: a name, an owner, a shell
command, a working directory, environment and a restart policy. The server
stores the declaration; the long-running `axe node` its owner bot lives on
runs it as its own process group, restarts it by its policy with backoff, wakes the owning bot on a
crash loop and messages you if it keeps crashing. With `--cron` it is a
scheduled service instead: the node runs it at each cron time, one run at a
time.

Service names are unique on the server, so every command takes just the
name. The owner works as a task's: an active [bot](bot.md), `bot:<name>`. A
service runs in its bot's run folder with the bot's variables and sealed
values, and the bot hears of its failures. A relative `--cwd` is inside that
folder; an absolute one is used as is. Each service logs to
`<log_dir>/services/<name>.log` on the node.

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
| `axe service set NAME --command CMD --owner bot:ops` | Set its owner, an active bot (required from a shell for a new service) |
| `axe service set NAME --command CMD --node mac` | Run it on one of its owner bot's allowed nodes (required for a new service of a bot allowed on several; else its first), or move it there. Services never move between nodes by themselves ([Which node runs it](#which-node-runs-it)) |
| `axe service set NAME --command CMD --node mac --old-node-stopped` | Move it though the node it was on is not connected: you know that it no longer runs there ([Moving a service off a node that is away](#moving-a-service-off-a-node-that-is-away)) |
| `axe service set NAME --command CMD --cron "*/5 * * * *"` | A scheduled service (`--timezone`, `--timeout`, `--no-catch-up`) |
| `axe service set NAME --command CMD --tunnel PORT` | A long-running service with a [tunnel](tunnel.md) to `127.0.0.1:PORT`, its address in `AXE_TUNNEL_URL` |
| `axe service set NAME --command CMD --api-token` | A service that calls the axe API: it gets its own `AXE_TOKEN`, acting as its owner bot |
| `axe service list` | Each service's state, restarts, uptime or last run, and owner |
| `axe service list --owner bot:ops --kind cron --label web` | Only one bot's, one kind (`daemon` or `cron`), or those with every label |
| `axe service list --node mac` | Only services on node `mac` (their owner bot's node, `node ID` on each line) |
| `axe service set NAME --command CMD --label web` | Label a service (`--unlabel` removes; a redeclare keeps them) |
| `axe service show NAME` | One service: state, owner, node, command, working directory, labels |
| `axe service log NAME` | The tail of its log, read from the node running it |
| `axe service stop NAME` / `start NAME` / `rm NAME` | Turn it off or on, or delete it |

A new service's owner is `bot:$AXE_BOT` when a bot declares it, the task's
owner in a task run; from anywhere else `--owner bot:<name>` is required (`human`, `none` and a bare
name are refused). A redeclare keeps the owner unless `--owner` changes it.
A bot cannot redeclare another owner's service by accident: `set` refuses
unless `--owner` moves it, and only the owner moves a service to another
owner (a bot or task run gets 403, for another's service or its own).
A service gets no `AXE_TOKEN*` variable from the node, so by default it
cannot call the axe API. With `--api-token` (a
redeclare without it opts out) the node gives it `AXE_TOKEN`, a token of
its own that acts as its owner bot, with that bot's permissions and nothing
more (no node token, no owner rights). A fresh one is minted at each start;
stopping, removing, opting out or moving the service revokes it. If it
cannot be minted, the service does not start. `axe service list` marks
such a service `api-token`. See
[Credentials and permissions](../reference/api.md#credentials-and-permissions).
In a bot, `axe service list` shows the bot's own services; `--all` shows
every one.

## Which node runs it

A service runs on one node, recorded on the service (`node` in `axe service
show`) when it is declared: the `--node` given, else the one it had, else
its bot's only node. It stays there. Reordering the bot's allowed nodes
does not move it, and nothing moves it to another node when its node goes
down: services are not failed over. When its bot may no longer run on that
node (`axe bot set NAME --disallow-node`, `axe node rm`), the service
stops, its tunnel closes and its API token is revoked; the bot gets a wake
saying so. It stays stopped until the owner (or the bot) declares it again
on one of the bot's nodes: `axe service set NAME --command CMD --node ID` (with its
other flags, as `set` replaces the declaration). Moving a bot that lives on
one node to another (`axe bot set NAME --node ID`, `axe node migrate`) takes
its services along.

A service of a bot allowed on several nodes runs under a lease, so it
never runs on two at once. A moved service starts on its new node only
after the old one stopped it; the old node's late status reports, notices
and token requests are refused. A node that cannot reach the server for
45 seconds kills such services, before the server may hand them to
another node, and starts none of them until it is back in touch and the
server has told it again what to run. Time in which the node's machine was
asleep counts too, from the last word of the server: a laptop that wakes
after 45 seconds or more without one kills such services within a second. A
service of a bot on one node keeps running while the server is away, as
before.

Removing a node (`axe node rm`) takes effect at once: its keys stop working
and the server tells it to stop its services. You can declare them on another
node right away. Each starts there as soon as the removed node said that it
stopped it, within seconds if the node is connected. If the node is cut off or
does not answer, or takes longer than about 20 seconds to stop the service, the
service starts once the removed node must have stopped it by itself: at most 60
seconds after the server's last word to it, so without a wait when the node had
been silent for longer. Removing the node again, declaring the service anew or
restarting the server does not change that wait.

### Moving a service off a node that is away

A node that is the only one its bot may use keeps its services running while
the server is away. So when such a node is not connected, the server cannot
tell whether it still runs them or was stopped or switched off, also after you
allowed the bot on a second node. Moving one of them to another node is then refused, as a second
copy could start:

```
node studio is not connected and may still run service web, so a second copy
could start. Connect studio, remove it (`axe node rm studio`), or confirm that
it no longer runs there (--old-node-stopped)
```

- **Connect the node.** The move goes through as usual.
- **Remove it** with `axe node rm`, when it is not coming back. Stop `axe node`
  there first if the machine is still on (see below).
- **Confirm** with `--old-node-stopped` when you know that the service does not
  run there, for example because the machine is off. `axe service set`, `axe bot
  set --node` and `axe node migrate` take it, from you only, not from a bot. In
  Axe (macOS) the question before the move says it, and the button is **Move
  anyway**.

If the node is connected, or was told before it went away that the service may
run on another node too, there is no question. (A server from v0.19 or older did
not record that: a node that was away during the upgrade is asked about until
it is back.) When a node goes away just as a
service leaves it, the service waits, and `axe service show` says what for
(`waiting`).

### When a node cannot know

In two cases a node cannot know that it lost a service, and runs it until it
is connected to the server again:

- The node is a virtual machine that was paused or restored from a saved
  state: its clocks may not show how long that was.
- The bot was allowed on this node only, and you removed the node while it was
  cut off or asleep, or its connection ended at that moment. A removed node
  cannot connect again: stop `axe node` there before you declare the service on
  another node.

## Restart policy

`--restart` says what happens when a long-running service's process exits
by itself: `always` starts it again, `on-failure` only after a non-zero
exit or a signal, `never` not at all. A service the policy does not start
again is `exited`, with its last exit (`exit 0`). It stays exited across a
node restart, upgrade or drain: the node starts every other enabled service
again, but not an exited one. To run an exited service again, `axe service
stop NAME`, then `axe service start NAME`.

## A service with a tunnel

`--tunnel PORT` gives a long-running service (a dashboard, a dev server) a
[tunnel](tunnel.md) named `<bot>-<service>` to `127.0.0.1:PORT` on the node.
The tunnel keeps one id, and so one address, for as long as the service
declares it: a restart, a changed definition, `axe service stop` and
`start`, a node restart or a node away for a while all keep it, so a link
sent in chat stays good. It is open while the service is on (the server
renews it while the node is connected), closed while the service is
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

Over HTTP each command is one operation (`service.<verb>`, listed in the
[API reference](../reference/api.md#service-operations)): `/api/services` and
`/api/services/{name}`.

## Example

```sh
axe service set uptime --owner bot:ops --command 'while true; do curl -fsS https://example.com/health >/dev/null || echo down; sleep 60; done' --restart always
axe service list --owner bot:ops
axe service log uptime
axe service set board --owner bot:ops --command 'python3 -m http.server 8000' --tunnel 8000
axe service set demo --owner bot:ops --command 'python3 -m http.server 8001' --tunnel 8001 --public
axe service set backup --owner bot:ops --command './backup.sh' --cron "0 3 * * *" --cwd data
```

More: [Routines, bots and goals](../concepts/routines-bots-goals.md) (how
the node runs services).
