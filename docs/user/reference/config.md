---
title: "Configuration"
description: "One TOML file read at startup by the server and the node."
---

One TOML file, `$AXE_CONFIG` (default `~/.config/axe/config.toml`; built-in
defaults when missing), read once at startup by both `axe server` and
`axe node`. The server uses `[server]`, `[tunnels]`, `[metrics]`,
`[blobs]`, `[docs]`, `[forms] page`/`page_url`, `[node_metrics]` (all but
`sample_seconds`) and the agent names; both use `[log]` and `[telemetry]`;
the node uses the rest, so keep agent
names aligned when they run on different machines. Most CLI commands read only
`[upgrade]` (at each command, on its own: a file this binary cannot
otherwise load still upgrades); those that work on the node host's files, such as
`axe form send` and `axe housekeeping`, load the whole file. Unknown keys fail
validation, removed ones included.
Telegram is not configured here: each bot's channel (token, chats, ops bot,
`thinking_activity`) is stored by the server and managed with
`axe bot channel telegram` ([Telegram](../guides/telegram.md)).
A `[[rule]]`'s run limits (`max_runs`, `max_resumes`) match a task by
`match = { label = "...", owner = "..." }` (either or both): catch-all rules apply first, then
rules by how many keys they match, each in file order, so the last most
specific one wins. `[prompts]` templates replace `{id}`.
`crates/axe-core/src/config.rs` defines every table, default and check;
`axe config` validates and prints the resolved file, including the built-in
agents.

