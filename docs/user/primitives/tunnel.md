---
title: "Tunnel"
description: "A bot's or task's local web app, opened to you on its own host, private or public; a shell on a node; and SSH or any other TCP port of a node, forwarded to your machine."
---

A tunnel gives a web app running on the node (a dev server, a dashboard, a
preview) its own address, `t-<id>.<domain>`. A tunnel is private by
default: only you open it, after the browser signs in through the portal.
A public one (`--public`) opens for anyone with the address, with no axe
sign-in. It belongs to a task or a bot, closes when its task is done, and
expires after 24 hours unless extended.

Pages, form posts, downloads and uploads of any size, server-sent events and
WebSockets (a Vite dev server's hot reload, for one) all pass through.

For SSH, a database or anything else that is not a web page, `axe tunnel tcp`
forwards a [TCP port](#ssh-and-other-tcp-ports) of a node to your machine
instead, and `axe shell` opens a [shell](#a-shell-on-a-node) there. The rest of
this page is about web tunnels.

## When to use it

- A task's agent started a dev server and you want to click through it.
- A bot keeps a small dashboard and you want to look at it from your phone.

## Where tunnels work

Tunnels need a server that answers on a wildcard host: `[server] domain`
set, with DNS (and the ingress, if any) sending `*.<domain>` to the server.
They are on by default there, and `[tunnels] enabled = false` turns them off
([configuration](../reference/config.md)). Without `[server] domain`, such as
a Telegram-only install with no web host, tunnels are off: `axe tunnel add`
answers "tunnels are not enabled on this server", and no `t-*` site or
`/tunnel/auth` route exists.

The host follows `host_sep`: `t-<id>.axe.example` with `"."`,
`t-<id>-axe.example` with `"-"`. The id is 10 random lowercase letters and
digits (never a `-`).

## Main commands

| Command | What it does |
|---|---|
| `axe tunnel add PORT` | Open a tunnel to `127.0.0.1:PORT` on the node and print its address (`HOST:PORT` for another host; `--name`, `--ttl 8h`, `--task N`, `--owner bot:<name>` outside a task or bot, `--public`) |
| `axe tunnel add PORT --owner bot:ops --node mac` | Open it on node `mac`, one of the owner's allowed nodes (required from a shell when the owner is allowed on several) |
| `axe tunnel list` | Open tunnels, each `private` or `public`, with its node (`--all` adds closed and expired ones; `--node ID` only that node's) |
| `axe tunnel show ID` | One tunnel: visibility, owner, target, expiry, its events (add, extend, close, expire, with who did it), bytes in and out, and its recent requests |
| `axe tunnel extend ID --ttl 3d` | Keep it open for that long from now |
| `axe tunnel rm ID` | Close it now |
| `axe shell --node ID` | Open a [shell](#a-shell-on-a-node) on a node (short for `axe tunnel shell`) |
| `axe tunnel tcp PORT --node ID --listen 2222` | Forward a [TCP port](#ssh-and-other-tcp-ports) of a node (`--stdio` for SSH) |

The owner is `--task N` or `$AXE_TASK`, else the bot `$AXE_BOT`, so an
agent's tunnel belongs to the task or bot it runs for. A task's tunnels close
when the task is done. A new tunnel lives `[tunnels] default_ttl_seconds`
(24 hours); `--ttl` sets another life, with no ceiling. One owner keeps at
most 5 tunnels open, the server 50 (`[tunnels] max_per_owner`, `max_open`).

A tunnel opens on one node. Added from a task or bot run, it opens on the
node that run is on (naming another with `--node` is refused); from a shell,
on the owner's only node, or the `--node` named when its bot (or its task's
bot) is allowed on several. When a bot may no longer run on a node, its
tunnels there close; its tunnels on its other nodes stay open.

The app sees the request with `Host` set to its own address (`127.0.0.1:5173`,
which dev servers accept); `--host-header preserve` passes the tunnel's host
instead.

A [service](service.md) declares its own tunnel with `axe service set NAME
--command CMD --tunnel PORT` (add `--public` for a public one): named `<bot>-<service>`, open while the service is on, with the same id (and
address) across restarts, given to the service as `AXE_TUNNEL_URL`. A bot's
counts toward the bot's open tunnels.

## A shell on a node

```sh
axe shell --node devbox
```

opens a shell on the node in your terminal, through the axe server's normal
address: the node needs no open port and no SSH server. It runs as the node's
system user, and `axe shell` exits with its exit code.

- **Only you.** It needs your own API key; a bot or a task run is refused, and
  revoking the key closes the shells it opened.
- **When it ends.** When you leave it, when the connection is lost (within 90
  seconds) or after 30 minutes with nothing typed or shown. On Axe Cloud, a
  session also ends after at most 24 hours and can end earlier during an
  update. What ran in it ends too: run long work in `tmux` on the node.
- **How many.** Four sessions at once per node, TCP connections included. A node with `shell = false` under
  `[tunnels]` in its config takes none.
- **The log** has who, which node, when and how many bytes, never what you type
  or see.

The shell gets no axe token. With `--owner`, `axe` commands in it act as you:

```sh
axe shell --node devbox --owner
```

The token is made for that one shell, stops working when the shell ends (after
24 hours at the latest) and can do what you can, except create keys, sign-in
links or bots, connect a bot's chat channel, download a backup, or change who
has access. While
the shell is open, bots on that node can usually read it, so leave `--owner`
off when you do not need it.

Without `--node` it uses the only connected node.

## SSH and other TCP ports

`axe tunnel tcp` reaches a TCP port of a node through the axe server, over its
normal address: the node needs no open port and the server no `[server]
domain`. To use SSH, with an SSH server running on the node:

```sh
ssh -o ProxyCommand='axe tunnel tcp 22 --node devbox --stdio' me@devbox
```

Or put it in `~/.ssh/config`, and `ssh devbox`, `scp`, `rsync` and editors
that connect over SSH all use it:

```text
Host devbox
  User me
  ProxyCommand axe tunnel tcp 22 --node %n --stdio
  HostKeyAlias axe-devbox
  ServerAliveInterval 60
```

`%n` is the name after `Host`, here also the node's id in `axe node list`.
`ServerAliveInterval` keeps a quiet session open: one that moves no byte for
10 minutes is closed.

SSH looks up the host key under the name after `me@` regardless of
`ProxyCommand`. If that name already stands for another machine or port in
`~/.ssh/known_hosts` (for example, a host whose VM runs the node), SSH stops
with `REMOTE HOST IDENTIFICATION HAS CHANGED`. Give each node its own name
with `-o HostKeyAlias=axe-devbox` (or `HostKeyAlias axe-devbox` in
`~/.ssh/config`, or an existing entry such as `[devbox]:2223` if that node's
key is already saved there), and check the fingerprint on the node with
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` before accepting it.

For other programs, `--listen` opens a port on your machine's `127.0.0.1`
and forwards each connection until you stop it:

```sh
axe tunnel tcp 5432 --node devbox --listen 5432
```

- **Only you.** It needs your own API key (`AXE_TOKEN` or the token file). A
  bot or a task run is refused, and revoking the key closes what it opened.
- **Which ports.** Any port on the node's loopback, and `HOST:PORT` elsewhere
  only when the node allows it ([below](#what-a-tunnel-may-reach)). A node
  with `tcp = false` under `[tunnels]` in its config takes none.
- **When it ends.** When either side closes, when the connection is lost, or
  after 10 minutes with no bytes moved. On Axe Cloud, a session lasts at most
  24 hours and can end earlier during an update: run long work in `tmux` on the
  node.
- **How many.** Four sessions at once per node, shells included, and 16 in all.
- **The log** has who, which node, when and how many bytes, never the content.

Without `--node` it uses the only connected node.

## In the web portal

The portal's Tunnels view (next to Services, `/tunnels`, keyboard `g l`)
charts requests over a range, then lists every open tunnel, read-only, searchable and filtered by owner: its owner, link, target and node, when it
closes ("with service" for a service's tunnel), its requests over the last
day with the latest one, and its bytes. Selecting one opens it beside the
list (`/tunnels/<id>`) with its address, owner, target, host header, who
opened it and when, and its recent access log, newest first (method and
path, status, bytes, time, client; hover or focus a time for the full
date). Its menu copies the tunnel's address, a link to it, or its id; a
public tunnel's badge says who can reach it. The bot page's Profile tab has the same
list for that bot's own tunnels. With none open they say so; on a server
with tunnels off the view is not in the navigation, a `/tunnels` link opens
the Tasks view, and the bot page has no Tunnels section.
`GET /api/tunnels` gives each tunnel its `service` (the service's name) and
`access` (`requests` in the last 24 hours, `last_at`, `last_status`).

The view's Requests chart covers every tunnel over its range (`?range=`,
the last 24 hours by default; the Stats › Node ranges): requests per
second, or per minute or hour when use is sparse, as bars per step stacked
by the three busiest tunnels of the range plus Other. Stats › Node shows
the rest of tunnel use beside the host's: open tunnels as the Tunnels layer
of its Running by kind chart (the average open per step) and a Tunnels row
of Running now by kind (the open ones by name), and a Tunnel traffic chart
next to Network: ingress (browsers to apps) and egress (apps to browsers)
in bytes per second, stacked per step. A request counts at its start; a
WebSocket counts once, at its start, with its whole bytes, after it closes.
Requests and bytes come from the access log, which keeps each tunnel's
latest 1000 requests: when a busy tunnel dropped older ones inside the
range, the charts say from when the counts are complete. All of it is
hidden on a server with tunnels off (`GET /api/node/tunnels` answers 404,
like every tunnel route).

Over HTTP each `axe tunnel` command is one operation (`tunnel.<verb>`, listed
in the [API reference](../reference/api.md#service-operations)) under
`/api/tunnels`; the tunnel proxy itself stays HTTP-adapted.

## Example

```sh
axe tunnel add 5173 --name vite --ttl 8h
axe tunnel add 8080 --name demo --ttl 2h --public
axe tunnel add 3000 --host-header preserve
axe tunnel list
axe tunnel show k3x9q2m7ab
axe tunnel rm k3x9q2m7ab
```

## How traffic gets there

The node dials out, so it needs no open port. For each request the server
asks the node, over its control connection, to open a stream; the node
checks the target, connects to it, connects back to the server and joins the
two. The server reads and rewrites each request and response head and
streams the bodies through without holding them:

- **To the app:** `Host` as above; axe's own cookies (`axe*`) and an
  `Authorization: Bearer` with the server's token are removed;
  `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host` and `Forwarded`
  say where the browser came from (the address an ingress in front of the
  server reports, when the server sits behind one).
- **To the browser:** `Set-Cookie` loses any `Domain` (cookies stay on the
  tunnel's host) and any cookie named `axe*`; `Service-Worker-Allowed` is
  dropped; `X-Content-Type-Options: nosniff` is added.
- **One request per connection:** every response ends with `Connection:
  close`, so a browser opens a new connection for the next request. A
  `101 Switching Protocols` (a WebSocket) instead joins the two sides byte for
  byte until either closes.

Request bodies over 64 MiB get `413`, a tunnel takes 16 requests at once and
all tunnels 64 (more get `503`), and a request that moves no byte for 60
seconds, or a WebSocket for 10 minutes, is closed; see `[tunnels]` in the
[configuration](../reference/config.md).

## What a tunnel may reach

The node decides, from its own config file: loopback (`127.0.0.1`, `::1`)
always, and anything else only if `[tunnels] allow` in the node's config
lists it, for example `allow = ["devbox.lan:3000", "10.0.0.0/24"]`. Neither a
bot nor the server can change that list. The target's name is looked up once
and the node connects only to the addresses it checked, so a name cannot point
somewhere else between the check and the connection. The server's own port
and cloud metadata addresses are never a target. A refused target answers `403` with the reason; one that
is not listening answers `502`.

## Access log

Each request, or each WebSocket for its whole life, leaves one line: time,
method, path (never the query string), status, bytes in and out, duration,
who (`owner`: the portal sign-in; `public`: anyone, on a public tunnel) and
the browser's address. A public tunnel's `add` event says `public`. `axe tunnel show`
prints the latest 20 and the tunnel's total bytes; `--json` has them all as
fields. `/metrics` counts tunnel requests under the route `/tunnel`, with
`axe_tunnel_connections` (in flight) and `axe_tunnel_bytes_total` (by
`direction` and `protocol`).

## Signing in

The first time a browser opens a tunnel's address, the tunnel's host sends
it to the portal (`/tunnel/auth`). Signed in to the portal (or after signing
in there), the portal sends the browser back with a one-time code, good for
60 seconds and only for that tunnel, to the reserved path
`/__axe_tunnel_auth` on the tunnel's host. That path trades the code for the
tunnel's own cookie and goes on to the page first asked for (a path on the
tunnel's host, never another site). The cookie is host-only, `HttpOnly`,
`SameSite=Lax`, `__Host-` and `Secure` over https, and expires with the
tunnel. Requests that are not a page load (fetch, XHR, WebSocket) without the
cookie get `401`, so open the tunnel's address in the browser first.

## Public tunnels

`axe tunnel add PORT --public` (or `axe service set ... --tunnel PORT
--public`) opens a tunnel that anyone with its address reaches, with no
sign-in: for a demo or a webhook receiver you mean to share. It keeps the
same limits (TTL, closing with its task, the per-owner and server caps,
body size, timeouts) and is marked `public` in `axe tunnel list`, `show`,
the portal and the access log. axe's sign-in stays out of it: its reserved
paths (`/__axe*`) answer `404` and never reach the app, no axe cookie is set
on its host, the portal's `/tunnel/auth` sends a browser straight to it with
no code, and axe's cookies are stripped both ways as on any tunnel. A
tunnel's visibility is fixed for its life; a service whose `--public`
changes gets a new tunnel, with a new address, so an address shared while
private never turns public. The code is `tunnel_site` in
`crates/axe-server/src/server.rs`.

## Security notes

- **Only you, while it is open, unless public.** Each private tunnel is open
  to whoever signs in to the portal, and to a browser holding its cookie,
  until the tunnel closes or expires. There are no share links: a public
  tunnel is the way to share, and then anyone with the address, not only
  the people you sent it to, reaches the app, so keep public tunnels
  short-lived and the app free of anything private. The app behind it is the bot's own: it
  sees what you do on it, so keep lifetimes short and close tunnels you no
  longer need.
- **Every tunnel is its own site, but not its own cookie jar.** Each tunnel
  has its own origin, so no tunnel's scripts read another tunnel's pages or
  the portal. All hosts under the domain are the same site, though: an app
  can set a cookie for the whole domain, which every other tunnel's app then
  receives. The portal's own session is safe from that (and on https it is
  `__Host-axe_read`, which no other host can set), but do not let tunnel
  apps rely on cookies being private from each other.
- **The portal session never reaches a tunnel.** The portal cookie is
  host-only, so the tunnel hosts never receive it, and a tunnel cookie opens
  only its own tunnel, never the portal.

More: [Bot](bot.md), [Task](task.md), [Service](service.md),
[configuration](../reference/config.md).
