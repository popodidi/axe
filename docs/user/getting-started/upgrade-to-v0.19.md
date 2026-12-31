---
title: "Upgrade to v0.19"
description: "Back up, upgrade the server before its nodes, and decide whether a node takes shells and TCP connections from you."
---

**Upgrade the server first, then the nodes.** v0.19 moves the database one way
and removes no command, flag or config key. A v0.19 server works with v0.17 and
v0.18 nodes, and with the Axe apps and CLIs from v0.15 on.

From a release before v0.18, follow [Upgrade to v0.18](upgrade-to-v0.18.md)
first: it has a config key to delete.

## Upgrade, step by step

An agent can follow these steps. `axe mono` is one process: leave out step 5.

1. Back up. This is the only way back: v0.19 moves the database from schema 66
   to 68 on its first start, and v0.18 does not open the result. It adds two
   tables (the log of shell and TCP sessions, and the list of pins) and rewrites
   no data.

   ```sh
   axe backup ./axe-backup
   ```

2. Decide whether each node may take shells and TCP connections from you
   ([below](#new-shells-and-tcp-connections-to-a-node)). They are on by
   default.
3. Upgrade the server ([Install](install.md)) and start it.
4. Check it: `axe --version` on its host prints 0.19.0, and `GET /api/version`
   reports `"protocol": 6` and `"min_node_protocol": 4`.
5. Upgrade each node when it suits you: `axe upgrade` on its host, then restart
   it. A node with `[node] auto_upgrade = "match"`, one in a container and the
   one in Axe (macOS) upgrade as with v0.18. v0.17 and v0.18 nodes keep working.
   Protocol 6 only adds names for a node's runtimes, so an older node cannot
   have its runtimes renamed, and it takes no shell or TCP connection.
6. Check: `axe node list` shows every node live.

## New: shells and TCP connections to a node

`axe shell`, `axe tunnel tcp` and the **Terminal** widget reach a v0.19 node
through your server's normal address. Only your own API key opens one; a bot or
a task run is refused. To keep a node out of it, add this to its config:

```toml
[tunnels]
shell = false
tcp = false
```

v0.18 refuses these two keys, so stop the old node first, install v0.19, add
the lines and start it. See
[Tunnel](../primitives/tunnel.md#a-shell-on-a-node).

## Changed: a repeated request does not show a secret again

This matters only to a script that calls the HTTP API and sends
`X-Axe-Request-Id`. When it repeats a request whose first reply showed a new
key, a node join code, a Telegram pairing link or a runtime sign-in link, the
repeat now gets `409`, which says what was done and how to get a new one. v0.18
sent the secret again. See [HTTP API](../reference/api.md).

## Changed: what a store widget's page may hold

This matters only if you publish widgets. A widget's page can no longer make
`link`, `meta`, `base`, `object`, `embed` or frame elements, and WebRTC is off.
Put styles in a `<style>` element and pictures in `data:` URLs. See
[What a widget's page cannot do](../guides/desktop.md#what-a-widgets-page-cannot-do).