`[server] domain` turns the control plane on and gives the server one host
model (`crates/axe-core/src/hosts.rs`): the portal, API and sign-in answer on
the domain `D`, signed blob links on `b{host_sep}D`, and any other `Host`
gets 404, except `/healthz` and `/metrics` (probes and scrapers that reach
the server by address; `/metrics` only while `[metrics] enabled`) and
loopback hosts (`127.0.0.1`, `::1`, `localhost`: a node or CLI on the same
machine). `host_sep` is `"."` (default, `b.axe.example`) or `"-"`
(`b-axe.example`, one label, so one wildcard certificate covers every host
under the parent). `scheme` is `"http"` (default) or `"https"`, how browsers
reach `D` even when TLS ends in front of the server; with `"https"` the
session cookie is `__Host-axe_read` (`Secure`, host-only) and session writes
need an `https://D` origin. `D` may carry a port (`localhost:8790`): links
keep it, while hosts are matched on the bare name. Every external link
derives from these and nothing else (`Links` in `hosts.rs`): the portal
`{scheme}://D`, doc pages `{scheme}://D/d/<path>`, login links, signed blob
links `{scheme}://b{host_sep}D/b/...`, tunnels and Telegram's portal links
and `/web`. Without `domain` (control plane off, such as a Telegram-only
install) every host is the portal (on a loopback server without sign-in,
only this machine's names, see below) and there are no such links: `axe blob
link` and `axe doc show --link` say so, `axe web login-link` prints only the
path and refuses `--tg`, and Telegram sends no portal links. `axe mono` on a
loopback address with no `domain` uses `localhost:<port>`, so
`http://localhost:8790`, `b.localhost:8790` and `t-<id>.localhost:8790`
work on that machine (`*.localhost` is loopback). `D` must be a DNS name
whose subdomains (`*.D`) reach the server too, since blob links and tunnels
live under it: an IP address has no subdomains, so with
`domain = "10.100.0.154:8790"` the portal works but `b.10.100.0.154` and
`t-<id>.10.100.0.154` never resolve. Without a DNS name of your own, use a
wildcard DNS service that spells the IP, such as
`domain = "10-100-0-154.sslip.io:8790"`; the server and `axe config` warn
with this suggestion when `domain` is an IP (`ip_domain_warning` in
`hosts.rs`).

```toml
[server]
domain = "axe.example"   # or "localhost:8790"
# host_sep = "-"
# scheme = "https"
```

`[metrics] enabled` (default `true`) serves Prometheus counters on
`/metrics` with no credentials; `false` makes `/metrics` a 404 that no longer
answers on unknown hosts. The portal's Stats views read the API and do not
need it. Task and run gauges (`axe_tasks`, `axe_pending_oldest_age_seconds`,
`axe_active_runs`, `axe_completed_runs`) carry an `owner` label: `owners`
lists the task owners reported by name, every other owner is `other`, a
task with no owner `unowned`, and `all` sums them. `labels` (optional) adds the same gauges as `axe_label_*`
with a `label` label, one series per listed label a task carries, so they
overlap and do not sum. The server holds at most `[server]
max_connections` connections at once (default 4096), each portal event
stream and tunnelled request or WebSocket among them; more get `503` with
`Retry-After: 1`, counted in `axe_connections_rejected_total` beside the
`axe_connections` gauge. A client that sends `Connection: keep-alive` (a
browser) keeps its connection for more requests until it is idle for 30 s;
any other gets one response, then the connection closes. The server runs on an async runtime with `[server]
workers` threads (default one per CPU core; pin it low on a small VM). API
work runs on a pool of 64 threads: a request that waits 5 s for a free one
gets `503` with `Retry-After: 1` (`axe_blocking_rejected_total`).
`axe_blocking_in_flight` and `axe_blocking_wait_seconds` show the pool,
`axe_db_lock_wait_seconds{conn="write|read"}` the wait for the database's
writer or one of its read-only connections, and `axe_runtime_lag_seconds`
how late the runtime's 100 ms tick fires (a blocked worker), beside
`axe_runtime_alive_tasks`, `axe_runtime_global_queue_depth` and
`axe_runtime_workers`. `axe_tunnel_open_seconds` is how long a tunnel
connection waits for its node: the open asked over the node's link, then
the node's dial-back. `[server] db_cache_mib` (default 16) is the SQLite
page cache of the database's writer connection; each of its 4 read-only
connections gets half. The caches fill as the server reads and stay full,
so together (48 MiB by default) they set most of its steady memory: lower
it on a small VM, raise it when large scans cost CPU.

```toml
[server]
max_connections = 4096
# workers = 2
db_cache_mib = 16
```
`axe_node_state{state="ok|upgrade_required|upgrading|silent",node="<id>"}`
is 1 for each active node's state and 0 for the others (no series until a
node has connected; a draining or removed node has none):
`silent` when it has not reported for 60 s (or `[server]
node_silent_seconds`, if shorter), `upgrading` while it reports a
self-upgrade, `upgrade_required` when it registered below the server's
`min_node_protocol` or its self-upgrade failed. Owner alerts name the node
(`axe node <id> silent: ...`).
`axe_telegram_poll_age_seconds{bot="<name>"}` is the time since each running
Telegram channel's last successful `getUpdates`: under about 30 s when
healthy. The server logs `poller stalled` once it passes 135 s.
`axe_replay_rows` counts the replay cache (node operation replies and CLI
request ids, each kept 1 h and then deleted by the server; no setting), and
`axe_db_size_bytes` / `axe_db_free_bytes` give the database file's size and
its free pages; the first expiry pass runs 5 min after the server starts. Deleted rows leave free pages until a `VACUUM`, while
`axe backup` copies stay compact.

```toml
[metrics]
enabled = true
owners = ["bot:ops"]
labels = ["axe"]
```

