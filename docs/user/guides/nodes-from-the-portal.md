---
title: "Nodes from the portal"
description: "The portal's Nodes view (the fleet, its alerts, a node's overview, speech-to-text model, metrics, runtimes and daemon log; Add node, Connect Axe, drain, rotate key, reconcile, remove), Settings' Runtimes grouped by node and Rules, Stats' node picker, moving a bot to another node, and node filters on Bots, Tasks and Services."
---

Paths in `web/` unless noted. Every action here is a portal write on the
server's allowlist (`portal_write` in `crates/axe-server/src/server.rs`),
the same call as its CLI command ([Nodes](../reference/api.md#nodes)).

## The Nodes view

**Nodes** (`/nodes`, `g m`; `components/dashboard/nodes.tsx`,
`packages/client-core/src/fleet-nodes.ts`) lists every enrolled node (`GET /api/nodes`) by its name,
or by its host name when its name is a generated id (a node enrolled
before it had a name; the node sends its host name when it registers): its state as
text (*Active*, *Draining*, *Offline* when it is not connected), its
release (in the danger color when its protocol is below the server's
`min_node_protocol`, so it finishes its runs and gets no new work until it is
upgraded; in the warning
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

**Connect Axe** makes the owner's one-time Desktop link
(`POST /api/tokens/pairing`, the same as `axe token pair`): an
`axe-desktop://connect?server=<url>&pair=<code>` line with a copy button and
**Open in Axe**. Desktop trades the code for its own API key, so no
key is typed; the link works once and expires in 10 minutes
([Axe (macOS)](desktop.md#5b-a-local-node-on-a-remote-server)).

## A node

A row opens the node's pane (`/nodes/<id>`, its tab in `?ntab=`). Its
title is the node's name, or its host name when the name is a generated id;
the id is then a muted line under the title that copies itself when pressed.

- **Overview**: a live glance at CPU, memory and disk (each now, with its
  last hour drawn against the host's capacity, from the node's own
  samples), then its version (`0.19.4 (5437bf3)`), live task and bot runs,
  services and tunnels (the counts open Tasks in progress, Bots and
  Services filtered to the node), when it enrolled and its labels (when it
  has any). One quiet line holds its protocol, its pinned Ed25519 key
  (shortened, the full key on hover; *Legacy key* for a node started with
  a key file) and its reconnect epoch. **Speech-to-text** (below) comes
  next. The bots bound to it are chips that open the bot; archived bots
  are one muted line.
- **Metrics**: its CPU, memory, disk and load now
  (`GET /api/node/metrics?node=<id>`); **Open charts** opens the Stats Node
  tab on that node (`/stats/node?node=<id>`).
- **Runtimes**: that node's runtimes with every action of
  [Runtimes from the portal](runtimes-from-the-portal.md), each call naming
  the node (`?node=<id>`). Listed once the node is connected.
- **Daemon logs**: the node's last 200 log lines, relayed from it
  (`GET /api/nodes/<id>/logs`), with **Refresh**.

Its actions, each confirmed in a dialog (a refusal stays in the dialog):

- **Drain…** (`POST /api/nodes/<id>/drain`): a soft drain, as
  [`axe node drain`](../reference/api.md#nodes) does. *Also stop long-running services and close tunnels* sends
  `stop_services`. A draining node shows **Undrain** instead.
- **Rotate key…** (`POST /api/nodes/<id>/rotate-key`): a new key, shown
  once with how to start the node on it; the old keys keep working for the
  grace you pick (1 hour, 10 minutes, or revoked now). A node that joined
  with its own key signs its requests and needs none.
- **Reconcile…**, for an offline node (`POST /api/nodes/<id>/reconcile`
  with a reason): its claimed tasks are escalated, its open runs end and
  its services' API tokens stop working, so its bots can move. Refused while it is live.
- **Remove…** (`DELETE /api/nodes/<id>`, an optional reason): refused while
  a bot lives on it or it holds open runs; *Force* reconciles its runs and
  pauses and unbinds its bots. Its services start on another node only once
  it stopped them, or after at most 60 seconds
  ([Service](../primitives/service.md#which-node-runs-it)).

### Speech-to-text

The Overview's **Speech-to-text** section (`components/dashboard/node-stt.tsx`,
`packages/client-core/src/stt.ts`) picks the model the node transcribes voice messages with
([Speech-to-text models](../reference/api.md#speech-to-text-models)). It is
the portal's only write for speech, scoped to this one per-node setting. It
shows the model in use (*SenseVoice-Small (default)* while none is set) and
lists only the models the node reported (Apple's appears on a Mac with
macOS 26 or later), each with its size and status:

- Picking a model sets it (`PATCH /api/nodes/<id>/stt`). A model the node
  has not installed downloads there at once, with a progress bar that
  updates each second and **Cancel** (`POST /api/nodes/<id>/stt/cancel`).
  Picking the default clears the setting (`{"model": null}`) and downloads
  it if it is missing (`POST /api/nodes/<id>/stt/install`).
- **Remove** (`DELETE /api/nodes/<id>/stt/<model>`) deletes an installed
  model that is not in use.
- A refusal shows under the list. A node that has not reported its models
  since the server started (offline, or an older release) shows no picker.

## Settings: Runtimes and Rules

**Settings** → **Runtimes** (`components/dashboard/fleet-settings.tsx`)
groups the runtimes by the node they live on: a runtime belongs to exactly
one node, so the groups partition them. The server's own node comes first
(`GET /api/node`), then the others by name. Each group is headed by the
node's name, its state (*Active*, *Draining*, *Offline*) and its key
fingerprint (short, with a copy button and the full fingerprint on hover),
then that node's runtimes table with every action, each call naming the
node (`?node=<id>`); an offline node's group says it is offline. **Add
runtime** asks which node when more than one is connected (the server's own
by default), then opens that node's *Add runtime on <node>* dialog. With one
node the section is the same, with one group.

**Rules** lists the selection rules (`GET /api/rules`, read only; change
them in [Axe (macOS)](desktop.md#routing) or with `axe rule`) by priority: what each matches, the entries it tries in
order (`node/runtime` tuples by node name, and harnesses), its target bot or nodes, and whether those nodes have a ready
runtime of its tool (`components/dashboard/fleet-settings.tsx`).

**Get started**'s node step is *Connect a node*: it counts the enrolled
and active nodes and opens Nodes.

## Stats: Node

**Stats** → **Node** (`/stats/node`, `components/dashboard/node.tsx`) has a
**Node** picker next to **Range**: every enrolled node by name and state,
the server's own first. The choice is in the URL (`?node=<id>`), so a link
or a reload keeps it; with none it shows the server's own node, the one the
metrics API answers for. The cards, the charts, the versions line and the
runtimes follow the picked node; tunnel traffic is the server's, across
every node. With one node the picker lists just that node.

## Moving a bot

A bot's **Settings** tab has **Placement** (`components/dashboard/bot-settings.tsx`).
A bot allowed on several nodes (`axe bot
set NAME --allow-node ID`) shows them read only, in the order its wakes try
them. A bot on one node shows that node and a select of every enrolled node
with its state and platform. Picking another shows what
follows before anything changes: the runtime check of the bot's runtime on
the target (the server refuses a target without it), a warning when the
target is offline or draining, the session reset and fresh workspace, and
its services and tunnels moving. A reason (recorded with the move and told
to the bot) and *Stop its live run if it is busy* (`--stop`) go with
**Move bot**: `PATCH /api/bots/<name>` with `{"node", "stop", "why"}`, the
same as `axe bot set <name> --node <id> --stop`. When the bot's node is away
and may still run its services, the server refuses the move and the page shows
why; confirm it in Axe (macOS) or with `--old-node-stopped`
([why](../primitives/service.md#moving-a-service-off-a-node-that-is-away)).

## Node filters

When the bots live on two nodes or more, **Bots** shows each bot's node and
**Tasks** each task's (its pinned or requested node, else its owner bot's
node when that bot allows only one, else `auto`; `lib/nodes.ts`), with filter pills (`Node: All
(5) cloud (2) …`, `?node=<id>`).
