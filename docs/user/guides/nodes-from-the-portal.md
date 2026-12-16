---
title: "Nodes from the portal"
description: "The portal's Nodes view (the fleet, its alerts, a node's overview, metrics, runtimes and daemon log; Add node, Connect Axe Desktop, drain, rotate key, reconcile, remove), Settings' cross-node Runtimes matrix and Rules, moving a bot to another node, and node filters on Bots and Tasks."
---

Paths in `web/` unless noted. Every action here is a portal write on the
server's allowlist (`portal_write` in `crates/axe-server/src/server.rs`),
the same call as its CLI command ([Nodes](../reference/api.md#nodes)).

## The Nodes view

**Nodes** (`/nodes`, `g m`; `components/dashboard/nodes.tsx`,
`lib/nodes.ts`) lists every enrolled node (`GET /api/nodes`): its state as
text (*Active*, *Draining*, *Offline* when it is not connected), its
release (in the danger color when its protocol is below the server's
`min_protocol`, so the server refuses it until it upgrades; in the warning
color when it runs another release than the server), its labels, how many
bots live on it, the runs it holds open and when it was last seen.

An alert above the list names each node that is offline or below the
server's protocol, when it was last seen and the runs it still holds
(`1 node offline with version skew — old-box disconnected 2h ago, protocol
v4 < min v5 with 1 unresolved run`); **Inspect** opens it.

**Add node** asks for an optional name and makes a join code
(`POST /api/nodes/join-codes`): one `axe node join <server> <code>` line
with a copy button, to run on the new host within 10 minutes. The host
makes its own Ed25519 key; no key is shown or copied. A taken name gets a
`-2` suffix. Then start the node there with `axe node`.

**Connect Axe Desktop** makes the owner's one-time Desktop link
(`POST /api/tokens/pairing`, the same as `axe token pair`): an
`axe-desktop://connect?server=<url>&pair=<code>` line with a copy button and
**Open in Axe Desktop**. Desktop trades the code for its own API key, so no
key is typed; the link works once and expires in 10 minutes
([Axe Desktop](desktop.md#5b-a-local-node-on-a-remote-server)).

## A node

A row opens the node's pane (`/nodes/<id>`, its tab in `?ntab=`):

- **Overview**: state, OS and architecture, build and protocol, its pinned
  Ed25519 key (shortened; *legacy key* for a node started with a key file),
  reconnect epoch, labels, live task and bot runs, services and tunnels,
  and the bots bound to it (each opens the bot).
- **Metrics**: its CPU, memory, disk and load now
  (`GET /api/node/metrics?node=<id>`); **Open charts** opens the Stats Node
  tab on that node (`/stats/node?node=<id>`, which picks among nodes when
  there are several).
- **Runtimes**: that node's runtimes with every action of
  [Runtimes from the portal](runtimes-from-the-portal.md), each call naming
  the node (`?node=<id>`). Listed once the node is connected.
- **Daemon logs**: the node's last 200 log lines, relayed from it
  (`GET /api/nodes/<id>/logs`), with **Refresh**.

Its actions, each confirmed in a dialog (a refusal stays in the dialog):

- **Drain…** (`POST /api/nodes/<id>/drain`): a soft drain. No new task or
  wake starts there and scheduled service runs pause; live runs finish, its
  bots are told and keep answering, and long-running services and tunnels
  stay up. *Also stop long-running services and close tunnels* sends
  `stop_services`. A draining node shows **Undrain** instead.
- **Rotate key…** (`POST /api/nodes/<id>/rotate-key`): a new key, shown
  once with how to start the node on it; the old keys keep working for the
  grace you pick (1 hour, 10 minutes, or revoked now). A node that joined
  with its own key signs its requests and needs none.
- **Reconcile…**, for an offline node (`POST /api/nodes/<id>/reconcile`
  with a reason): its claimed tasks are escalated and its open runs end, so
  its bots can move. Refused while it is live.
- **Remove…** (`DELETE /api/nodes/<id>`, an optional reason): refused while
  a bot lives on it or it holds open runs; *Force* reconciles its runs and
  pauses and unbinds its bots.

## Settings: Runtimes and Rules

With two nodes or more, **Settings** → **Runtimes**
(`components/dashboard/fleet-settings.tsx`) is a matrix: one row per node
with its admission state (*Active*, *Draining*, *Offline*), one column per
tool any node runs. A cell lists that node's runtimes of the tool
(`claude-1 · ready`); one that needs its login opens the login there, and
an empty cell's **Add** adds that tool on that node, in the same dialogs
(*Add runtime on <node>*, *Sign in to <runtime> on <node>*). A runtime that
needs attention raises one line above the matrix with its fix. **Manage →**
opens the node's Runtimes tab. With one node, the section is that node's
runtimes table, as before.

**Rules** lists the selection rules (`GET /api/rules`, read only; change
them with `axe rule add` and `axe rule rm`) by priority: what each matches
(`bot=cos workload=review`, `* (default)`), what it selects
(`claude-code:opus:high`), the bot and node its runs land on (a rule naming
`bot=` or `owner=bot:`; any bot's node otherwise), and whether that node
has a ready runtime of its tool (*Ready on cloud*, *codex-1 needs login on
hlab-vm*, *hlab-vm draining*; for any bot's node, on how many nodes).

**Get started**'s node step is *Connect a node*: it counts the enrolled
and active nodes and opens Nodes.

## Moving a bot

A bot's **Settings** tab has **Placement** (`components/dashboard/bot-settings.tsx`)
when there are two nodes or more: its pinned node, and a select of every
enrolled node with its state and platform. Picking another shows what
follows before anything changes: the runtime check of the bot's runtime on
the target (the server refuses a target without it), a warning when the
target is offline or draining, the session reset and fresh workspace, and
its services and tunnels moving. A reason (recorded with the move and told
to the bot) and *Stop its live run if it is busy* (`--stop`) go with
**Move bot**: `PATCH /api/bots/<name>` with `{"node", "stop", "why"}`, the
same as `axe bot set <name> --node <id> --stop`.

## Node filters

When the bots live on two nodes or more, **Bots** shows each bot's node and
**Tasks** each task's (its owner bot's node), with filter pills (`Node: All
(5) cloud (2) …`, `?node=<id>`).