The server sends [node notices](../concepts/notifications.md#server-notices)
directly to Axe Desktop, Telegram (the default) or both. No bot run is
needed, so delivery works while the node is down. If the node stops reporting,
the server alerts the owner after `[server] node_silent_seconds` (default 600),
again at 1 h and then every 6 h. It also alerts the owner when a node registers
below `min_node_protocol` and cannot upgrade itself (`auto_upgrade` off, or
a node from before protocol levels), or when a self-upgrade fails. One "node back" message follows once the node is `ok`
again. Nothing is sent before a node has connected.

Silence is one episode until the node has reported for
`node_silent_seconds` without another silent gap. A laptop that wakes for a
moment and sleeps again sends neither "back" nor a new first alert, and the
1 h and 6 h repeats count from the start of the episode.

The server tells the owner about a silent node only when something depends
on it, and looks again while it stays silent:

- a task or bot run was live on it when it went silent, or an enabled
  service or an open tunnel is on it;
- a task or bot wake is ready and may run on no other node (the task is
  pinned to it, or its bot is allowed only there);
- no other active node is reporting, so a server with one node always
  alerts.

Otherwise, as for an idle laptop asleep, it writes the silence to its log
only. The server keeps what it has told in memory, so a server restart while
a node is silent sends one more alert. `[server] node_alerts = false` turns
the messages off (the server logs them instead); the gauge stays.

```toml
[server]
node_alerts = true          # false: no owner messages about the node
node_silent_seconds = 600   # first silence alert, and "back", after this long
```

`[server] owned_work` is how the server treats a bot or task run that
changes another principal's work ([owned work](api.md#owned-work)):
`"enforce"` (default) refuses it (403); `"audit"` lets it through and
records an `iam_events` `would_deny` row instead (the way back).

```toml
[server]
owned_work = "enforce"   # "audit" records only
```

`[server] node_binding` is how the server treats a node that claims work
bound to another node, reads another node's work or names a node its key does
not speak for ([node binding](api.md#node-binding), [what a node key may
do](api.md#what-a-node-key-may-do)): `"enforce"` (default) refuses it;
`"audit"` lets it through and records an `iam_events` `would_deny` row
instead (the way back).

```toml
[server]
node_binding = "enforce"   # "audit" records only
```

`[server] no_auth = true` is `axe server --no-auth`: no bearer-token or
sign-in check on the API and portal, reads and writes alike. Leave it off on
any server others can reach; on a non-loopback listen address the server
prints a loud warning. Without it every request needs a credential (an API
key, a run token, the ops token or a browser session), on loopback too:
there is no instance token file. `axe mono` (server and node in one process) is
no-auth by default on a loopback address and requires auth elsewhere;
`axe mono --auth` and `--no-auth` override that (`--auth` also wins over
`no_auth`).

A server without sign-in accepts browser requests only from its own address:
one that a page of another site sends (its `Origin` or `Sec-Fetch-Site` says
so) gets 403, reads, writes and WebSockets alike. A link on another site
still opens a portal page, and `cors_origins` may read. On a loopback
address with no `domain` it also answers only `localhost`, a loopback IP
address and the host in `--listen`; any other `Host` gets 404 (except
`/healthz` and `/metrics`). The CLI, nodes and scripts send no `Origin` and
need no change. Behind a proxy, or to reach a loopback server by another
name, set `domain`. An open server on another address with no `domain`
answers on every `Host`, so set `domain` there too
(`open_refusal` in `crates/axe-server/src/server/access.rs`).

`[forms]`: [sealed forms](../concepts/sealed-forms.md). The server reads
`page` (`auto` by default, `instance` or `public`) or `page_url` (an
explicit page; not both) for the form page every form link opens: `auto` is
the server's own copy at `<portal>/form/` when `[server] scheme = "https"`,
else <https://popodidi.github.io/axe/form/>; `instance` without an HTTPS
(or loopback) domain fails at server start
([The form page](../concepts/sealed-forms.md#the-form-page)). The node
reads its key and credential files: `key_file` (default `dispatcher.key`
next to the config file), `reply_key_file` (`reply.key`) and
`git_credentials` (`git-credentials`).

```toml
[forms]
page = "auto"   # or "instance", "public"; or page_url = "https://..."
```

`[tunnels]` (server): [tunnels](../primitives/tunnel.md) live on
`t-<id>{host_sep}D`, so they need `[server] domain`; with it they are on
unless `enabled = false`, and without it they are always off (a
Telegram-only install exposes no wildcard host), and `enabled = true`
without it fails config load. `default_ttl_seconds`
(86400) is a new tunnel's life when `axe tunnel add` names no `--ttl`.
The server's limits: `max_per_owner` (5) and `max_open` (50) open tunnels per
owner (a bot or a task) and in all; `max_connections_per_tunnel` (16) and
`max_connections` (64) requests or WebSockets in flight per tunnel and in
all (more get `503`). Raise both for busy sites: each connection costs
the node a thread while it lasts;
`http_idle_seconds` (60) and `websocket_idle_seconds`
(600), how long a tunnelled request or WebSocket may move no byte before it
is closed (separate from the API's 30 s socket timeout); `max_body_bytes`
(64 MiB), the largest request body a tunnel streams to its app (`413` past
it). `allow` is the node's own (its config file, never the server's or a
bot's): targets besides loopback its tunnels may reach, each `<host>`,
`<ip>` or `<ip>/<prefix>` with an optional `:<port>` (`[<v6>]:<port>`). A
target's name is resolved once and only the addresses checked are dialled;
the server's port and cloud metadata addresses (such as `169.254.169.254`)
are never a target, listed or not.

TCP and shell sessions ([API](api.md#tcp-and-shell-sessions)) need no
`[server] domain`. On the node, `tcp = false` or `shell = false` turns that
kind off there (both are on by default), and `max_shell_sessions` below 4
allows fewer shells than the server's [limit per node](../primitives/tunnel.md#ssh-and-other-tcp-ports). On the server, `tcp_idle_seconds` (600) and `shell_idle_seconds`
(1800) close a session that moves no byte for that long.

```toml
[tunnels]
# enabled = false
default_ttl_seconds = 86400
max_per_owner = 5
max_open = 50
max_connections_per_tunnel = 16
max_connections = 64
http_idle_seconds = 60
websocket_idle_seconds = 600
max_body_bytes = 67108864
tcp_idle_seconds = 600
shell_idle_seconds = 1800
# node: allow = ["devbox.lan:3000", "10.0.0.0/24"]
# node: tcp = false, shell = false, max_shell_sessions = 2
```

`[node]` (node): whether the node replaces itself with its server's build
([Install](../getting-started/install.md#node-self-upgrade)).
`auto_upgrade` is `"off"` (default: never; below the server's
`min_node_protocol` the node pauses claims, keeps its runs and logs once a
minute `server needs protocol >= M, this node is N: run axe upgrade`),
`"breaking"` (only when the server needs a newer protocol level) or
`"match"` (whenever the server's build differs, down as well as up after a
server rollback). Live task runs carry over a self-upgrade to a build that
adopts them. `upgrade_abort_unprotected` (`false`) is the drain policy
before a self-upgrade to a build that does not: `false` waits for every
task and bot run, `true` aborts unprotected task runs after
`drain_abort_seconds` and waits only for protected ones, as a rollout drain
does. `axe mono` never upgrades itself.

```toml
[node]
auto_upgrade = "off"               # "off" | "breaking" | "match"
upgrade_abort_unprotected = false
```

`[upgrade]` (CLI): `channel` is what `axe upgrade` installs and its daily
hint compares against: `"stable"` (default, the latest `v*` release) or
`"edge"` (the `edge` prerelease, the newest finished build of `main`;
[Edge channel](../getting-started/install.md#edge-channel)).
`axe upgrade --channel` overrides it for one run.

```toml
[upgrade]
channel = "stable"                 # "stable" | "edge"
```

Each harness row (`crates/axe-core/src/harness.rs`) owns its launch and
resume commands and session mode and gives a built-in agent: `claude`
(Claude Code), `codex` (Codex), `antigravity` (Antigravity), `opencode`
(OpenCode) and `pi` (Pi), so a node needs no
`[agents.*]` table to run any of them. An `[agents.<name>]` table of the same name replaces a built-in
agent whole; another table driving the same harness keeps the built-in
`codex` out (`claude` always stays: bots and unpinned tasks name it). An
agent runs only through a runtime in the node's registry, `[runtimes] dir`
(default `runtimes` next to the config file, `~/.config/axe/runtimes`): with
no runtime, tasks and bot wakes wait ([Runtimes](../concepts/runtimes.md)).

| What | Default | Override |
|---|---|---|
| Database (server) | `~/.local/share/axe/axe.db` | `$AXE_DB` |
| API key (CLI and node; the server reads none) | `~/.config/axe/token` | `$AXE_TOKEN_FILE`; clients also take `$AXE_TOKEN` |
| Ops token (server; login links, plus what is bound to `ops`) | `ops.token` beside the database | `$AXE_OPS_TOKEN_FILE` |
| Server address (clients) | `http://127.0.0.1:8790` | `$AXE_SERVER` |
| Listen address | `127.0.0.1:8790` | `axe server --listen`, `axe mono --listen` |
| Admission hold (node host) | `~/.local/state/axe/admission-hold.json` | `$AXE_ADMISSION_HOLD` |
| Node CPU and memory capacity (Stats › Node, `[resources]` admission) | the node's cgroup v2 limits, else the host's CPUs and memory | `$AXE_NODE_CPU_CORES` (cores, `1.5` allowed) and `$AXE_NODE_MEMORY_BYTES` cap them, read when `axe node` starts; a tighter cgroup limit still wins ([Architecture](../concepts/architecture.md)) |
| Agent logs and node journal | `~/.local/state/axe/logs` | `log_dir` |
| Bodies of attached docs and skills the node keeps, and of docs `axe doc show` read ([Run context](../concepts/docs-store.md)) | `~/.local/state/axe/logs/.docs`, at most 64 MiB; safe to delete | under `log_dir` |
| Process logs with `[log] output = "file"` | `~/.local/state/axe/log` | `[log] dir` |
| Local activity log ([Local activity log](../guides/activity-log.md)) | `~/.local/state/axe/telemetry`, at most 7 days and 50 MB; safe to delete | `[telemetry] dir`; `[telemetry] enabled = false` or `DO_NOT_TRACK=1` turns it off |
| Run folders ([Run workspaces](../concepts/run-workspaces.md)) | `<workspace_root>/.runs` | `$AXE_RUN_ROOT` (absolute; Axe Desktop sets it); `[worktrees] run_root` wins |
| Harness CLIs the node installs ([Runtimes](../concepts/runtimes.md), Installed) | `~/.local/state/axe/clis` | `cli_dir`; `$AXE_CLI_DIR` wins |
| Speech engines and models (node, `axe transcribe`, Axe Desktop voice input) | `~/.cache/axe/stt`, each downloaded only when picked ([Speech-to-text models](api.md#speech-to-text-models)) | none: voice transcription is always on; a node's model is set on the server (`PATCH /api/nodes/<id>/stt`) |

Where data goes: the database holds business data (tasks, events, chat,
bot runs, usage, docs, blobs) and live state, plus two bounded operational
stores shown on the control plane: the tunnel access log (1,000 lines per
tunnel) and node metrics (`[node_metrics]`). Process logs, what `axe server`,
`axe node` and `axe mono` say about themselves, go to the `[log]` output; the
collector (journald, a container runtime, Loki, Cloud Logging) or the file
rotation decides how long they are kept. Run logs and agent session
transcripts are per-run output the portal reads: they stay under `log_dir`
and `[housekeeping.logs]` (`max_age`, `max_size`), not `[log]`.

`[housekeeping]` (`crates/axe-core/src/config.rs`, applied by the node; what it
removes: [Run workspaces](../concepts/run-workspaces.md)):
`retention` (default `"6h"`) is how long a task stays done before its run
folder goes, or at least the folder's `.tmp` when something keeps the folder.
`leftover_retention` (default: not set, off) is how long after the task was
done files its worker left at the top of the run folder keep the folder; it
never acts before `retention`. Durations are `<n>` with `s`, `m`, `h` or `d`.

```toml
[housekeeping]
retention = "6h"
# leftover_retention = "3d"   # off unless set
```

`[log]` (`crates/axe-core/src/log.rs`): `output` is `"stderr"` (default),
`"stdout"` or `"file"`. On a stream, `format = "text"` (default) writes each
message alone, and the collector stamps it. `"file"` writes
`<dir>/server.log`, `node.log` or `mono.log` (one file for both halves of
`axe mono`) with each line starting with its UTC time, level (`INFO`, `WARN`,
`ERROR`) and source module; at `max_size` the file is renamed `.1` (older ones
move up to `.2`, ...), and rotated files older than `keep` or numbered past
`max_files` are deleted at each rotation, at start and hourly while the
process logs. `format = "json"` writes one object per line with `time`,
`severity` (`INFO`, `WARNING`, `ERROR`), `process`, `target` and `message`,
the fields Cloud Logging reads and Loki can parse. The node's housekeeping
lines (JSON objects) report removals,
failures and disk pressure only, not kept files, pressure checks with room to
spare or log sweeps that deleted nothing (`axe housekeeping --dry-run` still
prints every decision).

```toml
[log]
output = "stderr"   # or "stdout", "file"
format = "text"     # or "json"
# file output only:
# dir = "~/.local/state/axe/log"
# max_size = "50M"
# keep = "14d"
# max_files = 20
```

`[telemetry]` (server and node, `crates/axe-core/src/telemetry.rs`): the local
activity log, counts and timings of what axe did, in files on this machine
([Local activity log](../guides/activity-log.md)), and what of it may be sent
([the public list](../../../telemetry/README.md)).
Axe (macOS) follows it too.
`enabled = false`, or `DO_NOT_TRACK` set to anything but `0` or `false`, turns
it off at the next start. The machine's axe processes share `dir` and its
limits (7 days, 50 MB), which are fixed. `send` is the most that may be sent,
`off`, `basic` or `usage`, whatever a user of the machine chose; on a server
anything but `usage` also refuses the Usage of its nodes and connected apps,
and is the most its users can turn on in Axe (macOS).
`endpoint` is where it goes, an `https://` address (or `http://` on this
machine). Empty means the build's own: `https://telemetry.axe-os.io` in a release, none
in a debug build, which then sends nothing.

```toml
[telemetry]
enabled = true
# dir = "~/.local/state/axe/telemetry"
# send = "usage"
# endpoint = ""
```

Outbound HTTP (blob store, model providers, downloads, Telegram, `axe upgrade`
and the node's self-upgrade)
goes through a forward proxy when the environment sets one: `HTTPS_PROXY` for
`https://` targets, `HTTP_PROXY` for `http://`, `ALL_PROXY` for either (upper
or lower case). Hosts in `NO_PROXY` connect directly: a comma- or
space-separated list of host names (`example.com` and `.example.com` also
match subdomains), IP addresses and `*`, any port ignored. List a blob store's
`bearer_token_url` host (such as `169.254.169.254`) there. Calls to the axe
server itself never use a proxy. Unset, everything connects directly. A
connection that goes silent, through a proxy or not, ends in an error: a TLS
handshake after 15 s, a stalled read or write after 120 s at most.

The database uses WAL: back it up with `axe backup PATH`, a consistent
snapshot from the running server, never by copying the file. Schema upgrades
run on server start (`db.rs`); back up before upgrading.
The server takes the snapshot on a connection of its own, so it does not
hold up other requests, and writes it next to the database (a hidden
`.axe-backup-*.db`, removed once sent), never in the temp dir: that
directory needs room for one compacted copy. A backup that fails answers
HTTP 500 with the reason, which `axe backup` prints and the server logs.
The last 2.5 min of node CPU and memory samples and tokens' last use may still
be in the server's memory and not in the copy.
`axe backup` copies the database only. Keep `channel.key` (next to the
database, 0600) with it: it seals the Telegram channel tokens, and a database
restored without it starts with every channel at `token unreadable` until
its token is rotated ([Telegram guide](../guides/telegram.md#where-the-token-lives)).
Restore the key with mode 0600; axe refuses a key readable by others.
