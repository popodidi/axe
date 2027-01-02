---
title: "HTTP API"
description: "Authentication, sessions and where the route table lives."
---

Unless the server runs with `--no-auth`, every request on any listen address
needs `Authorization: Bearer <token>` or, for reads, a browser read session.
Open are `/healthz`, `/metrics`, signed `/b/` links, the sealed form page and
the two calls whose code is the credential (`POST /api/nodes/join`,
`POST /api/tokens/pairing/redeem`). A page without either gets the login page
(`gate` and `login_route` in `crates/axe-server/src/server.rs`). The session is an HttpOnly
cookie that makes reads for 30 days, except Telegram message content, asks
and forms, which stay token-only (`private_read`); it also reads the store
(blobs, docs) and service logs (`store_read`). Its only writes are the owner's
control-plane writes listed in `portal_write`
(`crates/axe-server/src/server.rs`), from the server's own pages (`Origin` must match), recorded as the owner.
A wake body may name its `client`, the interface it came from as on a chat
message (`axe_control_plane` or `axe_desktop_app` from **Ask a bot** in the portal
or Desktop, `headless_cli` from `axe doc comment ask`), and that client's `client_version`; the bot's
wake line shows `via <client> [<version>]`.
`GET /api/setup` is the progressive-setup checklist
([What to set up next](../guides/progressive-setup.md)). A browser gets one from `axe web login-link` (a one-time code,
`crates/axe-server/src/login.rs`; `--next board` lands on the bot's board, `/bots/<name>?tab=board`), an owner API key
on `/login`, or `POST /api/session` with one; `POST /api/session-end`
clears it (and revokes the session). Signing in on a page's login screen returns to that page.
With `--no-auth` there is no credential to check, so a request from a page of
another site is refused (403), and on loopback so is a foreign `Host` (404):
[Configuration](config.md).
Expose the server only on a trusted network: reads include full agent logs. Bodies are JSON, errors are
`{"error": "..."}`, and `X-Axe-Request-Id` makes a write retry-safe: a repeat within an hour, with the same credential, gets the first reply and
changes nothing; the same id from another credential, or for another request, gets `409`. If that reply showed a new key, node join code, Telegram pairing link or runtime sign-in link, which is not
kept for a repeat, the repeat gets `409` with what was done and how to get a new one. Login links, Axe (macOS) pairing
codes and the tokens of runs and services are made anew. A JSON body is at most 8 MiB. Without
a credential it is at most 16 KiB (else `401`, or `413` on a call that needs none) and must arrive within 10 s (else `408`).

## Credentials and permissions

Every secret but one is a row in the `tokens` table, stored as its SHA-256
(`crates/axe-core/src/iam.rs`): CLI API keys (`axe token create`, or
**Access > API Keys & Sessions** in the portal), browser sessions, one-time
login links and each agent run's own token. `axe token list`, `axe token
revoke <id>` and `GET/POST/DELETE /api/tokens` manage them (the owner only;
a new key's secret is in the reply once). The one secret outside the
database is the boot ops token: the file at `$AXE_OPS_TOKEN_FILE`, else
`ops.token` (0600) beside the database, made on the first start. It holds
the `ops` principal's bindings: by default only `roles/ops.login_minter`
(`ROLES` in `iam.rs`), which mints login links (`POST /api/login-links`);
a permission the owner binds to `ops` (`axe iam grant ops --perm
node.manage`) applies to it as well.
There is no instance token: the server ignores `AXE_TOKEN_FILE` (it warns
when it is set). On a fresh server the owner's first credential comes from
the ops token: `AXE_TOKEN_FILE=<ops.token> axe web login-link` prints a
sign-in link, and the portal's **Access > API Keys & Sessions** creates an
API key for the CLI (**Create API key…**, shown once; save it to
`~/.config/axe/token` or `$AXE_TOKEN`). `axe mono
--auth` writes one there itself.

Each request is a principal: `owner`, `ops`, `bot:<name>`, `agent` (a task
run) or `node:<id>`. A route needs one permission (`route_perm` in
`crates/axe-server/src/server/access.rs`, or its operation's `perm` for a
[service operation](#service-operations)), which the principal's role grants:
`roles/owner` (everything), `roles/ops.login_minter`, `roles/bot.default`
(shared content and its own work; no IAM, node routes, owner identity,
login links, backups or other [security config](#security-config)) or
`roles/node.default`. Creating a bot (`POST /api/bots`) needs
`iam.admin`: the owner's credential alone, so `axe web login-link` (also
`--tg`), `axe backup` and `axe bot add` from a bot or task run are 403.
Approving a task (`POST /api/tasks/<id>/approve`) is a task write
(`task.rw`) under the owned-work gate: a bot approves a task it may change,
with `approval_ref` (`axe task approve --approval-ref`), the owner message
or press it acts on, recorded as given in the approval event (`by=<actor>
ref=<ref>`) and not verified; a task run and the node are refused (403). A missing permission is 403. A login link may carry a
narrower role (`axe web login-link --role roles/ops.login_minter`), and so
does the session it opens. An API key may too: `roles/stats.reader`
(`meta.read` and `stats.read`: the `GET` stats, node and config
reads, no tasks, docs, chats or writes) is for exporters and dashboards,
e.g. `axe token create --role roles/stats.reader --label grafana` and
`GET /api/stats/cost?since=30d`.

A pairing code is the owner's one-time credential for
Axe Desktop or the phone app: `axe token pair` (or **Nodes > Connect Axe** in the
portal; `POST /api/tokens/pairing`) mints a `pairing` token that lives 10
minutes and prints it as an `axe-desktop://connect?server=<url>&pair=<code>`
link. Only the owner principal mints one: the ops token, a bot or a task
run gets 403, even with `iam.admin` bound. `POST /api/tokens/pairing/redeem`
`{"code", "label"}` needs no credential (the code is one): it uses the code
up and answers 201 with an API key of the owner, no expiry and no narrower
role, the same key `axe token create` makes (`{"token", "secret"}`). A used,
expired or unknown code answers 400 `invalid pairing code`, nothing more;
past 10 failed redeems in a minute it answers 429 with `Retry-After` until
the window moves, while a valid code still works. `iam_events` records
`pair_mint`, `pair_redeem` (with the key's `token_mint`) and `pair_refuse`
(none past the 10 a minute, and only the newest 1000 are kept). A code is
never a bearer and is listed only with `axe token list --kind pairing`;
`axe token revoke <id>` cancels an unused one.

The portal's **Access** view (`/access`, keyboard `g i`; the owner's)
shows these bindings read only, one row per binding: the principal, its
role or permission and the resource it applies to (`GET /api/iam/bindings`), above **API Keys &
Sessions**, whose Access column is each credential's effective access:
"Full owner" (the owner with no narrower role), "As <principal>" (its
principal's bindings, unchanged) or "Narrowed: <role>" (a narrower role
that keeps only what both its principal and the role allow, never more).
Opening a row lists the permissions it holds on everything and on each bot,
and for a narrowed one what the role removes versus its principal. The
server computes them with the same rule as each request's check
(`key_access` in `crates/axe-core/src/iam.rs`; the `access` list in `GET
/api/tokens`).

### Bot access

`roles/bot.default` holds `bot.self` (its own notes, board, schedules,
subscriptions, inbox, Telegram and control) and `bot.read` (reads), but no
`bot.reach` or `bot.control` on any other bot. Bots reach each other
through a per-bot binding instead: `axe bot add` grants `group:local_bots`
`bot.reach` on `bot:<name>`, so every local bot may message the
new one; `axe bot add --owner-only` skips it, and `axe bot access deny
<bot> local_bots` removes it later, leaving that bot owner-only (no binding
on `*` that would open every bot at once). General control of another bot needs `bot.control` (`effective_perm` in
`crates/axe-core/src/iam.rs`), and no binding lets one bot wake another
([Asking another bot](../guides/axe-chat.md#asking-another-bot)); a task run acts as the bot that owns its
task, with that bot's bindings. Only that bot's own run token takes its inbox (`inbox --take`, the
hooks). A refused call on another bot is a 403 whose body adds
`missing_perm`, `blocked_by` (`bot:<name>`) and that bot's reach `policy`;
its text suggests `axe bot access allow` only for a missing `bot.reach` on
an `owner_only` or `allowlist` bot, and says control stays with the owner
for a missing `bot.control` (`Denial::hint` in
`crates/axe-server/src/server/access.rs`). It writes a metadata-only
`security_drop` event on that bot, for a refused read as for a refused
write, and sends the owner a
[server notice](../concepts/notifications.md#server-notices) (at most every 10
minutes per caller and bot; one that could not be sent does not count) with the
`axe bot access allow` that fixes it when one does. On Telegram it comes in the
calling bot's chat, or from the refusing bot when the caller is not a bot or
its channel does not reach the owner's private chat (`alert_bot` in
`crates/axe-server/src/server/access.rs`). The owner decision a goal, bot or label change
names (`owner_ref`, e.g. `msg #873`) and an approval's `approval_ref` are
records: optional, stored as given and never checked. They open nothing.

The owner opens a bot with IAM bindings: `axe bot access allow <bot>
bot:<other>` (or `local_bots`, every local bot; `agent`, task runs) grants
`bot.reach` on it, `axe bot access deny` takes it back and `axe bot access
show <bot>` lists who may reach it. `axe iam list|grant|revoke` manage any
binding (a role or one permission on `*` or `bot:<name>`, with `label:<name>`
or `*` for `label.runtime` and a [doc scope](#delegating-doc-scopes) for
`doc.attach`), e.g.
`axe iam grant bot:ops --perm bot.control --on bot:worker`. Both are
`GET/POST/DELETE /api/iam/bindings` and `/api/bots/<name>/access`; changes
need `iam.admin` (the owner), are recorded in `iam_events` and send the
owner one notice. `axe bot access audit-wakes --days 30`
(`GET /api/iam/audit-wakes`) lists the cross-bot wakes of the last days.

### Delegating runtime selection

Only the owner can grant `bot.runtime`. For example, the owner can let
`ops` select the primary and backup runtimes of `worker` with
`axe iam grant bot:ops --perm bot.runtime --on bot:worker`. Use `--on '*'`
(or omit `--on`) for all bots, including `ops` itself. To remove the
single-bot grant, run `axe iam revoke bot:ops --perm bot.runtime --on bot:worker`.

No default bot role includes this permission. A bot or its task run may
send `PATCH /api/bots/<name>` with `agent`, `backup` and a reason (`why`)
on a granted target without `bot.control`, and may add or remove
`bot=<target>` rules (`POST /api/rules`, `DELETE /api/rules/<id>`;
`bot` alone or with `channel`) for that target. The target's node must report
each selected runtime (and every `--use` entry in the rule) as enabled. Use
`none` to clear the backup. The target's [bot log](../primitives/bot.md#runtime-settings)
and `axe rule log` record each change with the acting bot and reason.

To delegate routing for tasks with a particular label, the owner runs

```sh
axe iam grant bot:ops --perm label.runtime --on label:docs
```

Now `ops` or a run of a task it owns can add a shared rule and remove any
rule matching just that label, including one the owner added. For example,

```sh
axe rule add --match label=docs --use codex --use claude-code --why "Prefer Codex for docs"
axe rule explain --task 42
axe rule rm 7 --why "Restore the default for docs"
```

Use the actual task and rule ids. Each entry needs an enabled runtime
in at least one node's report, on that specific node for `node/runtime`.
Pending runtimes do not count. At placement the task still runs only on
its owner's allowed nodes. The rule stays shared, so any holder for that
label can replace it. `axe rule log` shows the acting bot and the reason
given with `--why`. If omitted for a delegated label rule, the log records
the permissions used.

To add or remove a rule matching both `label=docs` and `owner=bot:worker`,
`ops` needs **both** grants above. A rule it adds belongs to `bot:worker`
and uses only enabled runtimes on that bot's allowed nodes. The label grant
covers no other combination. A bot can still route its own tasks with
`owner=bot:<itself>` and change its own backup and `bot=<self>` rules
(with or without `channel`) without a grant.

Use `--on '*'` for all labels. Revoke a named grant with
`axe iam revoke bot:ops --perm label.runtime --on label:docs`. Grants
stay with the name when the owner renames a label. A bot cannot rename
a label into or out of a name with a specific `label.runtime` grant.

Only the owner can grant either runtime permission, even with delegated
IAM administration. Neither comes with the default bot role or
`bot.control`. A missing grant gives a 403 naming the permission and
the command the owner can run. Neither grant covers the default rule,
runtime creation, logins, or changes to a bot's labels, repos or nodes.

### Delegating doc scopes

A bot, and a run of a task it owns, attaches and detaches docs and skills
only on itself (`owner:bot:<itself>`). Everywhere else it needs `doc.attach`
on the scope, which only the owner can grant, one named scope at a time:

```sh
axe iam grant bot:ops --perm doc.attach --on label:web
axe iam revoke bot:ops --perm doc.attach --on label:web
```

The scope is `global`, `label:<name>`, `owner:<name>`, `repo:<name>` or
`policy` (every doc under `policy/`); `*` is refused. No default role
includes this permission. Without it a bot or task run may not

- attach or detach anything in that scope, also with `axe doc rm --detach`;
- write, replace or remove a skill (a folder with `SKILL.md`), or a bundle
  with a `prompt.md`, that the scope attaches, or a folder around or a file
  in it, or turn an attached doc or folder into one;
- rename a label when that moves the scope's attachments or their docs;
- attach, detach, write or remove anything under `policy/`, also on itself.

A skill attached to several scopes needs the permission on each. Other docs
stay writable by every bot, attached or not. The refusal is a 403
`{"error", "missing_perm": "doc.attach", "blocked_by": "<scope>"}` whose
error has the owner's grant command, and an `iam_events` row of kind `deny`.
The owner and a server without sign-in are not checked; a node writes no doc. The checks are
`need_scopes` in `crates/axe-service/src/doc_ops.rs`.

### Owned work

Every write route has a class (its operation's `class` for a
[service operation](#service-operations), else `route_class` in the tests of
`crates/axe-server/src/server/access.rs`; a test fails for a route without
one): collaboration (docs, store, blobs, chats, asks, waking a
bot), work, or security (credentials, nodes, routing, a bot's channels,
bot creation). A bot or task run credential changes only its own work
(`work_denial`): a task, goal, routine, service or tunnel whose owner is
itself (a task run: its task's owner), or another bot's with `bot.control`
on `bot:<name>`. Selection rules are owned work too: a rule's `owner` is
`bot:<name>` or absent (shared). By default a bot adds rules for its own
work (match `owner=bot:<itself>` plus `label`, `workload` or `repo`) or its
own runs (match `bot=<itself>`, alone or with `channel`; both on
runtimes the node reports enabled). It can remove any rule confined to
its own area, including one the owner added. The owner can also
[delegate bot and label rules](#delegating-runtime-selection). Creating work for another owner (a task, goal or routine
`owner`, a service with `owner` `bot:<other>`, a tunnel for
`bot:<other>` or `task:<N>`), moving one's own to it, and every write on
another's (task notes, artifacts, edits, waits, escalations, aborts;
goal edits and state; routine template or `pre_check`, trigger, pause;
service command, start, stop, removal; tunnel extend, close) is refused
with 403 `{"error", "missing_perm": "bot.control", "owner",
"blocked_by"}`; the error names how to ask the owner bot in chat. A goal's
other linked bots still record progress, and a bot joins or leaves a goal
itself; naming another bot in `goal.join`, `goal.leave` or a new goal's `bots`
needs `bot.control` on that bot, on the caller's own goal too. A new service with no owner gets the calling bot's (a task run's
task owner). `[server] owned_work = "enforce"` (default) refuses them and
records an `iam_events` row of kind `deny` (target, owner, route);
`"audit"` lets them through and records `would_deny` instead. Owner and ops credentials are not checked; a node key changes no work at all ([What a node key may do](#what-a-node-key-may-do)).

Subscriptions, notifications and delivery subscribers
(`/api/subscriptions`, `/api/notifications`, `/api/notification-sinks`) are
owned by their principal: a write naming another `principal` is refused the
same way, and a read of another's is a 403 ([Subscriptions and
notifications](../concepts/notifications.md#access)). The
[Inbox](../concepts/notifications.md#the-inbox) (`/api/inbox`) is the owner's
alone: 403 for a bot or a task run.

### Security config

The owner manages security config. A bot or task run can read it. `roles/bot.default` holds no `runtime.manage`,
`admission.manage`, `repo.rw`, `setup.rw` or `pin.rw`, so `axe runtimes
add|login|install|upgrade|rm`, `axe admission hold|release`, `axe repo
set|rm`, `axe pin add|set|rm` and the setup dismissals are refused. It holds `rule.rw` for its
own area. `POST /api/rules` and `DELETE /api/rules/<id>` are [owned work](#owned-work).
Shared label rules require [`label.runtime`](#delegating-runtime-selection),
and adding another bot's task owner to the match also requires `bot.runtime`.
The reads (`GET /api/runtimes`, `/api/admission`, `/api/rules`, `/api/routing`,
`/api/runtime-config`, `/api/repos`, `/api/setup`, `/api/pins`) need only `stats.read`.
On top of the route table (`check_bot_exec_fields` in
`crates/axe-service/src/bot_ops.rs` and `security_gate` in
`crates/axe-service/src/host.rs`), a bot or task run may not:

- change any bot's repos, labels or node (`repos`, `add_labels`,
  `remove_labels`, `node` on `PATCH /api/bots/<name>`), including its own,
- change a primary runtime or another bot's backup without
  [`bot.runtime`](#delegating-runtime-selection), even with `bot.control`,
- change a bot's channels (`/api/bots/<name>/channels/...`);
- rename a bot, itself included, when that changes who holds access to what:
  bindings are by name and do not move, so not to a name with bindings of its
  own, and not a bot another principal holds access on (`local_bots`'
  `bot.reach` aside: the renamed bot is owner-only). Access the owner granted
  the bot on other bots stays with the old name.
- ask for a [sealed form](../concepts/sealed-forms.md) for anything but its
  own bot's or task's secrets (a task run: its own task, or its task owner
  bot's) or the owner's reply key: never another bot's, a git credential
  or a runtime login; and a bot's form goes from its own bot (`--bot` with
  `--channel tg`; a `--channel chat` card goes from the caller itself),
- submit a reply to a form for anything but its own bot or task. `GET
  /api/forms` leaves such forms out and `GET /api/forms/<id>` answers 404;
  the owner's reply key shows its state without the link.

Each refusal at this extra security check is a 403 `{"error", "missing_perm": "iam.admin"}` and an
`iam_events` row of kind `deny` (no owner alert).

A node key changes no bot at all (403, [What a node key may do](#what-a-node-key-may-do)).

`PATCH /api/bots/{name}` accepts `retro.delivery` (`desktop`, `telegram` or
`both`) alongside the other retro settings. Omitting it keeps the current
choice. The default is `telegram`. The existing manual send endpoint
`POST /api/bots/{name}/tg/retro` follows that choice too. A Desktop card
is a text message with optional `flags.retro`. On these messages
`chat.press` returns the updated card and creates no button reply.
Only the owner may press these controls, rate asks or accept ratings.

The node mints a token for each run it starts (`AXE_TOKEN` in the agent's
environment, in place of the node's own) and the token dies when the run
finishes. When the server cannot mint it, the run does not start: the node
never hands a run its own token. Services and routine `pre_check` commands
get no `AXE_TOKEN*` variable from the node at all. A bot's service may opt
in to API access (`axe service set --api-token`): the node then asks the
server for the service's own token (`POST /api/dispatcher/service-token`)
each time it starts it and passes it as `AXE_TOKEN`. That token is an API
key of the owner bot (`bot:<name>`, label `service <name>`), so it carries
that bot's permissions and nothing more; each start revokes the last one,
and stopping, removing, opting out or moving the service revokes it. When
it cannot be minted, the service does not start. A write made with a `tokens` credential takes its actor from the
principal: a body `actor` that names someone else is refused (400), so a bot
cannot write as the owner or another bot: the actor recorded is the
credential's principal (the owner's `human` or `owner`, a node's
`dispatcher`, `housekeeper` or `ops`). For a task run editing runtime settings, the bot log records the
owner bot whose permissions the run uses. Each device has its own API key
(`axe token create --label <device>`; a node joined with `axe node join`
signs with its own key instead, see [Nodes](#nodes)). Only a server started with
`--no-auth` takes a body actor as sent. `axe mono` gives its node a key of its own (`node:default`).

### Node binding

Each bot has a first node: `bots.node` (`node:<id>`, the node's
dispatcher id), shown by `axe bot show` and set by the owner alone
(`axe bot set NAME --node ID --why …`, `"node"` on `PATCH
/api/bots/<name>`). `axe bot add` (`POST /api/bots`) puts a new bot on the
node it names (`--node ID`, `"node"`), else on the only enrolled node;
with several it is refused (400, naming them), and `default` is no node a
bot lives on. A bot added before any node registered is `node:default`
until the first node registers, which takes it (`node_bind::place`,
`node_bind::registered`). A task runs on one of its owner bot's allowed nodes (below); work no bot
owns (history from before every task had a bot) runs nowhere.

**Allowed nodes.** The owner may allow a bot on more nodes, in order:
`axe bot set NAME --allow-node ID` (repeatable, appended),
`--disallow-node ID` (one must stay), and `--node ID` sets the list to that
one node (`--node A --allow-node B` is `A, B`); on `PATCH /api/bots/<name>`
these are `"node"`, `"allow_nodes"` and `"disallow_nodes"`, owner-only (403
for a bot or run, `EXEC_BOT_FIELDS` in `crates/axe-service/src/bot_ops.rs`).
They are `bot_nodes` (schema v60, `node_bind::allowed`, `set_allowed`);
`bots.node` (`"node"` on a bot) stays the first one, and `"allowed_nodes"`
lists them all. Work of the bot (its wakes, tasks, services, tunnels) runs
only on an allowed node and never fails over outside them. The first entry
is the preferred node: a harness entry of its rule tries them in this order,
and `node/runtime` entries name one ([Tuple routing](../concepts/architecture.md)).
A task may name one before its first run (`axe task add/set --node ID`,
`"node"`, checked against its owner's allowed nodes: 403 otherwise, `none`
clears it); its first run pins it to the node that claimed it
(`pinned_node` on the task) and it never moves by itself after that: `axe
task set ID --unpin-node --reset-session` (`"unpin_node"` and
`"reset_session"`, together, not while it runs) clears the pin and its
session, abandoning its session and worktree on the old node. A service
runs on `--node ID` (`"node"` on `PUT /api/services/<name>`, `node` on the
service) or, with none, its bot's first allowed node; a new service of a bot
allowed on several nodes must name one. Since schema v62 (one-way)
`services.node` is NOT NULL; a service whose node is no longer allowed
is unbound (`node:none`, `service::node_of`, `service::follow_nodes`; see
[Which node runs it](../primitives/service.md#which-node-runs-it)). A service of a bot allowed on several nodes runs
under a `work_leases` lease of kind `service` with a fence token: a node
says the `"fences"` it runs each service at with its statuses
(`service_status` on its link), the server counts a status only from the lease holder
at its fence (or, with no lease, the service's node) and declares the
service with its `fence` to its node once no other node holds it. A stale
fence on `POST /api/dispatcher/service-token` (`"fence"`) or
`POST /api/dispatcher/service-notice` (`"fences"`, plus `"id"`, checked
against the node's key; a notice names only services of its `bot` the
node runs) is a 409 `stale_fence`. A node that has not heard from the server for
45 seconds kills those it runs under a fence (`push::watch`). A lease that
lapses revokes the token of a service whose bot is allowed on several
nodes (`lease::expire_services`). It lapses only once its node applied a list
that gives it a fence (state `shared`); until then (`running`) that node may
run the service for as long as it is away, so a `PUT /api/services/<name>`, a
bot edit or a node migrate that would move it off such a node while it is not
connected is a 409 `node_may_still_run` with the `node` and the `services`.
`"old_node_stopped": true` says that they do not run there any more, from the
owner only (a bot or task run gets 403). `GET /api/services` names that node as
`may_still_run`, and as `waiting` why a service does not start on its node yet
([moving a service off a node that is away](../primitives/service.md#moving-a-service-off-a-node-that-is-away)). Disallowing its node, reconciling its
node and `axe node rm` revoke any service token minted there. After `axe node rm` the lease stays (state `left`) until the node says that it stopped the service, or the lease ends (`service::left`, `lease::expire_left`). A service token records its node (`tokens.node`).
`POST /api/tunnels` takes `"node"`: from a run the tunnel binds to the
run's node (another is 403); otherwise it must be one of the owner's
allowed nodes, and is required (400) when the owner is allowed on several
(`tunnel_ops::tunnel_node`). A node dials back only for a stream opened on
it (`dial_back`, 403 otherwise).
`GET /api/tasks?node=ID` (`axe task list --node ID`) lists the tasks pinned
to a node, else requested on it. A wake may name one of the bot's allowed
nodes (`"node"` on `POST /api/bots/<name>/wakes`, `axe bot wake --node ID`;
the owner or the bot itself, 403 otherwise; the reply echoes `"node"`, which
a server before v61 leaves out): that wake runs only there
(`bot_wakes.node`, `placement::for_context`). A bot claim names its node and,
when the context's previous run was on another, that one (`"node"`,
`"prev_node"`; schema v61 `bot_contexts.session_node`), and `GET
/api/bots/<name>/contexts` gives each context's `session_node` and
`last_node`.

A bot's runtime writes are checked against its first node. Its primary, backup
(`bot add`, `bot set --agent/--backup`, which edit its `bot=<name>` rule),
and the rest of that rule's entries (a `node/runtime` entry against that
node, which must be one of its allowed nodes: 403 otherwise) (checked on `axe rule explain --bot` and
`axe node migrate`) are checked against the
runtimes that node last reported; a miss is refused with the node and what
it has (`unknown runtime "claude-1": node b has only codex-2 (codex)`;
`bot_runtime_ok`, `bot_selected_runtime_ok`, and `rule_runtimes` in
`server.rs`, with bot-initiated `agent`, `backup` and rule writes requiring a reported,
enabled runtime). When a run is
resolved, `axe rule explain --bot NAME` (or `--task ID`; `GET
/api/runtime-config`: `node`, `on_node`) prints the node, its runtimes and
each entry it cannot serve (including missing `bot=<name>` rule fallbacks).
`GET /api/runtime-config` also gives `plan` (allowed, pinned or requested
node, source) and `tuples` (each `tuple`, `node`, `runtime`, `entry`,
`status`, `why`, `chosen`) with `chosen` (`placement::walk`). With none
chosen, `unplaced` says what becomes of the work: `then` (`wait`, `resume` on
`runtime` of `node`, or `escalate` by `node`), `fits` (whether any entry has a
runtime there) and `nodes` (each `node` and its `state`: `offline`, `full`,
`draining`, `outdated`, `unhealthy`, `no_runtime`, `not_allowed`). For unpinned
selection and bot failover, `on_node.pick` gives
the runtime and reason from the last report, `skipped` lists earlier misses
and `stale` flags an old report. A node that cannot run a pick says so with
its id and runtimes (`unknown agent X: node b has …`, `Dispatcher::missing`
in `crates/axe-node/src/dispatch.rs`). A node's
`claim` and `bot_claim` operations (each at the fence of the server's offer),
the services it is handed over its link
and the service tokens it may mint cover only work bound to it (a bot allowed
on the node, a task on its pinned or requested node, else its owner's allowed
nodes, `node_bind::task_nodes`; a service on its node), so a
routine's `pre_check` (run at claim) follows its task. A run token records
the node that asked for it (`node` on `GET /api/tokens?kind=run`).

A node key is an API key bound to one node: the owner mints it with
`axe node add <id>` ([Nodes](#nodes)) or `POST /api/tokens`
`{"node": "<id>"}` (principal `node:<id>`, `roles/node.default`,
`tokens.node`); either enrolls the node. It speaks only for its own node: a
node route naming another dispatcher id (the WebSocket link's `id`, an
operation's `dispatcher`, the other `/api/dispatcher/*` routes' `id`) is
refused. Once a node has such a key it is enrolled, and an open server
and a node key bound to no node no longer speak for it (owner keys still
do; `node_bind::enrolled`). Without a node key the node is the dispatcher id
the request names (`node_bind.rs` in `crates/axe-core/src`).

`[server] node_binding` sets what a mismatch does: `"enforce"` (default)
refuses it (a claim takes nothing, a node route answers 403) and records an
`iam_events` `deny` row; `"audit"` (the way back) lets it through and
records `would_deny`.

#### What a node key may do

A node key is limited to the work of its own node. `roles/node.default` holds
the node routes (`/api/dispatcher/*`, `POST /api/telemetry`) and `meta.read`,
nothing else. The few other calls a node makes are named one by one
(`NODE_OPS` in `crates/axe-service/src/node_access.rs`) and reach only its own
work: bots allowed on the node or still running there, their tasks, and tasks
that ran there
(`crates/axe-core/src/node_work.rs`).

| Call | Reaches |
|---|---|
| `GET /api/tasks/{id}`, `/api/tasks/{id}/events` | its own tasks |
| `GET /api/tasks/states` | its own tasks and tasks no bot owns; others are in `missing` |
| `GET /api/sessions` | session ids |
| `GET /api/docs/attachments`, `/api/docs/file` | docs attached to `global`, or to a bot, label or repo of its work |
| `GET /api/repos/{name}` | repos of its bots and their open tasks |
| `GET /api/bots/{name}/tg/file/…`, `/api/bots/{name}/wakes/{id}/voice` | files of its own bots' messages |
| `POST /api/bots/{name}/wakes` | the disk alert of `[housekeeping.alert]` only, to the bot it names, in the server's words and at most once an hour |
| `POST /api/admission/lapsed` | who set the hold on this node; else its own task and bot |

Everything else is a 403: a node key creates, edits, approves and claims no
task, controls no bot and lists no tasks, bots, runs or nodes. The operations
of `POST /api/dispatcher/operation` read only the node's own tasks and bots
too. For a script on a node's host, mint a key of its own
([Credentials and permissions](#credentials-and-permissions)), or grant the node principal what it
needs (`axe iam grant node:<id> --perm …`). `node_binding = "audit"` lets the
calls in the table through for any work and opens no other call. It records the
calls on another node's work, but not what the lists (`states`, `attachments`)
and `lapsed` would leave out.

### Nodes

One server runs any number of nodes at once, each with its own lease
(`dispatcher` row by node id) and WebSocket link; relayed work goes to the
node it is bound to: a run's log to the node that ran it, a tunnel to its
owner's node, a sealed form to its target bot's or task's node. Node-wide
commands take `--node` (`axe runtimes … --node ID`, `axe admission …
--node ID`; `?node=` on `/api/runtimes`, `/api/admission`, `/api/node`).
Without it a change (runtime add, log in, install, check, retry, remove;
admission hold and release) goes to the only connected node and is refused
while several are connected (`node_wide` in `server.rs`); `axe runtimes
add --bot B` goes to B's node. A read without it shows the only connected
node, else the first enrolled one.
The enrolled nodes are a table of their own (`nodes`: `active`, `draining`
or `removed`); every change needs `node.manage` (the owner's; 403 for a bot
or a node), reading it is `stats.read` (`nodes_api.rs` in
`crates/axe-server/src/server`, `node_bind.rs`). An orchestrator that
enrolls nodes gets `node.manage` alone, not `iam.admin`:
`axe iam grant ops --perm node.manage` lets the ops credential (the boot ops
token, or an API key of principal `ops`) add, drain, re-key, reconcile and
remove nodes and nothing else of IAM:

| Command | API | What it does |
|---|---|---|
| `axe node add ID` | `POST /api/nodes` | Legacy and scripted setups (prefer `axe node code` + `axe node join`): enrolls node `ID` and mints its key (shown once) with how to start it. Started with that key (`AXE_TOKEN` or `AXE_TOKEN_FILE`), the node takes `ID` as its id (`GET /api/node/identity`). Existing bots stay where they are |
| `axe node list` / `axe node show ID` | `GET /api/nodes`, `/api/nodes/<id>` | State, connected, last seen, build, bound bots, live runs, services, open tunnels, live keys and labels (`--all`: removed nodes too) |
| `axe node code --name N` (`--name` optional) | `POST /api/nodes/join-codes` | A one-use join code for 10 minutes and the `axe node join <server> <code>` line to run on the new host |
| `axe node join SERVER CODE --name N` (`--name` optional) | `POST /api/nodes/join-codes` (the code, `node.manage`), `POST /api/nodes/join` (no credential: the code is one) | On the new host, within 10 minutes: makes the node's own Ed25519 key (`node-identity.json` beside the config, `0600`, or `$AXE_NODE_IDENTITY`) and pins its public key and machine id on a new node; a taken name gets `-2`, `-3`, ... (a slot is never reused), and a host whose identity file already names a node is refused (remove the file to join again). `axe node` then signs every request with it (short-lived tokens, no static secret) and raises its reconnect epoch at each start |
| `axe node drain ID`, `axe node drain ID --stop-services --wait` / `axe node undrain ID` | `POST /api/nodes/<id>/drain` (`{"stop_services": true}`), `/undrain` | Soft drain: the node claims no new task and holds scheduled service runs; its live runs finish, its bots keep answering (each is told once) and its long-running services and tunnels stay up. `--stop-services` also stops its services after a warning to their bots; undrained, they start again. The node hears of it on its control link and reports `draining: true`. `--wait` then waits until its task runs have ended (and, with `--stop-services`, its long-running services report stopped); `--timeout` (default 30m) exits 1 past it |
| `axe node set ID --label gpu --label lan=office --unlabel K` | `PATCH /api/nodes/<id>` (`{"label": [...], "unlabel": [...]}`) | The owner's informational labels: `KEY` or `KEY=VALUE`, one per key (a new value replaces the old), at most 32. Placement stays the owner's (`axe bot set --node`) |
| `axe node migrate FROM TO --why … --dry-run`, `axe node migrate FROM TO --why … --stop` | `POST /api/nodes/<from>/migrate` (`{"to", "why", "dry_run", "stop", "old_node_stopped"}`) | Moves every bot of `FROM` (not archived) to `TO`, as `axe bot set --node` does for one (fresh sessions, a wake telling each it moved, services follow, tunnels close). First checks each bot's runtimes (primary, backup, rule `use`) on `TO` and its live run (`--stop` stops it), and whether `FROM` is away and may still run its services (`may_still_run` in the plan; `--old-node-stopped` says it does not): one bot that cannot move moves none (409 naming each). `--dry-run` prints the check only (exit 1 when blocked) |
| `axe node logs ID -n N` | `GET /api/nodes/<id>/logs?lines=N` | The node's own process log, relayed from it (the last N lines, default 200, at most 2000; 503 when it is not connected) |
| `axe node rotate-key ID --grace 10m` | `POST /api/nodes/<id>/rotate-key` | A new key (shown once); the old ones work for the grace (default 1 h; `0` revokes them now) |
| `axe node reconcile ID --note …` | `POST /api/nodes/<id>/reconcile` | For a dead node: its claimed tasks are escalated (`runtime`), its runs and bot runs end, and the API tokens of services started there stop working (a service gets a new one when it starts). Its services stay its own: another node starts one only as after any other move off a node that is away. Refused while its lease is held |
| `axe node rm ID --note …` | `DELETE /api/nodes/<id>` | Revokes its keys and pinned identity, ends its link, closes its tunnels and the sealed forms it signed that are still open (`closed_forms`), drops its lease and its samples; another node starts its services only once it stopped them, or after at most 60 s ([which node runs it](../primitives/service.md#which-node-runs-it)); archived bots on it are unbound. Refused while a bot (not archived) lives on it or it holds open runs. `--force` (a dead or compromised host) reconciles its runs, pauses and unbinds its bots (`node:none`, no node runs them) and alerts the owner |

A node's row keeps what it said at its last register (`last_build`,
`last_protocol`, `os`, `arch`), its `labels`, its pinned `pubkey` and
`machine_id`, its `reconnect_epoch` and `removed_at`. `GET /api/nodes` also
gives what its register since the server started said: `build`,
`protocol` and its `host` name (the portal's title for a node whose name is
a generated id; `null` from an older node), and the `sessions` it takes
(`{"tcp": true, "shell": true}`, or `null` from an older node). A joined node is
fenced: a request signed with an epoch below the one held (a cloned VM or
a restored backup) is refused, as is a register from another machine (a
Mac's machine id is `macos:<hardware UUID>`; a Mac pinned by its host name,
which older nodes sent, is moved to that at its next register), and
a second control link while the live one answers a probe is refused (409)
instead of replacing it; each conflict is told to the owner once.

### Speech-to-text models

Each node has its own speech-to-text model, the one its bots' voice messages
are transcribed with: `nodes.stt_model`, unset for the built-in
`sensevoice-small`.
A node reports the models its OS and CPU support on register and with each
admission report (`crates/axe-node/src/stt.rs`), and `GET /api/nodes` and
`GET /api/nodes/<id>` show them as `stt`: `configured` (the setting, `null`
for the default), `active`, `default`, `reported` and `models`, each with
`id`, `label`, `blurb`, `engine`, `accelerator` (`cpu`, `metal`, `ane`),
`size_bytes`, `languages` and `status` (`not_installed`, `downloading` with
`downloaded_bytes` and `total_bytes`, `installed`, `error` with `error`).
The catalog is `MODELS` in `crates/axe-core/src/transcribe.rs`:
`sensevoice-small`, `whisper-small` and `whisper-large-v3-turbo` everywhere
(Linux x86_64 and aarch64, macOS arm64), `apple-speech` on macOS 26 or
later. Nothing is downloaded until a model is picked; a node's first voice
message on a default it has not installed downloads it, shown in `stt` like
any other download.

These routes are operations of the service layer (`stt.*`,
`crates/axe-service/src/stt_ops.rs`; [Service operations](#service-operations)): they take
`node.manage`, are audited (`iam_events`: `node_stt`,
`node_stt_install`, `node_stt_cancel`, `node_stt_rm`) and are the portal's
one per-node setting (its Nodes view; a same-origin portal session may call
them):

| CLI | HTTP | What it does |
|---|---|---|
| `axe stt list --node ID` (`--json`; no `--node`: every node) | `GET /api/nodes`, `/api/nodes/<id>` | Each node's models: `*` marks the active one, with size, accelerator and status (download progress, an error) |
| `axe stt use whisper-small --node ID`, `axe stt use --default --node ID` | `PATCH /api/nodes/<id>/stt` (`{"model": "whisper-small"}`, or `null` for the default) | Sets the node's model: 400 unless the node supports it (what it reported, else the catalog for the OS and CPU it last registered with). Saved while the node is away. A connected node starts downloading a model it has not installed (`install` in the reply); one that was away does on its next report. A cancelled or failed download is not retried until the setting changes or an install is asked for |
| `axe stt install whisper-small --node ID` | `POST /api/nodes/<id>/stt/install` (`{"model": ...}`) | Downloads a model without switching to it (503 when the node is not connected, 501 from a node too old to) |
| `axe stt cancel whisper-small --node ID` | `POST /api/nodes/<id>/stt/cancel` (`{"model": ...}`) | Stops a download; its partial files are removed |
| `axe stt rm whisper-small --node ID` (`--force`) | `DELETE /api/nodes/<id>/stt/<model>` (`?force=1`) | Removes a cached model, and its engine when no other installed model uses it; refused for the active model without `force`, and while it downloads |

`--node` defaults to the only enrolled node. `use` and `install` follow the
node's download until it ends (`--no-wait` returns at once, `--json` prints
progress as JSON lines); Ctrl-C stops watching, not the download.

This machine's own models, for `axe transcribe --model ID` (Axe Desktop's
voice input runs it), need no server: `axe stt list --local`, `axe stt
install ID --local` (`--json`: one progress line a second; Ctrl-C or
SIGTERM stops it and leaves no partial files) and `axe stt rm ID --local`.
The `axe` inside Axe Desktop also lists and installs `parakeet-tdt-0.6b-v2`
(English, Apple silicon with macOS 14 or later), which only Desktop's
[voice input](../guides/desktop.md#5c-voice-input) runs: `axe transcribe` and
nodes do not. In `axe stt list --local --json`, `voice_default` is voice
input's default and `dir` where a model's files go.
They share `~/.cache/axe/stt` with a node on the same machine, so nothing
is downloaded twice.

Telegram's `/stt` (`GET /api/views/stt`) shows each node's model, read
only (`owner_views::stt`).

### Chats, forms, refs and search

`/api/chats` and its sub-routes serve
[axe_chat](../guides/axe-chat.md) (`chat.member`: each call is checked
against the chat's members). A bot's or task
run's `POST /api/bots/<name>/wakes` for any bot but its own (a task run: its
task's owner bot) answers 403 with the `axe chat send <name>` hint and an
`iam_events` `deny` row, before any permission check
([Asking another bot](../guides/axe-chat.md#asking-another-bot)). `POST /api/chats/<id>/messages`
requires `client`, the sending interface (`headless_cli`, `telegram`,
`axe_desktop_app`, ...): missing or empty, it answers 400; an optional
`client_version` carries that client's build version
([Client](../guides/axe-chat.md#client)). `POST /api/forms` takes
`channel`: `chat` (with `chat`, a chat id the caller is a member of, else
403) posts the form's card there as `flags.form`; `tg` (with `bot`) sends
the Telegram prompt ([Forms in chat](../concepts/sealed-forms.md#forms-in-chat)). `GET /api/refs?ids=`
resolves typed refs in one batch, enforcing per-kind IAM before returning metadata
([Refs](../guides/axe-chat.md#refs)). `GET /api/search?q=&kinds=&scope=&limit=&cursor=`
searches bots, tasks, docs, and blobs over a shared metadata-only normalized
substring index (FTS5 trigram for 3+ characters, dedicated short-query path for
1–2 characters including CJK, and contextual recents for empty queries), applying
per-kind IAM before resolution, ranking, and limits.

The route table starts at `route` in `crates/axe-server/src/server.rs`
(with the route files in `crates/axe-server/src/server/`), which hands the
[service operations](#service-operations) to `crates/axe-service`; node operations are in `remote.rs`. Response
shapes are the serialized Rust types, exported to `web/lib/api.ts`. There is
no version prefix. A tunnel's host (`t-<id>{host_sep}D`) is `tunnel_site`
and `crates/axe-server/src/server/tunnel_proxy.rs` (classified per request,
so a kept-alive connection may carry portal and tunnel requests), and the
node dials back for each tunnelled connection at
`GET /api/dispatcher/tunnel/<stream>` with its token (`dial_back` there);
`GET /api/tunnels/<id>` adds `requests`, the tunnel's latest access log lines
(`?limit=`, 20 by default); `GET /api/tunnels` adds `access` (the last day's
request count and latest request) to each, and both add `service` for a
service's tunnel. Each tunnel has `visibility` (`private` or `public`;
`POST /api/tunnels` takes it, default `private`). A service with `--tunnel` carries `tunnel`, `tunnel_id` and,
while tunnels are on, `tunnel_url`, and `tunnel_public: true` when public.

`GET /api/chat/ws?topic=changes` is a WebSocket on the portal with the same
access as `GET /api/stream` (and, from a browser, an `Origin` of the portal
or `[server] cors_origins`): it sends `{"seq":N,"topics":[...]}` — the change
counter and the topics that changed (initially `"topics":[]`, `"*"` for an
unclassified write) — first and then on every committed change. `GET /api/stream`
carries the same `{"seq":N,"topics":[...]}` JSON payload in each `event: change`
frame. Each topic keeps the last 256 deltas; a
client further behind is closed with code `4000` (`resync`): reload, then
reconnect. The server pings every 30 s and closes a socket that sent nothing
for 600 s. `axe_chat_clients`, `axe_chat_topics` and
`axe_chat_resyncs_total` on `/metrics` count them
(`crates/axe-server/src/server/chat_hub.rs`).
`GET /api/chat/ws?after=<msg_id>` (no topic) is the one user-scoped stream
of every chat the caller sees, protocol 2
([axe_chat](../guides/axe-chat.md#live-websocket)); passing `?topics=1`
(capability `chat_ws_topics`, requiring the same `stats.read` access as
`GET /api/stream`) multiplexes `{"type":"topics_changed","seq":N,"topics":[...]}`
frames onto that socket without changing frames for clients that do not opt in.

Node reports change a topic only when they
change something a reader sees: `node` for a node's connection, admission,
versions, live runs, drain or speech models, `services` for a service's
status, `runtimes` for the listed runtimes. A CPU and memory sample changes
`node_samples` alone, so charts refresh without the node list. On the user
stream a client asks for that topic with `?topics=1&node_samples=1`
(capability `node_samples_topic`); without it a sample arrives as `node`. A
service's `reported_at` is the last heartbeat of the node running it
(`service::sync`, `admission::same_view`).

### TCP and shell sessions

`GET /api/tunnels/dial?protocol=tcp|shell` opens a session on a node as a
WebSocket. [`axe tunnel tcp`](../primitives/tunnel.md#ssh-and-other-tcp-ports)
and [`axe shell`](../primitives/tunnel.md#a-shell-on-a-node) use it.

| Parameter | Meaning |
|---|---|
| `protocol` | `tcp` or `shell` |
| `node` | The node's id; may be left out when only one is connected |
| `target` | For `tcp`: `<port>` or `<host>:<port>`, allowed by the node as for a [tunnel](../primitives/tunnel.md#what-a-tunnel-may-reach) |
| `cols`, `rows` | For `shell`: the terminal's size (80 and 24) |
| `owner` | For `shell`: `1` gives the shell an owner token (`AXE_TOKEN`) that ends with it |

Only an API key of the owner opens one (`tunnel.tcp`, `tunnel.shell`, in no
other role), also on a server without sign-in. A bot, a node, a run and a
browser session are refused. Binary frames carry the bytes; text frames carry
JSON control: `{"type":"eof"}` from the client is the end of its bytes, and
the target's answer still comes. To a shell the client sends
`{"type":"resize","cols","rows"}` and `{"type":"signal","signal":"INT"}` (`HUP`,
`INT`, `QUIT`, `TERM`, `KILL`); the shell answers `{"type":"ready"}` and, last,
`{"type":"exit"}` with its `code` or `signal`. A frame is at most 64 KiB.

The token of an `owner` shell does what the owner may, but it gets `403` for
creating or revoking keys, sign-in links and pairing codes, for IAM and bot
access changes, for adding bots and nodes, for a bot's channels and for the
node routes, and it opens no other `owner` shell. What it writes is recorded as
the owner's, with the session `shell:<id>`.

A refusal is a JSON error before the upgrade: `400` a bad request or an
unknown node, `401` no key, `403` not the
owner's or not allowed by the node, `501` a node to upgrade, `502` the node
could not open it, `503` the node is offline or too many sessions (4 per
node, 16 in all). The server ends an open session with
`{"type":"error","code","message"}`: `idle`, `node_lost`, `key_revoked` (at
once when the key that opened it is revoked) or `server_stopped`.

Each session leaves one row in the server's session log and one audit event:
who, which node, when, why it ended and bytes each way, never the content. The
code is `crates/axe-server/src/server/tunnel_sessions.rs`.

## Service operations

The nouns below are served by the service layer (`crates/axe-service`): one
registry of operations (`OPS` in `crates/axe-service/src/lib.rs`), each with
its kind, HTTP route, CLI command, permission, resource scope and class. The
server mounts every route of every operation and hands the call to
`Service::dispatch` (`crates/axe-service/src/host.rs`), which runs any
pre-check (cross-bot wake refusal for `bot.wake`), checks the permission (on
`*`, `bot:<name>` or `wake:<id>`), checks the class (the
[owned-work](#owned-work) gate for `Work`; for `Security` either the
permission is held by no bot role or an explicit `security_check` guards
bot/task-run callers), then runs the operation; the CLI and `axe-telegram`
dispatch migrated operations through the same layer. Binary and streaming
adapters (`POST /api/blobs`, `GET /api/blobs/{sha}`,
`POST /api/bots/{name}/tg/send-file`, `GET /api/bots/{name}/tg/file/{msg}`,
`GET /api/bots/{name}/wakes/{id}/voice`,
`/api/stream`, `/api/chat/ws`) and unauthenticated pairing redemption
(`POST /api/tokens/pairing/redeem`) stay explicit HTTP adapters. A kind fixes
the canonical method: `Read` is `GET`, `Write` is `POST`, `PATCH` or `PUT`,
`Destructive` is `DELETE`. A legacy route is an older alias kept for older
clients and served the same way. Errors from these routes add a `code`
(`bad_request`, `forbidden`, `not_found`, `conflict`, `unavailable`,
`internal`) beside `error`. `crates/axe/tests/service_ops.rs` checks this table, the routes, the
CLI and the registry against each other.

| Operation | Kind | Route | Legacy route | CLI | Permission | Class |
|---|---|---|---|---|---|---|
| `rule.list` | Read | `GET /api/rules` | | `axe rule list` | `stats.read` | |
| `rule.add` | Write | `POST /api/rules` | | `axe rule add` | `rule.rw` | Work |
| `rule.rm` | Destructive | `DELETE /api/rules/{id}` | | `axe rule rm` | `rule.rw` | Work |
| `rule.log` | Read | `GET /api/rules/events` | | `axe rule log` | `stats.read` | |
| `rule.explain` | Read | `GET /api/runtime-config` | | `axe rule explain` | `stats.read` | |
| `repo.list` | Read | `GET /api/repos` | | `axe repo list` | `stats.read` | |
| `repo.show` | Read | `GET /api/repos/{name}` | | `axe repo show` | `stats.read` | |
| `repo.set` | Write | `PUT /api/repos/{name}` | | `axe repo set` | `repo.rw` | Security |
| `repo.rm` | Destructive | `DELETE /api/repos/{name}` | | `axe repo rm` | `repo.rw` | Security |
| `stt.use` | Write | `PATCH /api/nodes/{node}/stt` | | `axe stt use` | `node.manage` | Security |
| `stt.install` | Write | `POST /api/nodes/{node}/stt/install` | | `axe stt install` | `node.manage` | Security |
| `stt.cancel` | Write | `POST /api/nodes/{node}/stt/cancel` | | `axe stt cancel` | `node.manage` | Security |
| `stt.rm` | Destructive | `DELETE /api/nodes/{node}/stt/{model}` | | `axe stt rm` | `node.manage` | Security |
| `task.list` | Read | `GET /api/tasks` | | `axe task list` | `task.rw` | |
| `task.show` | Read | `GET /api/tasks/{id}` | | `axe task show` | `task.rw` | |
| `task.states` | Read | `GET /api/tasks/states` | | | `task.rw` | |
| `task.log` | Read | `GET /api/tasks/{id}/events` | | `axe task log` | `task.rw` | |
| `task.routine` | Read | `GET /api/tasks/{id}/routine` | | | `task.rw` | |
| `task.add` | Write | `POST /api/tasks` | | `axe task add` | `task.rw` | Work |
| `task.set` | Write | `PATCH /api/tasks/{id}` | | `axe task set` | `task.rw` | Work |
| `task.done` | Write | `POST /api/tasks/{id}/done` | | `axe task done` | `task.rw` | Work |
| `task.note` | Write | `POST /api/tasks/{id}/notes` | | `axe task note` | `task.rw` | Work |
| `task.artifact` | Write | `POST /api/tasks/{id}/artifacts` | | `axe task artifact` | `task.rw` | Work |
| `task.classify` | Write | `POST /api/tasks/{id}/classify` | | `axe task classify` | `task.rw` | Work |
| `task.protect` | Write | `POST /api/tasks/{id}/protect` | | `axe task protect` | `task.rw` | Work |
| `task.wait` | Write | `POST /api/tasks/{id}/wait` | | `axe task wait` | `task.rw` | Work |
| `task.escalate` | Write | `POST /api/tasks/{id}/escalate` | | `axe task escalate` | `task.rw` | Work |
| `task.deps` | Write | `POST /api/tasks/{id}/deps` | | `axe task deps` | `task.rw` | Work |
| `task.approve` | Write | `POST /api/tasks/{id}/approve` | | `axe task approve` | `task.rw` | Work |
| `task.abort` | Write | `POST /api/tasks/{id}/abort` | | `axe task abort` | `task.rw` | Work |
| `goal.list` | Read | `GET /api/goals` | | `axe goal list` | `goal.rw` | |
| `goal.show` | Read | `GET /api/goals/{name}` | | `axe goal show` | `goal.rw` | |
| `goal.log` | Read | `GET /api/goals/{name}/events` | | `axe goal log` | `goal.rw` | |
| `goal.add` | Write | `POST /api/goals` | | `axe goal add` | `goal.rw` | Work |
| `goal.set` | Write | `PATCH /api/goals/{name}` | | `axe goal set` | `goal.rw` | Work |
| `goal.activate` | Write | `POST /api/goals/{name}/activate` | | `axe goal activate` | `goal.rw` | Work |
| `goal.pause` | Write | `POST /api/goals/{name}/pause` | | `axe goal pause` | `goal.rw` | Work |
| `goal.resume` | Write | `POST /api/goals/{name}/resume` | | `axe goal resume` | `goal.rw` | Work |
| `goal.done` | Write | `POST /api/goals/{name}/done` | | `axe goal done` | `goal.rw` | Work |
| `goal.rm` | Destructive | `DELETE /api/goals/{name}` | | `axe goal rm` | `goal.rw` | Work |
| `goal.join` | Write | `POST /api/goals/{name}/join` | | `axe goal join` | `goal.rw` | Work |
| `goal.leave` | Write | `POST /api/goals/{name}/leave` | | `axe goal leave` | `goal.rw` | Work |
| `goal.rename` | Write | `POST /api/goals/{name}/rename` | | `axe goal rename` | `goal.rw` | Work |
| `goal.record` | Write | `POST /api/goals/{name}/events` | | `axe goal record` | `goal.rw` | Work |
| `routine.list` | Read | `GET /api/routines` | | `axe routine list` | `routine.rw` | |
| `routine.show` | Read | `GET /api/routines/{id}` | | `axe routine show` | `routine.rw` | |
| `routine.tasks` | Read | `GET /api/routines/{id}/tasks` | | `axe routine tasks` | `routine.rw` | |
| `routine.log` | Read | `GET /api/routines/{id}/events` | | `axe routine log` | `routine.rw` | |
| `routine.add` | Write | `POST /api/routines` | | `axe routine add` | `routine.rw` | Work |
| `routine.set` | Write | `PUT /api/routines/{id}` | | `axe routine set` | `routine.rw` | Work |
| `routine.pause` | Write | `POST /api/routines/{id}/pause` | | `axe routine pause` | `routine.rw` | Work |
| `routine.resume` | Write | `POST /api/routines/{id}/resume` | | `axe routine resume` | `routine.rw` | Work |
| `routine.trigger` | Write | `POST /api/routines/{id}/trigger` | | `axe routine trigger` | `routine.rw` | Work |
| `routine.rm` | Destructive | `DELETE /api/routines/{id}` | | `axe routine rm` | `routine.rw` | Work |
| `chat.empty` | Read | `GET /api/chats/empty-threads` | | `axe chat prune` | `iam.admin` | |
| `chat.prune` | Destructive | `DELETE /api/chats/empty-threads` | | `axe chat prune --apply` | `iam.admin` | Security |
| `rc.list` | Read | `GET /api/rc/clients` | | `axe rc list` | `rc.read` | |
| `rc.show` | Read | `GET /api/rc/clients/{client}` | | `axe rc show` | `rc.read` | |
| `rc.set` | Write | `PATCH /api/rc/clients/{client}/state` | | `axe rc set` | `rc.drive` | Collaboration |
| `rc.do` | Write | `POST /api/rc/clients/{client}/actions/{action}` | | `axe rc do` | `rc.drive` | Collaboration |
| `rc.run` | Write | `POST /api/rc/clients/{client}/run` | | `axe rc run` | `rc.drive` | Collaboration |
| `rc.ask` | Write | `POST /api/rc/clients/{client}/ask` | | `axe rc ask` | `rc.drive` | Collaboration |
| `rc.end` | Write | `POST /api/rc/clients/{client}/lease/end` | | `axe rc end` | `rc.read` | Collaboration |
| `doc.list` | Read | `GET /api/docs` | | `axe doc list` | `doc.rw` | |
| `doc.show` | Read | `GET /api/docs/file` | | `axe doc show` | `doc.rw` | |
| `doc.log` | Read | `GET /api/docs/log` | | `axe doc log` | `doc.rw` | |
| `doc.diff` | Read | `GET /api/docs/diff` | | `axe doc diff` | `doc.rw` | |
| `doc.attachments` | Read | `GET /api/docs/attachments` | | | `doc.rw` | |
| `doc.set` | Write | `POST /api/docs` | | `axe doc set` | `doc.rw` | Collaboration |
| `doc.attach` | Write | `POST /api/docs/attach` | | `axe doc attach` | `doc.rw` | Collaboration |
| `doc.detach` | Write | `POST /api/docs/detach` | | `axe doc detach` | `doc.rw` | Collaboration |
| `doc.rm` | Destructive | `DELETE /api/docs/{path}` | | `axe doc rm` | `doc.rw` | Collaboration |
| `doc.comments` | Read | `GET /api/docs/comments` | | | `doc.rw` | |
| `doc.comment_show` | Read | `GET /api/docs/comments/{id}` | | | `doc.rw` | |
| `doc.comment_add` | Write | `POST /api/docs/comments` | | | `doc.rw` | Collaboration |
| `doc.comment_reply` | Write | `POST /api/docs/comments/{id}/reply` | | | `doc.rw` | Collaboration |
| `doc.comment_resolve` | Write | `POST /api/docs/comments/{id}/resolve` | | | `doc.rw` | Collaboration |
| `doc.comment_reopen` | Write | `POST /api/docs/comments/{id}/reopen` | | | `doc.rw` | Collaboration |
| `doc.comment_rm` | Destructive | `DELETE /api/docs/comments/{id}` | | | `doc.rw` | Collaboration |
| `blob.list` | Read | `GET /api/blobs` | | `axe blob list` | `blob.rw` | |
| `blob.resolve` | Read | `GET /api/blobs/resolve` | | | `blob.rw` | |
| `blob.link` | Write | `POST /api/blobs/{sha}/link` | | `axe blob link` | `blob.rw` | Collaboration |
| `service.list` | Read | `GET /api/services` | `GET /api/bots/{bot}/services` | `axe service list` | `service.manage` | |
| `service.show` | Read | `GET /api/services/{name}` | | `axe service show` | `service.manage` | |
| `service.set` | Write | `PUT /api/services/{name}` | | `axe service set` | `service.manage` | Work |
| `service.start` | Write | `POST /api/services/{name}/start` | | `axe service start` | `service.manage` | Work |
| `service.stop` | Write | `POST /api/services/{name}/stop` | | `axe service stop` | `service.manage` | Work |
| `service.rm` | Destructive | `DELETE /api/services/{name}` | | `axe service rm` | `service.manage` | Work |
| `service.log` | Read | `GET /api/services/{name}/logs` | | `axe service log` | `service.manage` | |
| `tunnel.list` | Read | `GET /api/tunnels` | | `axe tunnel list` | `tunnel.rw` | |
| `tunnel.show` | Read | `GET /api/tunnels/{id}` | | `axe tunnel show` | `tunnel.rw` | |
| `tunnel.add` | Write | `POST /api/tunnels` | | `axe tunnel add` | `tunnel.rw` | Work |
| `tunnel.extend` | Write | `POST /api/tunnels/{id}/extend` | | `axe tunnel extend` | `tunnel.rw` | Work |
| `tunnel.rm` | Destructive | `DELETE /api/tunnels/{id}` | | `axe tunnel rm` | `tunnel.rw` | Work |
| `chat.list` | Read | `GET /api/chats` | | `axe chat list` | `chat.member` | |
| `chat.new` | Write | `POST /api/chats` | | `axe chat new` | `chat.member` | Collaboration |
| `chat.pair` | Write | `POST /api/chats/pair` | | | `chat.member` | Collaboration |
| `chat.show` | Read | `GET /api/chats/{id}` | | `axe chat show` | `chat.member` | |
| `chat.set` | Write | `PATCH /api/chats/{id}` | | `axe chat set` | `chat.member` | Collaboration |
| `chat.log` | Read | `GET /api/chats/{id}/messages` | | `axe chat log` | `chat.member` | |
| `chat.find` | Read | `GET /api/chats/{id}/find` | | | `chat.member` | |
| `chat.message` | Read | `GET /api/chats/{id}/messages/{msg}` | | | `chat.member` | |
| `chat.send` | Write | `POST /api/chats/{id}/messages` | | `axe chat send` | `chat.member` | Collaboration |
| `chat.thread` | Write | `POST /api/chats/{id}/messages/{msg}/thread` | | | `chat.member` | Collaboration |
| `chat.thread_start` | Write | `POST /api/chats/{id}/threads` | | | `chat.member` | Collaboration |
| `chat.press` | Write | `POST /api/chats/{id}/messages/{msg}/press` | | | `chat.member` | Collaboration |
| `chat.edit` | Write | `PATCH /api/chats/{id}/messages/{msg}` | | `axe chat edit` | `chat.member` | Collaboration |
| `chat.read` | Write | `POST /api/chats/{id}/read` | | | `chat.member` | Collaboration |
| `chat.members` | Read | `GET /api/chats/{id}/members` | | `axe chat members` | `chat.member` | |
| `chat.member_add` | Write | `POST /api/chats/{id}/members` | | | `chat.member` | Collaboration |
| `chat.member_rm` | Destructive | `DELETE /api/chats/{id}/members/{member}` | | | `chat.member` | Collaboration |
| `admission.show` | Read | `GET /api/admission` | | `axe admission show` | `stats.read` | |
| `admission.hold` | Write | `POST /api/admission/hold` | | `axe admission hold` | `admission.manage` | Security |
| `admission.release` | Destructive | `DELETE /api/admission/hold` | | `axe admission release` | `admission.manage` | Security |
| `admission.lapsed` | Write | `POST /api/admission/lapsed` | | | `dispatcher.report` | Security |
| `ask.list` | Read | `GET /api/asks` | | `axe ask list` | `ask.rw` | |
| `ask.stats` | Read | `GET /api/asks/stats` | | `axe ask stats` | `ask.rw` | |
| `ask.retro` | Read | `GET /api/asks/retro` | | `axe ask retro` | `ask.rw` | |
| `ask.show` | Read | `GET /api/asks/{id}` | | | `ask.rw` | |
| `ask.rate` | Write | `POST /api/asks/{id}/rate` | | `axe ask rate` | `ask.rw` | Collaboration |
| `ask.rec` | Write | `POST /api/asks/{id}/rec` | | `axe ask rec` | `ask.rw` | Collaboration |
| `ask.recs` | Write | `POST /api/asks/recs` | | | `ask.rw` | Collaboration |
| `ask.accept` | Write | `POST /api/asks/accept` | | `axe ask accept` | `ask.rw` | Collaboration |
| `form.list` | Read | `GET /api/forms` | | `axe form list` | `form.rw` | |
| `form.show` | Read | `GET /api/forms/{id}` | | `axe form show` | `form.rw` | |
| `form.ask` | Write | `POST /api/forms` | | `axe form ask` | `form.rw` | Security |
| `form.submit` | Write | `POST /api/forms/{id}/submit` | | `axe form submit` | `form.rw` | Collaboration |
| `iam.list` | Read | `GET /api/iam/bindings` | | `axe iam list` | `iam.admin` | |
| `iam.grant` | Write | `POST /api/iam/bindings` | | `axe iam grant` | `iam.admin` | Security |
| `iam.revoke` | Destructive | `DELETE /api/iam/bindings` | | `axe iam revoke` | `iam.admin` | Security |
| `iam.audit_wakes` | Read | `GET /api/iam/audit-wakes` | | | `iam.admin` | |
| `token.list` | Read | `GET /api/tokens` | | `axe token list` | `iam.admin` | |
| `token.create` | Write | `POST /api/tokens` | | `axe token create` | `iam.admin` | Security |
| `token.pair` | Write | `POST /api/tokens/pairing` | | `axe token pair` | `iam.admin` | Security |
| `token.revoke` | Destructive | `DELETE /api/tokens/{id}` | | `axe token revoke` | `iam.admin` | Security |
| `web.login-link` | Write | `POST /api/login-links` | | `axe web login-link` | `login_link.create` | Security |
| `bot.access` | Read | `GET /api/bots/{name}/access` | | `axe bot access` | `bot.read` | |
| `bot.access_allow` | Write | `POST /api/bots/{name}/access` | | | `iam.admin` | Security |
| `bot.access_deny` | Destructive | `DELETE /api/bots/{name}/access` | | | `iam.admin` | Security |
| `bot.list` | Read | `GET /api/bots` | | `axe bot list` | `bot.read` | |
| `bot.add` | Write | `POST /api/bots` | | `axe bot add` | `iam.admin` | Security |
| `bot.show` | Read | `GET /api/bots/{name}` | | `axe bot show` | `bot.read` | |
| `bot.set` | Write | `PATCH /api/bots/{name}` | | `axe bot set` | `bot.self` | Work |
| `bot.notes_append` | Write | `POST /api/bots/{name}/notes/append` | | | `bot.self` | Work |
| `bot.notes_archive` | Write | `POST /api/bots/{name}/notes/archive` | | | `bot.self` | Work |
| `bot.contexts` | Read | `GET /api/bots/{name}/contexts` | | `axe bot contexts` | `bot.read` | |
| `bot.log` | Read | `GET /api/bots/{name}/events` | | `axe bot log` | `bot.read` | |
| `bot.activity` | Read | `GET /api/bots/{name}/activity` | | | `bot.read` | |
| `bot.rename` | Write | `POST /api/bots/{name}/rename` | | `axe bot rename` | `bot.self` | Work |
| `bot.archive` | Write | `POST /api/bots/{name}/archive` | | `axe bot archive` | `bot.self` | Work |
| `bot.unarchive` | Write | `POST /api/bots/{name}/unarchive` | | `axe bot unarchive` | `bot.self` | Work |
| `bot.pause` | Write | `POST /api/bots/{name}/pause` | | `axe bot pause` | `bot.self` | Work |
| `bot.resume` | Write | `POST /api/bots/{name}/resume` | | `axe bot resume` | `bot.self` | Work |
| `bot.stop` | Write | `POST /api/bots/{name}/stop` | | `axe bot stop` | `bot.self` | Work |
| `bot.reset` | Write | `POST /api/bots/{name}/reset` | | `axe bot reset` | `bot.self` | Work |
| `bot.inbox` | Write | `POST /api/bots/{name}/inbox` | | `axe bot inbox` | `bot.self` | Work |
| `bot.wakes` | Read | `GET /api/bots/{name}/wakes` | | | `bot.read` | |
| `bot.wake` | Write | `POST /api/bots/{name}/wakes` | | `axe bot wake` | `bot.reach` | Collaboration |
| `bot.wake_set` | Write | `PATCH /api/bot-wakes/{id}` | | | `bot.self` | Work |
| `bot.wake_rm` | Destructive | `DELETE /api/bot-wakes/{id}` | | | `bot.self` | Work |
| `bot.runs` | Read | `GET /api/bot-runs` | | | `bot.read` | |
| `bot.run_show` | Read | `GET /api/bot-runs/{id}` | | | `bot.read` | |
| `bot.run_log` | Read | `GET /api/bot-runs/{id}/log` | | | `bot.read` | |
| `bot.run_meta` | Read | `GET /api/bot-runs/{id}/meta` | | | `bot.read` | |
| `bot.schedules` | Read | `GET /api/bots/{name}/schedules` | | | `bot.read` | |
| `bot.schedule_add` | Write | `POST /api/bots/{name}/schedules` | | | `bot.self` | Work |
| `bot.schedule_set` | Write | `PATCH /api/bots/{name}/schedules/{sched}` | | | `bot.self` | Work |
| `bot.schedule_pause` | Write | `POST /api/bots/{name}/schedules/{sched}/pause` | | | `bot.self` | Work |
| `bot.schedule_resume` | Write | `POST /api/bots/{name}/schedules/{sched}/resume` | | | `bot.self` | Work |
| `bot.schedule_rm` | Destructive | `DELETE /api/bots/{name}/schedules/{sched}` | | | `bot.self` | Work |
| `bot.subscriptions` | Read | `GET /api/bots/{name}/subscriptions` | | | `bot.read` | |
| `bot.subscribe` | Write | `POST /api/bots/{name}/subscriptions` | | `axe bot subscribe` | `bot.self` | Work |
| `bot.unsubscribe` | Destructive | `DELETE /api/bots/{name}/subscriptions` | | `axe bot unsubscribe` | `bot.self` | Work |
| `bot.board` | Read | `GET /api/bots/{name}/board` | | | `bot.read` | |
| `bot.board_items` | Read | `GET /api/bots/{name}/board/items` | | | `bot.read` | |
| `bot.board_add` | Write | `POST /api/bots/{name}/board/items` | | | `bot.self` | Work |
| `bot.board_set` | Write | `PATCH /api/bots/{name}/board/items/{id}` | | | `bot.self` | Work |
| `bot.board_done` | Write | `POST /api/bots/{name}/board/items/{id}/done` | | | `bot.self` | Work |
| `bot.board_reopen` | Write | `POST /api/bots/{name}/board/items/{id}/reopen` | | | `bot.self` | Work |
| `bot.board_drop` | Destructive | `DELETE /api/bots/{name}/board/items/{id}` | | | `bot.self` | Work |
| `bot.board_park` | Write | `POST /api/bots/{name}/board/park` | | | `bot.self` | Work |
| `bot.board_views` | Read | `GET /api/bots/{name}/board/views` | | | `bot.read` | |
| `bot.board_view_set` | Write | `PUT /api/bots/{name}/board/views/{channel}/{chat}` | | | `bot.self` | Work |
| `bot.channels` | Read | `GET /api/channels` | | | `bot.read` | |
| `bot.channel_list` | Read | `GET /api/bots/{name}/channels` | | | `bot.read` | |
| `bot.channel_events` | Read | `GET /api/bots/{name}/channels/{kind}/events` | | | `bot.read` | |
| `bot.channel_connect` | Write | `PUT /api/bots/{name}/channels/{kind}` | | | `bot.self` | Security |
| `bot.channel_set` | Write | `PATCH /api/bots/{name}/channels/{kind}` | | | `bot.self` | Security |
| `bot.channel_pair` | Write | `POST /api/bots/{name}/channels/{kind}/pair` | | | `bot.self` | Security |
| `bot.channel_rm` | Destructive | `DELETE /api/bots/{name}/channels/{kind}` | | | `bot.self` | Security |
| `bot.tg_history` | Read | `GET /api/bots/{name}/tg/history` | | | `bot.self` | |
| `bot.tg_send` | Write | `POST /api/bots/{name}/tg/send` | | | `bot.self` | Work |
| `bot.tg_send_sealed` | Write | `POST /api/bots/{name}/tg/send-sealed` | | | `bot.self` | Work |
| `bot.tg_edit` | Write | `POST /api/bots/{name}/tg/edit` | | | `bot.self` | Work |
| `bot.tg_retro` | Write | `POST /api/bots/{name}/tg/retro` | | | `bot.self` | Work |
| `bot.tg_pin` | Write | `POST /api/bots/{name}/tg/pin` | | | `bot.self` | Work |
| `bot.tg_unpin` | Write | `POST /api/bots/{name}/tg/unpin` | | | `bot.self` | Work |
| `bot.tg_react` | Write | `POST /api/bots/{name}/tg/react` | | | `bot.self` | Work |
| `bot.tg_delete` | Write | `POST /api/bots/{name}/tg/delete` | | | `bot.self` | Work |
| `bot.tg_typing` | Write | `POST /api/bots/{name}/tg/typing` | | | `bot.self` | Work |
| `node.list` | Read | `GET /api/nodes` | | `axe node list` | `stats.read` | |
| `node.show` | Read | `GET /api/nodes/{name}` | | `axe node show` | `stats.read` | |
| `node.add` | Write | `POST /api/nodes` | | `axe node add` | `node.manage` | Security |
| `node.code` | Write | `POST /api/nodes/join-codes` | | `axe node code` | `node.manage` | Security |
| `node.logs` | Read | `GET /api/nodes/{name}/logs` | | `axe node logs` | `stats.read` | |
| `node.drain` | Write | `POST /api/nodes/{name}/drain` | | `axe node drain` | `node.manage` | Security |
| `node.undrain` | Write | `POST /api/nodes/{name}/undrain` | | `axe node undrain` | `node.manage` | Security |
| `node.set` | Write | `PATCH /api/nodes/{name}` | | `axe node set` | `node.manage` | Security |
| `node.migrate` | Write | `POST /api/nodes/{name}/migrate` | | `axe node migrate` | `node.manage` | Security |
| `node.rotate-key` | Write | `POST /api/nodes/{name}/rotate-key` | | `axe node rotate-key` | `node.manage` | Security |
| `node.reconcile` | Write | `POST /api/nodes/{name}/reconcile` | | `axe node reconcile` | `node.manage` | Security |
| `node.rm` | Destructive | `DELETE /api/nodes/{name}` | | `axe node rm` | `node.manage` | Security |
| `node.current` | Read | `GET /api/node` | | | `stats.read` | |
| `node.identity` | Read | `GET /api/node/identity` | | | `stats.read` | |
| `node.metrics` | Read | `GET /api/node/metrics` | | | `stats.read` | |
| `node.tunnels` | Read | `GET /api/node/tunnels` | | | `tunnel.rw` | |
| `runtimes.list` | Read | `GET /api/runtimes` | | `axe runtimes list` | `stats.read` | |
| `runtimes.add` | Write | `POST /api/runtimes` | | `axe runtimes add` | `runtime.manage` | Security |
| `runtimes.login` | Write | `POST /api/runtimes/{name}/login` | | `axe runtimes login` | `runtime.manage` | Security |
| `runtimes.check` | Write | `POST /api/runtimes/{name}/check` | | | `runtime.manage` | Security |
| `runtimes.name` | Write | `POST /api/runtimes/{name}/name` | | `axe runtimes name` | `runtime.manage` | Security |
| `runtimes.retry` | Write | `POST /api/runtimes/{name}/retry` | | `axe runtimes retry` | `runtime.manage` | Security |
| `runtimes.install` | Write | `POST /api/runtimes/{name}/install` | | `axe runtimes install` | `runtime.manage` | Security |
| `runtimes.upgrade` | Write | `POST /api/runtimes/upgrade` | | `axe runtimes upgrade` | `runtime.manage` | Security |
| `runtimes.rm` | Destructive | `DELETE /api/runtimes/{name}` | | `axe runtimes rm` | `runtime.manage` | Security |
| `subscription.list` | Read | `GET /api/subscriptions` | | | `bot.read` | |
| `subscription.add` | Write | `POST /api/subscriptions` | | | `bot.self` | Work |
| `subscription.rm` | Destructive | `DELETE /api/subscriptions` | `POST /api/subscriptions/remove` | | `bot.self` | Work |
| `notification.list` | Read | `GET /api/notifications` | | | `bot.read` | |
| `notification.show` | Read | `GET /api/notifications/{id}` | | | `bot.read` | |
| `notification.read` | Write | `POST /api/notifications/read` | | | `bot.self` | Work |
| `notification.read_one` | Write | `POST /api/notifications/{id}/read` | | | `bot.self` | Work |
| `notification.sinks` | Read | `GET /api/notification-sinks` | | | `bot.read` | |
| `notification.sink_set` | Write | `POST /api/notification-sinks` | | | `bot.self` | Work |
| `inbox.list` | Read | `GET /api/inbox` | | `axe inbox list` | `bot.read` | |
| `inbox.show` | Read | `GET /api/inbox/events` | | `axe inbox show` | `bot.read` | |
| `inbox.read` | Write | `POST /api/inbox/read` | | `axe inbox read` | `bot.self` | Work |
| `inbox.unread` | Write | `POST /api/inbox/unread` | | `axe inbox unread` | `bot.self` | Work |
| `inbox.archive` | Write | `POST /api/inbox/archive` | | `axe inbox archive` | `bot.self` | Work |
| `inbox.unarchive` | Write | `POST /api/inbox/unarchive` | | `axe inbox unarchive` | `bot.self` | Work |
| `setup.show` | Read | `GET /api/setup` | | | `stats.read` | |
| `setup.dismiss` | Write | `POST /api/setup/dismissals` | | | `setup.rw` | Security |
| `setup.undismiss` | Destructive | `DELETE /api/setup/dismissals/{id}` | | | `setup.rw` | Security |
| `owner.identities` | Read | `GET /api/owner/identities` | | | `owner.identity` | |
| `owner.identity_rm` | Destructive | `DELETE /api/owner/identities/{kind}` | | | `owner.identity` | Security |
| `pin.list` | Read | `GET /api/pins` | | `axe pin list` | `stats.read` | |
| `pin.add` | Write | `POST /api/pins` | | `axe pin add` | `pin.rw` | Security |
| `pin.set` | Write | `PATCH /api/pins/{item}` | | `axe pin set` | `pin.rw` | Security |
| `pin.rm` | Destructive | `DELETE /api/pins/{item}` | | `axe pin rm` | `pin.rw` | Security |
| `label.rename` | Write | `POST /api/labels/{name}/rename` | | `axe label rename` | `label.rename` | Collaboration |
| `run.list` | Read | `GET /api/runs` | | | `task.rw` | |
| `run.log` | Read | `GET /api/runs/{id}/log` | | | `task.rw` | |
| `run.meta` | Read | `GET /api/runs/{id}/meta` | | | `task.rw` | |
| `session.list` | Read | `GET /api/sessions` | | | `task.rw` | |
| `session.show` | Read | `GET /api/sessions/{id}` | | | `task.rw` | |
| `stats.history` | Read | `GET /api/stats/history` | | | `stats.read` | |
| `stats.cost` | Read | `GET /api/stats/cost` | | | `stats.read` | |
| `stats.attention` | Read | `GET /api/stats/attention` | | | `stats.read` | |
| `stats.flow` | Read | `GET /api/stats/flow` | | | `stats.read` | |
| `usage.catalog` | Read | `GET /api/usage/catalog` | | | `stats.read` | |
| `usage.ingest` | Write | `POST /api/usage/ingest` | | | `usage.rw` | Collaboration |
| `meta.view` | Read | `GET /api/views/{view}` | | | `stats.read` | |
| `meta.refs` | Read | `GET /api/refs` | | | `chat.member` | |
| `meta.search` | Read | `GET /api/search` | | | `chat.member` | |
| `meta.config` | Read | `GET /api/config` | | | `stats.read` | |
| `meta.version` | Read | `GET /api/version` | | | `meta.read` | |
| `meta.ops` | Read | `GET /api/meta/ops` | | | `meta.read` | |
| `meta.routing` | Read | `GET /api/routing` | | | `stats.read` | |
| `store.stats` | Read | `GET /api/store/stats` | | | `doc.rw` | |
| `telemetry.max` | Read | `GET /api/telemetry` | | | `task.rw` | |

`rule.add` takes `{"rule": {"match", "use", "priority"}}`. Both `rule.add` and
`rule.rm` accept an optional top-level `why` for the event body. `rule.log` takes
`?before=<event id>` (100 per page, newest first); `rule.explain` takes
`?task=<id>` or `?bot=<name>`, the latter with an optional
`&channel=axe_chat|telegram|background` or `&context=<key>` for its runs there
(the reply then has `channel`, and `context`; without either, `channel_rules`
names the `channel=` rules left out). A rule's `match` takes `workload`, `repo`,
`goal`, `label`, `bot`, `owner` and `channel`; `repo.set` takes `{"url", "default_branch"}`.
Each write returns the rule or repo it wrote or removed.

The task, goal and routine bodies are the typed requests in
`axe_service::ops::{task,goal,routine}` (`crates/axe-service/src/task_ops.rs`,
`goal_ops.rs`, `routine_ops.rs`), which the CLI sends. `task.done` takes
`{"note"}` and does what `PATCH /api/tasks/{id}` with `{"state": "done",
"note"}` does; both return `{"changed", "task"}`. `task.add` answers 201
with `{"id", "task"}`, `task.note` and `task.artifact` 201 with `{"task"}`,
`task.abort` 200 once the run's end is confirmed, else 202. A goal's state
changes, `goal.rm` included, take `{"why", "owner_ref"}` and return the
goal; `goal.join` and `goal.leave` add `bot`. `routine.rm` archives the
routine (it creates no more tasks, its history stays) and returns it;
`chat.empty` and `chat.prune` return `{"threads"}`: the threads nobody
wrote in (no message, no bot context), which `chat.prune` deleted;
`routine.tasks` and `routine.log` page with `?before=`. `task.log` takes
`?after=<event id>` and returns only the later events; a server from before
v0.18 ignores it and returns the whole log, so filter by `id` as well. A node credential
may not call `task.approve` (403); the owned-work gate covers every task,
goal, routine, service and tunnel write. The `rc` operations relay to a
client: [Remote control](#remote-control).

The doc, blob, service and tunnel bodies are the typed requests in
`axe_service::ops::{doc,blob,service,tunnel}`
(`crates/axe-service/src/{doc,blob,service,tunnel}_ops.rs`). `doc.rm` is
`DELETE /api/docs/{path}` (with percent-encoded `/` in nested paths, and
`?detach=1` or `{"detach": true}`). `doc.comment_rm` is `DELETE /api/docs/comments/{id}`
(`?reply=` or `{"reply"}`);
only the comment's author or the owner may remove it. Binary blob upload
(`POST /api/blobs`) and download (`GET /api/blobs/{sha}`) stay streamed over
HTTP, while `blob.list`, `blob.resolve` and `blob.link` (201) run through the
service layer. `tunnel.*` ops answer 404 when tunnels
are off on the server.

The node, runtime, subscription, notification, setup, owner-identity, label,
run, session, stats, usage and metadata operations also live in `axe-service`
(`crates/axe-service/src/{node,runtime,notify,setup,owner,label,run,meta}_ops.rs`).
Writes to subscriptions, notifications
and notification sinks are `Class::Work` (`Work::Principal`), so a bot or task
run may change only its own unless granted `bot.control`. Only explicit
transport adapters stay outside `axe-service`: probes (`/healthz`, `/metrics`),
browser session cookies (`/api/session`, `/api/session-end`), SSE/WebSocket
streams (`/api/stream`, `/api/chat/ws`, `/api/rc/clients/{client}/watch`),
unauthenticated credential exchanges (`POST /api/tokens/pairing/redeem`,
`POST /api/nodes/join`), binary transfers (`/api/blobs`,
`/api/bots/{name}/tg/send-file`, `/api/bots/{name}/tg/file/{id}`,
`/api/bots/{name}/wakes/{id}/voice`, `/api/backup`) and the internal
node/dispatcher protocol (`/api/dispatcher*`, and `POST /api/telemetry`, where
a node or Axe (macOS) hands over [telemetry](../../../telemetry/README.md) to
pass on).

`GET /api/telemetry` answers `{"max": "off"|"basic"|"usage"}`, the server's
`[telemetry] send` (`off` too when its log is off), and with `?activity=1` also
`activity`: the last hour of its activity log, for a problem report; absent when
the log is off.

## Pins

The widgets and docs you pin for the phone app: one list per server, the same
on every phone and tablet. A new list holds Pulse. Once you unpin everything it
stays empty. Only the owner changes it; bots and task runs may read it.

```sh
axe pin list                                      # in order, with sizes
axe pin add doc:notes/plan.md                     # small, at the end
axe pin add widget:sales --size wide --before widget:axe.pulse
axe pin set widget:axe.pulse --size large --last
axe pin rm doc:notes/plan.md
```

`GET /api/pins` and every change answer the whole list, in order:

```json
{"pins": [{"item": "widget:axe.pulse", "size": "wide"}]}
```

| Field | Value |
|---|---|
| `item` | `widget:axe.<name>` (built in), `widget:<id>` (from the store) or `doc:<path>` |
| `size` | `small` (a third of a row), `wide` (a row) or `large` (a row, twice as tall) |
| `before` | in a change: the pin to go before; `null` puts it last |

- `POST /api/pins` takes `{"item", "size", "before"}` and answers 201. Without
  `size` the pin is small, without `before` it is last.
- `PATCH /api/pins/{item}` takes `size`, `before` or both; what you leave out
  stays. `DELETE /api/pins/{item}` unpins. In the path, percent-encode the item
  (`doc%3Anotes%2Fplan.md`).
- Each change is about one pin, so two devices that change the list at the same
  time both keep their change.
- An unknown size or a malformed item is a 400, a pin that is not in the list a
  404. An item that is already pinned, a 51st pin and a `before` that is not
  pinned are a 409: read the list again.
- The server does not check that an item exists. A pin of a removed widget or
  doc stays until you unpin it.
- A change announces the topic `pins` on `/api/stream` and on
  `/api/chat/ws?topics=1`.

## Remote control

The `rc` operations read and change a connected client's own UI (Axe
Desktop: [Remote control](../guides/desktop.md#5e-remote-control)). The server
is a relay: it authenticates the caller, keeps an in-memory list of the
connected clients, sends each call to one of them and returns its answer.
The client owns the rest: what it supports, the schemas, validation, and
who may change what. Nothing is written to the database, and a server
restart forgets the list until the clients reconnect.

- `{client}` is a client's id or name from `rc.list`; `-` is the only
  connected client (several: `rc_ambiguous`).
- `rc.list` returns `{"clients": [{"client_id", "kind", "name", "profile",
  "app_version", "rc", "enabled", "features", "connected_at", "active_at"}]}`;
  `features` are the verbs it answers beyond the first ones (`run`, `ask`, `brief`).
- `rc.show` (`?paths=a,b`, `?reason=`, each a path, action or prefix) returns the
  client's `{"client", "schema_rev", "rev", "manifest", "state"}`; each manifest
  entry has `name`, `action` (true for an action), `kind` (`read`, `write`
  or `destructive`), `scope` (`view`, `settings` or `data`), `private`
  (owner-only read), `summary` and a JSON Schema `schema`.
- `rc.set` takes `{"state": {"<path>": value}, "if_rev"?: N, "reason"?: "..."}`
  (a merge of desired values) and returns the client's `{"state", "changed", "rev"}`.
- `rc.do` takes `{"args": {...}, "if_rev"?: N, "reason"?: "..."}` and returns
  what the action returns, with `changed` when it changed the window.
- `rc.run` takes `{"steps": [...], "reason"?: "..."}`, 1 to 20 steps of
  `{"set": {"<path>": value}}`, `{"do": "<action>", "args"?: {...}}`,
  `{"show": ["<path>"]}` or `{"wait": "<pane id>", "timeout_ms"?: N}`
  (default 5000, at most 20000), run in order. A string value `"@N.field"` is
  that field of step N's result. It returns `{"done", "of", "steps": [{"step",
  "what", "result"}], "rev"}`. When a step fails the reply is still 200, with
  `failed`: `{"step", "what", "status", "code", "message", ...}`; the steps
  before it stay done. A list the client refuses before step 1 is a 4xx, and
  nothing was changed. `?timeout_ms=` covers all steps together (default
  15000, at most 30000).
- `rc.ask` takes `{"question", "buttons"?: [{"id", "label", "steps"?}],
  "text"?: {"placeholder"?}, "at"?, "reason"?}`: at most 240 characters, up to
  four buttons, a text field, or both. `steps` are those of `rc.run`, checked
  before the question shows and run by the client when the button is pressed.
  `at` is a target of `ui.highlight`; without it the question is in a corner.
  It waits `?timeout_ms=` (default and at most 60000) after consent and returns
  one of:
  - `{"answer": {"button"?, "label"?, "text"?}}`, with `steps` (what `rc.run`
    returns, `failed` included) when the button had some.
  - `{"answer": null, "dismissed": true}`: the owner closed it.
  - `{"answer": null, "moved": {"chat", "message"}}`: nobody answered a bot, or
    the client went away. The question is now a message of the bot with the
    same buttons; a press there wakes the bot and runs no steps. Any other
    caller gets `{"answer": null, "timed_out": true}`.
  - `{"answer": {...}, "steps_unknown": true}`: the owner pressed a button with
    steps, and the client went away before it said what they did. The question
    does not move to the chat. `axe rc ask` exits 1; look with `rc.show` before
    you do the steps again.
- Answers of `rc.show`, `rc.set`, `rc.do`, `rc.run` and `rc.ask` have `window`, the
  window after the call: `{"chat": {"form", "side", "width", "open",
  "thread"}, "canvas": {"tab", "tabs", "panes": [{"id", "widget", "shows"?,
  "state"}], "focus", "zoom"} | null, "over"}` (`over`: what covers it, such as
  `settings:rules`). It is left out for a request the owner allowed once.
- `rc.end` (`POST /api/rc/clients/{client}/lease/end`, perm `rc.read`) ends the
  caller's active lease on the client (a bot may take control again in the
  same run; an owner's takeover is final) and returns
  `{"ended": true|false, "reason": "ended"}`.
- `GET /api/rc/clients/{client}/watch` (`axe rc watch [PATH…]`, `?paths=a,b`, `?reason=`, `?timeout_ms=`, `?consent_timeout_ms=`, perm `rc.read`) is an SSE stream adapter (not a unary Op): for a bot run it waits up to `consent_timeout_ms + timeout_ms` for consent and the client's initial `snapshot` (or a client `error` such as `rc_denied` / `rc_consent_pending` / `rc_consent_timeout` / `rc_unknown` / `rc_unavailable` as a 4xx JSON reply before sending 200 headers), then streams `event: snapshot`, `event: patch` (coalesced at 50 ms on the client), `event: lease` (`pending` / `watching` / `driving` / `paused` / `ended`), `: keepalive`, and ends with `event: offline` when the client disconnects or `event: error` (`rc_slow` or `rc_ended`) if the subscriber falls behind or its lease ends.
- Every other call takes `?timeout_ms=` (default 5000, at most 30000) for UI execution after consent. Bot `show`, `set`, `do`, `run`, `ask` and `watch` calls also take `?consent_timeout_ms=` (default 60000, at most 120000; `0` or `--no-wait` disables waiting and returns `rc_consent_pending` immediately). Unary `rc.*` relays run asynchronously on the server without holding blocking-pool threads; `axe rc` disables generic HTTP retries on relay calls so transport failures do not duplicate writes.

A client connects `GET /api/chat/ws?rc=1` (the user stream; the owner's
credential only, else 403) on a server with capability `rc`. After the
server's `hello` it sends `{"type": "rc_hello", "client_id", "name",
"profile", "rc": 1, "app_version", "enabled": true|false, "features": [...]}`
(`enabled` defaults to `false` for older clients, failing closed for bot
injection; `features` names the later verbs it answers, `run`, `ask` and `brief`, and
the server refuses one it does not name with `rc_unsupported`);
re-sending `rc_hello` on the same connection updates its metadata in place,
a second connection with the same `client_id` replaces the first (closing
its open watch streams with `offline`), and a malformed hello gets
`{"type": "rc_error", "error"}`.
For each unary call the server sends
`{"type": "rc_req", "rid", "actor", "verb", "path", "body", "if_rev"?, "reason"?, "timeout_ms"?, "consent_timeout_ms"?}`:
`verb` is `show`, `set`, `do`, `run`, `ask`, `brief` or `end`, `path` the action of a
`do`, and
`actor` the verified caller (`{"principal", "kind": "owner" | "bot" |
"task" | "other", "run"}`, `run` from a run credential). The client answers
`{"type": "rc_res", "rid", "ok": true, "body"}` or `{"type": "rc_res",
"rid", "ok": false, "error": {"status", "code", "message", "hint", ...}}`.
Before a client runs the steps of an `ask` button it sends
`{"type": "rc_claim", "rid", "answer"}` and waits for `{"type": "rc_claimed",
"rid", "ok"}`: `ok` is true once, while the question still waits. On false, or
with no reply, it runs none of them, because the question went to the chat.
The server itself sends `brief` when a bot run is claimed: the client answers
`{"window"}` for a bot its owner always allows or the one giving the tour, and
refuses any other, without asking anyone. All clients together have 300 ms.
If the caller disconnects or times out before the client answers, the
server sends `{"type": "rc_cancel", "rid"}` so the client dismisses any
waiting consent prompt. When a bot run finishes (`bot_finish`), the server
sends fire-and-forget `{"type": "rc_run_ended", "run"}` to connected
clients that saw that run, clearing prompts and indicators immediately.
For each watch stream the server sends `{"type": "rc_watch", "sid",
"actor", "paths", "reason"?, "timeout_ms"?, "consent_timeout_ms"?}` and cancels it with `{"type": "rc_unwatch",
"sid"}`; the client streams `{"type": "rc_event", "sid", "body"}`
(`snapshot`, `patch`, `lease`, or `error`). Its frames may be up to 1 MiB
(other chat frames 64 KiB); 16 requests may wait on one client at once, and
up to 32 watch streams may be open per client (64 buffered events per
subscriber before eviction with `rc_unwatch`).

Errors carry `code` and, from a client, `hint`; `error` reads
`<code>: <message> (<hint>)`. The server's own:

| Code | Status | When |
|---|---|---|
| `rc_offline` | 409 | No such client is connected: nothing is queued, retry once it is |
| `rc_ambiguous` | 409 | Several clients and none named, or several with that name |
| `rc_busy` | 429 | 16 requests already wait on the client, or 32 watch streams are open |
| `rc_timeout` | 408 | No answer in time |
| `rc_unsupported` | 409 | The client is from before this call (`rc.run`, `rc.ask`): update it |
| `rc_not_moved` | 409 | Nobody answered `rc.ask`, and the question could not go to the chat |
| `forbidden` | 403 | The caller lacks `rc.read` or `rc.drive` |

A client's error passes through with its `code` (an `rc_` name, else
`rc_error`), optional structured fields (`retry_after_ms`, `rev`, `reason`,
`driver`), and its status clamped to 400-499, so a client never reports a
server fault. Axe Desktop's: `rc_unknown` (no such path or action),
`rc_invalid` (a value its schema refuses), `rc_denied` (task or non-run
caller, `private` read, `data` write, a read-only path, something always the
owner's, Remote control Off, or refusal/muted
bot), `rc_consent_pending` (a consent prompt is already open for this bot,
or `--no-wait` was passed), `rc_consent_timeout` (408; the owner did not
answer the consent prompt within `consent_timeout_ms`; does not increment
the refusal mute counter), `rc_in_use` (another bot run is driving), `rc_user_active`
(paused by owner input; includes `retry_after_ms`), `rc_ended` (lease ended
for this run; includes `reason`), `rc_conflict` (`if_rev` stale; includes
current `rev`), `rc_busy` (rate limit 20 writes/s, 4 writes in flight, or
4 pending consent prompts),
`rc_not_ready` (a `wait` step's pane was not ready in time, or shows an error),
`rc_question_open` (this bot's question, or three others, are still open),
`rc_occluded` (what to point at is not on screen), `rc_draft_taken` (the owner
has something in the message box) and `rc_unavailable` (no window to apply it to). `axe_rc_clients`,
`axe_rc_in_flight` and `axe_rc_watches` on `/metrics` count them
(`crates/axe-server/src/server/rc_hub.rs`).

## Task list

`GET /api/tasks` (`axe task list`) returns full tasks, `detail` included,
with the filters `all=1` (done too), `state`, `label`, `owner`, `repo` and
`node`, and `q=<text>`: only tasks whose id, title or detail holds `text`,
ignoring case (`--search`; before v0.18 `q` needs `fields=id`). Details are
most of the bytes, so the portal, the `axe task list` table and `axe task list
--json --no-detail` read lighter shapes (`write_task_list` in
`crates/axe-core/src/db.rs`), each opt-in with `fields`:

| Query | Returns |
|---|---|
| `fields=list` | `{"cursor", "full": true, "tasks"}`: the tasks the filters pick, without `detail` (`TaskSummary`) |
| `all=1&fields=list&since=<cursor>` | The tasks changed after that cursor, with their dependency neighbours (`full: false`); replace them by id. A cursor the server never reached returns the whole list (`full: true`) |
| `fields=id&q=<text>` | Only the ids of the tasks `q` finds |

A task that waits for its wake time has `wait_reason`, plain text, when the
change that set the time gave one ([Task](../concepts/tasks.md)). In every
list it is one line of at most 120 characters, and `…` when there is more.

`since` needs `all=1` and no other filter or `q`. The
portal opens a task's detail with `GET /api/tasks/<id>`.

## Run lists

`GET /api/runs` (task runs) and `GET /api/bot-runs` (bot runs) return runs
newest first, 50 unless `limit` says otherwise (at most 1000 task runs or 500
bot runs at once).

| Parameter | Keeps |
|---|---|
| `since`, `until` | Runs that started at or after `since` and before `until`, each an RFC 3339 time (`2026-12-20T00:00:00Z`) or an age (`7d`, `12h`, `30m`, `90s`) |
| `before=<run id>` | Runs older than that one. For the next page, pass the last `id` you got with the same filters; an empty list is the end |
| `live=1` | Runs that have not ended |
| `task=<id>` | `/api/runs`: one task's runs |
| `bot=<name>`, `context=<key>` | `/api/bot-runs`: one bot's runs, one context's runs |

When you page a range given as an age, prefer times: an age moves with the
clock. A bad value, or a parameter not listed here, is a 400 that names it. A
server from before v0.18 ignores `since`, `until`, `before` and unknown
parameters.

## Compressed replies

A client that sends `Accept-Encoding: gzip` gets long JSON replies (1 KiB and
up) of some reads gzipped, with `Content-Encoding: gzip`; browsers, Axe
(macOS), the CLI and the node do. Without the header a reply is plain, and
`Vary: Accept-Encoding` marks each reply that could be either. Replies have
no `ETag` and are `no-store`, so none is ever a 304.

Which reads is a fixed list, `COMPRESSED` in
`crates/axe-service/src/catalog.rs`: tasks, goals, routines, runs, docs, the
blob list, stats and the like; the node's run catalog
(`POST /api/dispatcher/log-catalog`) is compressed too. All else stays plain, because the length of a
compressed reply tells something about its content: tokens, sealed forms,
runtime logins, chats, logs, services and tunnel lists. So do errors, files,
blobs, ranges, streams and what a tunnel carries. The CLI and the node refuse
a JSON reply over 256 MiB, counted after decompression.

## Operation discovery and MCP

`GET /api/meta/ops` (`meta.ops`, permission `meta.read`) returns the live
catalog of service operations visible to the authenticated caller:

- Optional query filter: `?outlet=api|cli|call|mcp` (invalid values return 400).
- Each entry includes `id` (`<noun>.<verb>`), `kind` (`read`, `write`,
  `destructive`), `summary`, canonical `http` (`method` and `/api/...` `path`),
  `outlets`, `path_params`, `query_params`, `mcp_name`, `OpKind`-derived
  `annotations`, `input_schema` and `output_schema`.
- Operations the caller's credential does not hold permission for are omitted
  from discovery. Resource-specific ownership and IAM checks still run on every
  execution in `Service::dispatch`; visibility never grants authorization.
- Binary, streaming, pairing and internal node-protocol transport routes are
  not part of `axe_service::OPS` and are never advertised in `/api/meta/ops`.

Both `axe call` (the version-skew CLI escape hatch) and `axe mcp` (the stdio
MCP server) consume `GET /api/meta/ops` with the CLI's configured server and
credentials; see [MCP and live operation discovery](../guides/mcp.md).

## Runtime display names

Protocol 6 adds `can_set_display_name` to `GET /api/runtimes` when the
server and selected node support editing names. Treat a missing flag as
false. Each runtime may include `display_name`. Use `name` as its stable id.
Send `{"display_name":"Claude team@example.com"}` to
`POST /api/runtimes/claude-2/name?node=west` as the owner. An empty string
clears the name. The reply includes `runtime` (the id) and `display_name`
(the saved text or `null`).

## Versions and protocol levels

`GET /api/version` is open to any signed-in client and reports the server's
`build` (`version`, the whole `commit` when known, and `artifact`, the GitHub
release a node fetches that build as: `v<tag>` for a release, else
`sha-<commit>`), its `protocol` level, `min_protocol` and `min_node_protocol`, the oldest CLI
(or Axe Desktop) and node level it still serves, its `capabilities` (optional features a client checks before using them:
`CAPABILITIES` in `crates/axe-core/src/version.rs` — including `chat_ws_user`,
`chat_ws_topics`, `node_samples_topic`, `rc` ([Remote control](#remote-control)),
`chat_kind_filter`, `chat_find` and `inbox` — plus `max_blob_bytes:<n>`) and `max_blob_bytes`, the
largest blob `POST /api/blobs` takes; `version` and `commit` also stay at
the top level. A release build (`artifact` `v<M>.<N>.<z>`) also reports
`desktop_compat` and `mobile_compat`, the Axe Desktop and Mobile versions it
works with: `min` and `max` bound the half-open range `[M.(N-4).0, M.(N+1).0)`
and `recommended` is the server's own version (`desktop_compat` and
`mobile_compat` in `crates/axe-core/src/version.rs`),
for example `{"min": "0.14.0", "max": "0.19.0", "recommended": "0.18.0"}`.
A `sha-<commit>` build and servers from before these fields omit them; a client
reads their absence as no bound. What each protocol
level added is listed at `PROTOCOL` in `crates/axe-core/src/version.rs`.
`min_node_protocol` is 4, while CLIs of any level are served.
The node, the CLI and Axe Desktop send their level on every request and
WebSocket upgrade as
`x-axe-protocol: N` (`crates/axe-core/src/version.rs`); a request without it
is level 0, every build from before the header. The node also sends
`protocol`, `build` and its `[node] auto_upgrade` mode in `POST /api/dispatcher/register`, whose reply's
`server` object carries the server's `build`, `protocol` and `min_protocol`
(here `min_node_protocol`; so is `min_protocol` on `GET /api/nodes`);
`GET /api/node` returns what the node last registered with (`id`,
`protocol`, `build`, `auto_upgrade`, `host`, `registered_at`), or `null`. A node
reports each self-upgrade step with `POST /api/dispatcher/upgrade`
`{"state": "upgrading" | "failed" | "done", "from": "<artifact>", "to": "<artifact>", "error": "..."}`;
the step holds until the next one, or until the node registers with
`build.artifact` equal to `to`.

Below `min_protocol` (a node: `min_node_protocol`) a request gets HTTP 426
`{"code": "upgrade_required", "error": "server needs protocol >= M, this client is N: run axe upgrade", "min_protocol": M, "protocol": P, "client_protocol": N, "build": {...}}`,
and `axe` prints `server needs protocol >= M; run: axe upgrade (this axe speaks N)` and exits 2;
the node pauses instead of exiting ([Install](../getting-started/install.md#node-self-upgrade)). Exempt, so an old node finishes what it runs:
`/api/version`, the node's register, admission (heartbeat), log catalog and
adoption, recovery, reconcile, self-upgrade reports, control socket and tunnel dials, and the run
and bot-run operations `started`, `activity`, `finish`, `drain_abort`,
`release`, `block`, `bot_started`, `bot_activity`, `bot_transcript` and
`bot_finish` (`protocol_gated` in `server.rs`, `remote::liveness`). The
portal ships with the server and is never gated (a browser sends
`Sec-Fetch-Site`). How levels move: [Development](../guides/development.md#node-and-cli-protocol).
