//! [`Service::dispatch`]: the access checks every operation passes, once,
//! before its handler runs.
use std::sync::MutexGuard;

use axe_core::iam;
use axe_core::rule::NewRule;
use axe_core::Connection;
use serde_json::{json, Value};

use crate::node_access::{self, NodeAccess};
use crate::op::Call;
use crate::{Caller, Class, Op, OpKind, Reply, Request, ServiceError, Work};

/// Which of a bot's runs `rule.explain` is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplainOn<'a> {
    /// None in particular: `channel=` rules stay out.
    Any,
    /// Its runs on a channel (`rule::CHANNELS`).
    Channel(&'a str),
    /// Its next run in a context (`telegram:<chat>`).
    Context(&'a str),
}

/// What the adapter serving the service layer (the server) provides: its
/// database and the state only it holds.
pub trait Host: Send + Sync + 'static {
    /// A database connection: a read-only one for `read`, else the writer.
    fn conn(&self, read: bool) -> MutexGuard<'_, Connection>;
    fn runtime_names(&self) -> axe_core::usage::RuntimeNames {
        Default::default()
    }

    /// What each runtime is now, by its Inbox group
    /// ([`axe_core::notification::inbox::runtime_group`]), as its node last
    /// reported it.
    fn runtime_states(&self) -> std::collections::HashMap<String, String>;

    /// The Cost reports kept for reuse (`GET /api/stats/cost`).
    fn cost_cache(&self) -> &axe_core::usage::CostCache;
    /// Whether the owned-work gate refuses (`[server] owned_work =
    /// "enforce"`) or only records (`"audit"`).
    fn owned_work_enforced(&self) -> bool;
    /// Whether a node reaching for work that is not its own is refused
    /// (`[server] node_binding = "enforce"`) or only recorded (`"audit"`).
    fn node_binding_enforced(&self) -> bool;
    /// Runtime reports for the matcher's scope. Bot callers must select
    /// enabled runtimes even when the resulting rule is shared.
    fn rule_runtimes(
        &self,
        caller_bot: Option<&str>,
        rule: &NewRule,
    ) -> Result<Vec<Value>, ServiceError>;
    /// The runtime config a task or bot resolves to, and what its node has
    /// of it (`axe rule explain`).
    fn runtime_config(
        &self,
        task: Option<i64>,
        bot: Option<&str>,
        on: ExplainOn,
    ) -> Result<Value, ServiceError>;
    /// A configured agent, or for a task, a runtime on its owner's node.
    fn check_agent(&self, agent: Option<&str>, owner: Option<&str>) -> Result<(), ServiceError>;
    /// Node `node`'s speech-to-text view (`GET /api/nodes/<id>`'s `stt`);
    /// 404 for an unknown node.
    fn node_stt(&self, node: &str) -> Result<Value, ServiceError>;
    /// Whether node `node` supports speech model `model`: what it
    /// reported, else the catalog for its OS and CPU (400 otherwise).
    fn node_stt_supports(&self, node: &str, model: &str) -> Result<(), ServiceError>;
    /// Whether node `node` holds its control link now.
    fn node_connected(&self, node: &str) -> bool;
    /// Relays job `job` to connected node `node` and returns its answer
    /// (503 not connected, 409 the node refused, 501 too old to know it).
    fn node_relay(&self, node: &str, job: Value) -> Result<Value, ServiceError>;
    /// The versioned doc store.
    fn docs(&self) -> &axe_core::doc::Store;
    /// A doc's portal share link (`<web>/d/<path>`), when the server has a
    /// public URL.
    fn doc_url(&self, path: &str) -> Option<String>;
    /// The content-addressed blob store.
    fn blobs(&self) -> &axe_core::blob::Store;
    /// Every stored blob with the doc/task refs pointing at it (`GET /api/blobs?refs=1`).
    fn blob_refs_list(&self) -> Result<Value, ServiceError>;
    /// Resolves a signed or mapped blob URL to its stored blob metadata and name.
    fn blob_resolve(&self, url: &str) -> Result<Value, ServiceError>;
    /// Full URL for a signed blob link path (`None` when the server has no public domain).
    fn blob_link_url(&self, path: &str) -> Option<String>;
    /// Tunnel settings for services (`None` when tunnels are off).
    fn service_tunnels(&self) -> Option<axe_core::service::Tunnels>;
    /// Relays a `service_log` request to the service's node.
    fn service_log(&self, dispatcher: Option<String>, service: &str, lines: u64) -> Value;
    /// Whether tunnels are enabled on this server (wildcard domain + config).
    fn tunnels_enabled(&self) -> bool;
    /// A tunnel's full URL (`https://t-<id>.<domain>/`), when tunnels are on.
    fn tunnel_url(&self, id: &str) -> Option<String>;
    /// Flushes queued tunnel access log lines before reading them.
    fn tunnel_settle(&self);
    /// `(default_ttl_seconds, Caps)` for new tunnels.
    fn tunnel_config(&self) -> (i64, axe_core::tunnel::Caps);
    /// The connected node id for `work` (`node:<id>`), if any.
    fn node_for_work(&self, work: &str) -> Option<String>;
    /// A committed change: wakes the clients watching for one.
    fn changed(&self);
    /// A committed change on `topics`: wakes waiters watching any of them.
    fn changed_on(&self, _topics: &axe_core::topic::Topics) {
        self.changed();
    }
    /// Chat `chat` changed (or is gone): its readers' chat sockets hear it.
    fn chat_changed(&self, chat: i64);
    /// The clients connected for remote control, as `rc.list` shows them.
    fn rc_clients(&self) -> Vec<Value>;
    /// Sends `req` (`{verb, actor, path?, body}`) to client `client` (an id
    /// or name; `-`: the only one connected) and waits up to `timeout` for
    /// its `{ok, body | error}`. Refused, as `rc_*` errors: none connected
    /// (`rc_offline`), several and none named (`rc_ambiguous`), too many
    /// requests in flight (`rc_busy`), no answer in time (`rc_timeout`).
    fn rc_request(
        &self,
        client: &str,
        req: Value,
        timeout: std::time::Duration,
    ) -> Result<Value, ServiceError>;
    /// Current admission state view (`GET /api/admission`).
    fn admission_view(&self) -> Value;
    /// Sends an admission control job (`admission_hold` or `admission_release`)
    /// to the target node.
    fn admission_job(&self, job: Value) -> Result<Value, ServiceError>;
    /// An authenticated owner press on a server-posted chat retro.
    fn press_retro(
        &self,
        bot: &str,
        msg: i64,
        data: &str,
        actor: &axe_core::db::Actor,
    ) -> Result<(), ServiceError>;
    /// Accepts ask recommendations (`core::Axe::accept_recs`).
    fn accept_recs(
        &self,
        actor: &axe_core::db::Actor,
        items: &[axe_core::ask::RetroItem],
    ) -> Result<usize, ServiceError>;
    /// The sealed form store (`st.forms`).
    fn forms(&self) -> &axe_core::form::Forms;
    /// The sealed form page URL base (`st.form_page`).
    fn form_page(&self) -> &str;
    /// Validates that `bot` can send a Telegram sealed-form prompt.
    fn form_sender_ok(&self, bot: &str) -> Result<(), ServiceError>;
    /// Validates, relays `form_sign` to the target node, and stores the form.
    fn form_sign(
        &self,
        req: &axe_core::sealed::Request,
        now: i64,
    ) -> Result<axe_core::form::Form, ServiceError>;
    /// Sends a Telegram prompt for `form` via `bot`.
    fn form_prompt(&self, form: &axe_core::form::Form, bot: &str) -> Value;
    /// Posts a sealed-form card for `form` in chat `chat` as `who`.
    fn form_post(
        &self,
        form: &axe_core::form::Form,
        chat: i64,
        who: &str,
        chain: axe_core::messaging::Chain,
    ) -> Result<Value, ServiceError>;
    /// Records an audit event on the form's target (task or bot).
    fn form_event(&self, form: &axe_core::form::Form, body: &str);
    /// Submits a sealed reply and delivers it to the node (`core::Axe::form_submit`).
    fn form_submit(&self, sealed: &str) -> Result<axe_core::form::Form, ServiceError>;
    /// The portal base URL (`st.links().portal()`), if configured.
    fn portal_url(&self) -> Option<String>;
    /// A full portal page URL for `path` (`st.links().page(path)`), if configured.
    fn page_url(&self, path: &str) -> Option<String>;
    /// Mints a one-time web login link (`(path, expires_epoch)`).
    fn login_link(
        &self,
        ttl: i64,
        next: Option<&str>,
        role: Option<&str>,
        by: &iam::By,
    ) -> Result<(String, i64), ServiceError>;
    /// Sends an owner notice. On Telegram, prefer `bot` over the ops bot.
    fn owner_alert(&self, bot: &str, text: &str) -> Value;
    /// Side-effects of a cross-bot IAM denial: `security_drop` event and
    /// rate-limited owner alert.
    fn on_cross_bot_denial(
        &self,
        principal: &str,
        bot: &str,
        perm: &str,
        policy: Option<&str>,
        method: &str,
        path: &[String],
    );
    /// Chat event sink (`messaging::EventSink`) for chat mutations.
    fn chat_sink(&self) -> Box<dyn axe_core::messaging::EventSink + '_>;
    /// Checks whether `agent` is an enabled bot runtime on `node`.
    fn bot_runtime_ok(&self, node: &str, agent: &str) -> Result<(), ServiceError>;
    /// Checks whether bot `owner` may select primary or backup `agent` on
    /// `node`: `node` must have reported its runtimes and the resolved runtime
    /// must be enabled (neither pending nor disabled). 403 otherwise.
    fn bot_selected_runtime_ok(
        &self,
        owner: &str,
        node: &str,
        agent: &str,
    ) -> Result<(), ServiceError>;
    /// Current wake-hold status for `bot` (`GET /api/bots`, `GET /api/bots/{name}`).
    fn bot_wake_hold(&self, bot: &axe_core::bot::Bot) -> Option<axe_core::bot::WakeHold>;
    /// Edits bot `name` (`core::Axe::bot_edit`).
    fn bot_edit(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        edit: &axe_core::bot::Edit,
        why: &str,
    ) -> Result<axe_core::bot::Bot, ServiceError>;
    /// Changes bot `name`'s state (`pause`, `resume`, `stop`, `reset`).
    fn bot_change_in(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        action: &str,
        context: Option<&str>,
    ) -> Result<axe_core::bot::Bot, ServiceError>;
    /// Archives notes text into the bot's notes archive doc.
    fn bot_archive_notes(
        &self,
        bot: &axe_core::bot::Bot,
        actor: &str,
        text: &str,
    ) -> Result<Value, ServiceError>;
    /// Completes a bot rename (updates gateway, returns API payload).
    fn bot_renamed(
        &self,
        actor: &axe_core::db::Actor,
        bot: axe_core::bot::Bot,
        moved: axe_core::bot::Renamed,
    ) -> Value;
    /// Notifies channel supervisor after bot archive/unarchive.
    fn bot_archived(&self, bot: &str);
    /// Fetches a bot run's log slice.
    fn bot_run_log(&self, run_id: i64, query: &[(String, String)]) -> Result<Value, ServiceError>;
    /// Fetches a bot run's metadata.
    fn bot_run_meta(&self, run_id: i64) -> Result<Value, ServiceError>;
    /// Bot board view (`GET /api/bots/{name}/board`).
    fn bot_board(&self, name: &str, since: Option<i64>) -> Result<Value, ServiceError>;
    /// Bot board items (`GET /api/bots/{name}/board/items`).
    fn bot_board_items(&self, name: &str) -> Result<Value, ServiceError>;
    /// Adds a board item.
    fn bot_board_add(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        item: &axe_core::board::NewItem,
    ) -> Result<Value, ServiceError>;
    /// Edits a board item.
    fn bot_board_edit(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        id: i64,
        edit: &axe_core::board::ItemEdit,
    ) -> Result<Value, ServiceError>;
    /// Changes a board item's state (`done`, `drop`, `reopen`).
    fn bot_board_state(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        id: i64,
        state: &str,
        why: &str,
    ) -> Result<Value, ServiceError>;
    /// Parks a card onto the board.
    fn bot_board_park(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        park: &axe_core::board::Park,
        wake: bool,
    ) -> Result<Value, ServiceError>;
    /// Bot board views (`GET /api/bots/{name}/board/views`).
    fn bot_board_views(&self, name: &str) -> Result<Value, ServiceError>;
    /// Updates a board view.
    fn bot_board_view_set(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        channel: &str,
        chat: i64,
        thread: i64,
        edit: &axe_core::board::ViewEdit,
    ) -> Result<Value, ServiceError>;
    /// Whether channel `id`'s gateway poller is running.
    fn bot_channel_running(&self, id: i64) -> bool;
    /// Connects a bot's channel (`PUT /api/bots/{name}/channels/{kind}`).
    fn bot_channel_connect(
        &self,
        name: &str,
        kind: &str,
        body: Value,
        actor: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError>;
    /// Updates a bot's channel (`PATCH /api/bots/{name}/channels/{kind}`).
    fn bot_channel_set(
        &self,
        name: &str,
        kind: &str,
        body: Value,
        actor: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError>;
    /// Restarts pairing for a bot's channel (`POST /api/bots/{name}/channels/{kind}/pair`).
    fn bot_channel_pair(
        &self,
        name: &str,
        kind: &str,
        actor: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError>;
    /// Removes a bot's channel (`DELETE /api/bots/{name}/channels/{kind}`).
    fn bot_channel_rm(
        &self,
        name: &str,
        kind: &str,
        actor: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError>;
    /// Dispatches a JSON Telegram gateway action (`send`, `send-sealed`,
    /// `edit`, `retro`, `pin`, `unpin`, `react`, `delete`, `typing`).
    fn bot_tg_action(&self, name: &str, action: &str, body: Value) -> Result<Value, ServiceError>;
    /// Clears any cached owner identity in channel gateways after `owner.identity_rm`.
    fn owner_identity_cleared(&self);
    /// Current setup checklist view (`GET /api/setup`).
    fn setup_view(&self) -> Result<Value, ServiceError>;
    /// Sets or clears a setup dismissal and returns the updated setup view.
    fn setup_dismiss(&self, id: &str, dismissed: bool) -> Result<Value, ServiceError>;
    /// Server-config warnings for `label.rename` (`[metrics] labels`, `[[rule]]`).
    fn label_rename_warnings(&self, from: &str, to: &str) -> Vec<String>;
    /// Fetches a task run's log slice from its node.
    fn run_log(
        &self,
        run: Value,
        owner: Option<String>,
        query: &[(String, String)],
    ) -> Result<Value, ServiceError>;
    /// Fetches a task run's log file metadata from its node.
    fn run_meta_files(&self, run_id: i64, owner: Option<String>) -> Value;
    /// Renders an owner view (`GET /api/views/{view}`).
    fn owner_view(&self, view: &str, bot: &str, arg: &str) -> Result<String, ServiceError>;
    /// Resolves chat/doc/blob/task refs for `who` (`GET /api/refs`), enforcing
    /// per-kind IAM checks when `iam` is `Some`.
    fn resolve_refs(
        &self,
        who: &str,
        iam: Option<&axe_core::iam::Ctx>,
        ids: &[String],
    ) -> Result<Value, ServiceError>;
    /// Shared metadata-only substring search (`GET /api/search`).
    #[allow(clippy::too_many_arguments)]
    fn search(
        &self,
        who: &str,
        iam: Option<&axe_core::iam::Ctx>,
        q: &str,
        kinds: &[axe_core::search::SearchKind],
        scope_chat_id: Option<i64>,
        limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<Value, ServiceError>;
    /// Server config view (`GET /api/config`).
    fn server_config(&self) -> Result<Value, ServiceError>;
    /// Server version and protocol view (`GET /api/version`).
    fn server_version(&self) -> Value;
    /// Effective routing view (`GET /api/routing`).
    fn server_routing(&self) -> Result<Value, ServiceError>;
    /// Blob and doc store totals (`GET /api/store/stats`).
    fn store_stats(&self) -> Result<Value, ServiceError>;
    /// The most telemetry this server's admin allows, with the last hour of
    /// its activity log if asked (`GET /api/telemetry`).
    fn telemetry_max(&self, activity: bool) -> Value;
    /// Current runtimes view (`GET /api/runtimes`).
    fn runtimes_view(&self) -> Value;
    /// Adds a runtime of `harness` on the target node (`POST /api/runtimes`).
    fn runtime_add(
        &self,
        actor: &axe_core::db::Actor,
        harness: &str,
        bot: Option<&str>,
    ) -> Result<Value, ServiceError>;
    /// Starts a runtime login (`POST /api/runtimes/{name}/login`).
    fn runtime_login(
        &self,
        name: &str,
        method: &str,
        provider: Option<&str>,
        via: Option<&str>,
        bot: Option<&str>,
    ) -> Result<Value, ServiceError>;
    /// Relays a runtime job (`runtime_check`, `runtime_upgrade`) to the target node.
    fn runtime_job(&self, job: Value) -> Result<Value, ServiceError>;
    /// Clears a limited/degraded runtime and wakes held tasks (`POST /api/runtimes/{name}/retry`).
    fn runtime_retry(&self, name: &str) -> Result<(String, Vec<i64>), ServiceError>;
    /// Installs a runtime or harness CLI on the target node (`POST /api/runtimes/{name}/install`).
    fn runtime_install(&self, target: &str) -> Result<Value, ServiceError>;
    /// Removes a runtime on the target node (`DELETE /api/runtimes/{name}`).
    fn runtime_remove(&self, name: &str, pending: bool) -> Result<String, ServiceError>;
    /// Formats a node row with its live connection/register/stt state.
    fn node_view(&self, node: axe_core::node_bind::Node) -> Value;
    /// The server's current/primary node report (`GET /api/node`).
    fn node_current(&self) -> Option<Value>;
    /// One node's telemetry series (`GET /api/node/metrics`).
    fn node_metrics(&self, range: &str) -> Result<Value, ServiceError>;
    /// Node tunnel chart series (`GET /api/node/tunnels`).
    fn node_tunnels(&self, range: &str) -> Result<Value, ServiceError>;
    /// Relays a node's daemon log (`GET /api/nodes/{name}/logs`).
    fn node_logs(&self, name: &str, lines: usize) -> Result<Value, ServiceError>;
    /// Warns bots on `name` that the node is draining.
    fn node_warn_drain(&self, name: &str, stop_services: bool, now: i64);
    /// Plans a node-to-node bot migration (`POST /api/nodes/{name}/migrate`).
    fn node_migrate_plan(
        &self,
        from: &str,
        to: &str,
        stop: bool,
        old_node_stopped: bool,
    ) -> Result<Vec<axe_core::node_bind::BotMove>, ServiceError>;
    /// Cleans up in-memory state, forms, metrics and link after a node is removed.
    fn node_removed(&self, name: &str, now: i64) -> Vec<String>;
}

/// The writes under a permission [`iam::shell_may`] refuses that make no key
/// and change no access: an `axe shell --owner` token may use them.
const SHELL_WRITES: &[&str] = &[
    "chat.prune",
    "node.drain",
    "node.undrain",
    "node.set",
    "node.migrate",
    "stt.use",
    "stt.install",
    "stt.cancel",
    "stt.rm",
];

/// Whether an `axe shell --owner` token may use `op`. Not a bot's channels:
/// who writes there may be the owner.
fn shell_may(op: &Op) -> bool {
    let read = op.kind == OpKind::Read;
    if op.id.starts_with("bot.channel_") {
        return read;
    }
    iam::shell_may(op.perm, read) || SHELL_WRITES.contains(&op.id)
}

/// The 403 of a security check that refused `ctx`, recorded as a `deny`.
pub(crate) fn security_denial(
    host: &dyn Host,
    caller: &Caller,
    ctx: &iam::Ctx,
    req: &Request,
    why: &str,
    target: &str,
) -> ServiceError {
    let detail = json!({"principal": ctx.principal, "method": req.method,
        "route": axe_core::metrics::route(&req.path), "path": format!("/{}", req.path.join("/")),
        "class": "security"});
    let now = axe_core::remote::epoch();
    if let Err(e) = iam::record(
        &host.conn(false),
        &caller.by,
        "deny",
        target,
        &detail,
        Some(why),
        now,
    ) {
        axe_core::warn!("axe server: security deny: {e:#}");
    }
    ServiceError::forbidden(why).with("missing_perm", "iam.admin")
}

/// The service layer over one host.
pub struct Service<'h> {
    host: &'h dyn Host,
}

impl<'h> Service<'h> {
    pub fn new(host: &'h dyn Host) -> Service<'h> {
        Service { host }
    }

    /// Runs `op` for `caller`: cross-bot wake gate (for `bot.wake`), its
    /// permission ([`Op::perm`], `iam::check` on [`Op::resource_of`] or `*`),
    /// its class (the owned-work gate for [`Class::Work`]), any op-level
    /// security check ([`Op::security_check`]), then its handler. A refusal
    /// is a 403 [`ServiceError`] and nothing changes.
    ///
    /// The local activity log counts it here, by its id.
    pub fn dispatch(&self, op: &Op, caller: &Caller, req: &Request) -> Result<Reply, ServiceError> {
        axe_core::telemetry::op(
            op.id,
            caller.kind(),
            || self.checked_dispatch(op, caller, req),
            |r| r.as_ref().map_or_else(|e| e.status, |_| 200),
        )
    }

    fn checked_dispatch(
        &self,
        op: &Op,
        caller: &Caller,
        req: &Request,
    ) -> Result<Reply, ServiceError> {
        if caller.owner_shell() && !shell_may(op) {
            let why = format!("an axe shell --owner token may not use {}", op.id);
            return Err(security_denial(
                self.host,
                caller,
                &caller.iam_ctx,
                req,
                &why,
                op.id,
            ));
        }
        if op.id == "bot.wake" {
            self.wake_gate(caller, req)?;
        }
        self.check_perm(op, caller, req)?;
        match op.class {
            None | Some(Class::Collaboration) => {}
            Some(Class::Work) => self.work_gate(op, caller, req)?,
            // Security ops either require a permission bots do not hold or
            // declare `op.security_check` (enforced by `tests/service_ops.rs`).
            Some(Class::Security) => {}
        }
        if let Some(check) = op.security_check {
            self.security_gate(check, caller, req)?;
        }
        (op.handler)(&Call {
            host: self.host,
            caller,
            req,
        })
    }

    fn check_perm(&self, op: &Op, caller: &Caller, req: &Request) -> Result<(), ServiceError> {
        let Some(ctx) = &caller.checked else {
            return Ok(());
        };
        let raw_resource = match op.resource_of {
            Some(f) => f(req),
            None => "*".to_string(),
        };
        let (ok, resource, own, policy, perm) = {
            let conn = self.host.conn(true);
            let resource = match raw_resource.strip_prefix("wake:") {
                Some(id) => match id.parse::<i64>() {
                    Ok(id) => axe_core::bot::wake_bot_name(&conn, id)
                        .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?
                        .map_or_else(|| "*".to_string(), |b| format!("bot:{b}")),
                    Err(_) => "*".to_string(),
                },
                None => raw_resource,
            };
            let own = iam::acts_as(&conn, ctx)
                .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
            // A runtime-only edit of another bot needs no general control.
            let perm = if op.id == "bot.set"
                && own.as_ref().is_some_and(|o| o != &resource)
                && crate::bot_ops::runtime_only(req)
            {
                "bot.runtime"
            } else {
                op.perm
            };
            let ok = iam::check(&conn, ctx, perm, &resource)
                .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
            let policy = match resource.strip_prefix("bot:") {
                Some(bot) if !ok => Some(
                    iam::reach_policy(&conn, bot)
                        .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?,
                ),
                _ => None,
            };
            (ok, resource, own, policy, perm)
        };
        if ok {
            return Ok(());
        }
        if caller.node {
            let found = node_access::check(self.host, caller, op, req)
                .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
            match found {
                NodeAccess::Own => return Ok(()),
                NodeAccess::NotOwn(target) => {
                    let why = format!("{target} is not {}'s work", ctx.principal);
                    if !node_access::refused(self.host, caller, req, &target, &why) {
                        return Ok(());
                    }
                    if !target.starts_with("bot:") {
                        return Err(ServiceError::forbidden(why)
                            .with("missing_perm", perm)
                            .with("blocked_by", target));
                    }
                }
                NodeAccess::Unlisted => {}
            }
        }
        let need = iam::effective_perm(own.as_deref(), perm, &resource);
        let mut why = format!(
            "{} lacks {need} on {resource}{}",
            ctx.principal,
            ctx.role_override
                .as_deref()
                .map(|r| format!(" (this credential carries only {r})"))
                .unwrap_or_default()
        );
        if let Some(h) = denial_hint(
            &resource,
            need,
            policy,
            own.as_deref().unwrap_or(&ctx.principal),
        ) {
            why = format!("{why}; {h}");
        }
        if let Some(bot) = resource
            .strip_prefix("bot:")
            .filter(|_| resource != ctx.principal)
        {
            self.host.on_cross_bot_denial(
                &ctx.principal,
                bot,
                need,
                policy,
                &req.method,
                &req.path,
            );
        }
        let mut err = ServiceError::forbidden(why)
            .with("missing_perm", need)
            .with("blocked_by", resource);
        if let Some(p) = policy {
            err = err.with("policy", p);
        }
        Err(err)
    }

    /// Refuses a cross-bot wake (`bot.wake`) before the permission check so a
    /// caller without `bot.reach` learns the `axe chat send` hint.
    pub fn wake_gate(&self, caller: &Caller, req: &Request) -> Result<(), ServiceError> {
        let target = req.param("name");
        if target.is_empty() {
            return Ok(());
        }
        let w = {
            let conn = self.host.conn(true);
            resolve_waker(&conn, caller, &req.body)
                .map_err(|e| ServiceError::forbidden(format!("checking wake access: {e:#}")))?
        };
        let Some(why) = wake_refusal(&w, target) else {
            return Ok(());
        };
        let detail = json!({"principal": caller.by.actor, "target": format!("bot:{target}"),
            "method": req.method, "route": axe_core::metrics::route(&req.path),
            "path": format!("/{}", req.path.join("/")), "reason": "cross_bot_wake"});
        let now = axe_core::remote::epoch();
        if let Err(e) = iam::record(
            &self.host.conn(false),
            &caller.by,
            "deny",
            &format!("bot:{target}"),
            &detail,
            Some(&why),
            now,
        ) {
            axe_core::warn!("axe server: cross-bot wake deny: {e:#}");
        }
        axe_core::info!("axe server: wake refused: {why}");
        Err(ServiceError::forbidden(why).with("blocked_by", format!("bot:{target}")))
    }

    /// Runs an op-level security-config check for bot/task-run callers
    /// (executable bot fields, bot channels, sealed form target/sender).
    fn security_gate(
        &self,
        check: crate::op::SecurityCheck,
        caller: &Caller,
        req: &Request,
    ) -> Result<(), ServiceError> {
        let Some(ctx) = caller.bot.as_ref().filter(|_| caller.owned_work_gated()) else {
            return Ok(());
        };
        let found = {
            let conn = self.host.conn(true);
            check(&conn, ctx, req)
        };
        let (why, target) = match found {
            Ok(None) => return Ok(()),
            Ok(Some(d)) => d,
            Err(e) => (
                format!("checking security config access: {e:#}"),
                "*".into(),
            ),
        };
        Err(security_denial(self.host, caller, ctx, req, &why, &target))
    }

    /// The owned-work gate (docs/user/reference/api.md, Owned work): a bot or
    /// task run credential changing another principal's work. Enforced, it
    /// is refused (403, with how to ask the owner in chat); audited, it goes
    /// through. Either way an `iam_events` row records it (`deny` or
    /// `would_deny`).
    fn work_gate(&self, op: &Op, caller: &Caller, req: &Request) -> Result<(), ServiceError> {
        let Some(ctx) = caller.bot.as_ref().filter(|_| caller.owned_work_gated()) else {
            return Ok(());
        };
        let work_of = op
            .work_of
            .unwrap_or_else(|| panic!("{}: a work operation names its work_of", op.id));
        let work = work_of(req);
        let enforce = self.host.owned_work_enforced();
        let found = work_denial(&self.host.conn(true), ctx, req, &work);
        let no = match found {
            Ok(None) => return Ok(()),
            Ok(Some(no)) => no,
            Err(e) => {
                axe_core::warn!("axe server: owned-work check: {e:#}");
                if !enforce {
                    return Ok(());
                }
                return Err(ServiceError::forbidden(format!(
                    "checking who owns this work: {e:#}"
                )));
            }
        };
        let kind = if enforce { "deny" } else { "would_deny" };
        let detail = json!({"principal": ctx.principal, "owner": no.owner, "method": req.method,
            "route": axe_core::metrics::route(&req.path), "path": format!("/{}", req.path.join("/")),
            "mode": if enforce { "enforce" } else { "audit" }});
        let now = axe_core::remote::epoch();
        let recorded = iam::record(
            &self.host.conn(false),
            &caller.by,
            kind,
            &no.target,
            &detail,
            Some(&no.why),
            now,
        );
        if let Err(e) = recorded {
            axe_core::warn!("axe server: owned-work {kind}: {e:#}");
        }
        if !enforce {
            axe_core::info!("axe server: owned work (audit): {}", no.why);
            return Ok(());
        }
        Err(no.error())
    }
}

/// A refused change to owned work: whose it is and why.
pub(crate) struct NotYours {
    owner: String,
    target: String,
    why: String,
    perm: &'static str,
}

impl NotYours {
    pub(crate) fn error(self) -> ServiceError {
        let mut err = ServiceError::forbidden(self.why)
            .with("missing_perm", self.perm)
            .with("owner", self.owner.clone());
        if self.perm != "bot.control" {
            err = err.with("blocked_by", self.target);
        } else if self.owner.starts_with("bot:") {
            err = err.with("blocked_by", self.owner);
        }
        err
    }
}

/// The exact label shapes share the same gate for add and remove, even
/// for an owner-created rule. A bot's own tasks need no extra grant.
pub(crate) fn label_rule_denial(
    conn: &Connection,
    ctx: &iam::Ctx,
    me: &str,
    label: &str,
    owner: Option<&str>,
) -> anyhow::Result<Option<NotYours>> {
    if owner == Some(me) {
        return Ok(None);
    }
    let resource = format!("label:{label}");
    let grants = [
        (iam::LABEL_RUNTIME, Some(resource.as_str())),
        ("bot.runtime", owner),
    ];
    for (perm, target) in grants {
        let Some(target) = target else { continue };
        if !iam::check(conn, ctx, perm, target)? {
            return Ok(Some(NotYours {
                owner: owner.unwrap_or("human").into(),
                target: target.into(),
                perm,
                why: format!(
                    "{me} lacks {perm} on {target}. Please ask the owner to run \
                     `axe iam grant {me} --perm {perm} --on {target}`. \
                     To scope a new rule to your own tasks, add --match owner={me}"
                ),
            }));
        }
    }
    Ok(None)
}

/// How to get another principal's work done: ask it in chat.
fn ask_hint(owner: &str) -> String {
    match owner.strip_prefix("bot:") {
        Some(b) => format!(
            "ask {b} in chat instead (`axe chat new --with bot:{b}`, or `axe bot wake {b} \"<request>\"`): {b} changes its own work"
        ),
        None => format!("ask the owner instead: it is {owner}'s work"),
    }
}

/// Whether `ctx` (a bot or task run) may change `work`: its own, or another
/// bot's with `bot.control` on that bot (the human's to grant).
fn work_denial(
    conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
    work: &Work,
) -> anyhow::Result<Option<NotYours>> {
    if !matches!(work, Work::Rule(_) | Work::NewRule(_)) {
        return item_denial(conn, ctx, req, work);
    }
    let me = iam::acts_as(conn, ctx)?;
    let who = &ctx.principal;
    let action = req
        .path
        .get(3)
        .map(String::as_str)
        .unwrap_or(match req.method.as_str() {
            "DELETE" => "remove",
            _ => "change",
        });
    Ok(match work {
        Work::NewRule(rule) => {
            // The handler checks runtimes against the matcher's scope.
            let Some(o) = me else {
                return Ok(Some(NotYours {
                    perm: "bot.control",
                    owner: "human".into(),
                    target: "rules".into(),
                    why: format!(
                        "{who} may not add a rule: it acts for no bot, and every other rule \
                         is the owner's; {}",
                        ask_hint("the owner")
                    ),
                }));
            };
            if let Some(r) = rule.as_ref() {
                if let Some(label) = r.matcher.label_rule() {
                    return label_rule_denial(conn, ctx, &o, label, r.matcher.owner.as_deref());
                }
                if let Some(target) = r.matcher.bot_only() {
                    let res = format!("bot:{target}");
                    if o == res
                        || iam::check(conn, ctx, "bot.runtime", &res)?
                        || iam::check(conn, ctx, "bot.control", &res)?
                    {
                        return Ok(None);
                    }
                }
            }
            rule.as_ref()
                .and_then(|r| axe_core::rule::check_bot_rule(&o, r))
                .map(|why| NotYours {
                    perm: "bot.control",
                    owner: "human".into(),
                    target: "rules".into(),
                    why: format!(
                        "{who} may not add this rule: {why}; a rule of any other shape \
                         (the default, goal=, another bot or owner) is the owner's: ask the owner"
                    ),
                })
        }
        Work::Rule(id) => {
            let Ok(n) = id.parse::<i64>() else {
                return Ok(None);
            };
            let Ok(r) = axe_core::rule::get(conn, n) else {
                return Ok(None);
            };
            if let (Some(me), Some(label)) = (me.as_deref(), r.matcher.label_rule()) {
                return label_rule_denial(conn, ctx, me, label, r.matcher.owner.as_deref());
            }
            let in_area = me
                .as_deref()
                .is_some_and(|m| axe_core::rule::in_bot_area(m, &r.matcher));
            let delegated_bot_rule = r
                .matcher
                .bot_only()
                .map(|target| format!("bot:{target}"))
                .map(|res| {
                    Ok::<bool, anyhow::Error>(
                        iam::check(conn, ctx, "bot.runtime", &res)?
                            || iam::check(conn, ctx, "bot.control", &res)?,
                    )
                })
                .transpose()?
                .unwrap_or(false);
            let owner = r.owner.unwrap_or_else(|| "human".into());
            if in_area
                || delegated_bot_rule
                || (owner.starts_with("bot:") && iam::check(conn, ctx, "bot.control", &owner)?)
            {
                return Ok(None);
            }
            let why = format!(
                "{who} may not {action} rule {n}: rule {n} ({}) is outside its own area ({owner}'s); {}",
                r.matcher,
                ask_hint(&owner)
            );
            Some(NotYours {
                perm: "bot.control",
                owner,
                target: format!("rule {n}"),
                why,
            })
        }
        // `item_denial`'s.
        _ => None,
    })
}

/// The principal whose work a bot or task run credential changes freely:
/// a bot's own `bot:<name>`; a task run's task owner (the run acts for
/// it). `None`: no work of its own.
fn work_self(conn: &Connection, ctx: &iam::Ctx) -> anyhow::Result<Option<String>> {
    if ctx.principal.starts_with("bot:") {
        return Ok(Some(ctx.principal.clone()));
    }
    let Some(task) = ctx.task.filter(|_| ctx.principal == iam::AGENT) else {
        return Ok(None);
    };
    axe_core::db::task_owner(conn, task)
}

/// A body field as an owner: trimmed, `None` when absent or empty.
fn field(v: &Value, k: &str) -> Option<String> {
    v.get(k)
        .and_then(|o| o.as_str())
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(String::from)
}

/// [`work_denial`] for tasks, goals and routines: `ctx` changes its own,
/// or another bot's with `bot.control` on that bot; work it makes for (or
/// moves to) another bot, and putting another bot on a goal or taking it off,
/// is that bot's call. `None` for the other items.
fn item_denial(
    conn: &Connection,
    ctx: &iam::Ctx,
    req: &Request,
    work: &Work,
) -> anyhow::Result<Option<NotYours>> {
    let me = work_self(conn, ctx)?;
    let may = |owner: &str| -> anyhow::Result<bool> {
        if me.as_deref() == Some(owner) {
            return Ok(true);
        }
        if owner.starts_with("bot:") {
            return iam::check(conn, ctx, "bot.control", owner);
        }
        Ok(false)
    };
    let who = &ctx.principal;
    let refuse = |owner: String, target: String, what: String| {
        let why = format!(
            "{who} may not {what}: {target} is {owner}'s; {}",
            ask_hint(&owner)
        );
        NotYours {
            owner,
            target,
            why,
            perm: "bot.control",
        }
    };
    // Work made for (or moved to) another principal: the new owner's call.
    let give = |owner: Option<String>, what: &str| -> anyhow::Result<Option<NotYours>> {
        // Not a bot (`human`, `none`, a bare name): no one's work, so the
        // write's own owner check refuses it with what to pass instead.
        let Some(o) = owner.filter(|o| o.starts_with("bot:")) else {
            return Ok(None);
        };
        Ok((!may(&o)?).then(|| {
            let why = format!(
                "{who} may not {what} for {o}: a bot makes only its own work; {}",
                ask_hint(&o)
            );
            NotYours {
                perm: "bot.control",
                owner: o.clone(),
                target: o,
                why,
            }
        }))
    };
    let body = &req.body;
    let action = req
        .path
        .get(3)
        .map(String::as_str)
        .unwrap_or(match req.method.as_str() {
            "DELETE" => "remove",
            _ => "change",
        });
    Ok(match work {
        Work::Rule(_) | Work::NewRule(_) => None,
        Work::NewTask => give(field(body, "owner"), "create a task")?,
        Work::Task(id) => {
            let Ok(n) = id.parse::<i64>() else {
                return Ok(None);
            };
            let Some(owner) = axe_core::db::task_owner(conn, n)? else {
                return Ok(None);
            };
            if !may(&owner)? {
                let what = match action {
                    "notes" => format!("post notes on task {n}"),
                    "artifacts" => format!("add artifacts to task {n}"),
                    "change" => format!("change task {n}"),
                    "done" => format!("mark task {n} done"),
                    a => format!("{a} task {n}"),
                };
                Some(refuse(owner, format!("task {n}"), what))
            } else if req.method == "PATCH" {
                give(
                    field(body, "owner").filter(|o| *o != owner),
                    &format!("move task {n}"),
                )?
            } else {
                None
            }
        }
        Work::NewGoal => {
            let goal = body.get("goal");
            let mut no = give(goal.and_then(|g| field(g, "owner")), "propose a goal")?;
            // The bots it attaches: itself, else as `join` below.
            let bots = goal.and_then(|g| g.get("bots")).and_then(Value::as_array);
            for b in bots.into_iter().flatten().filter_map(Value::as_str) {
                if no.is_none() {
                    no = give(Some(format!("bot:{}", b.trim())), "propose a goal")?;
                }
            }
            no
        }
        Work::Goal(name) => {
            let Some((id, owner)) = axe_core::goal::owner_of(conn, name)? else {
                return Ok(None);
            };
            let mine = me.as_deref().and_then(|m| m.strip_prefix("bot:"));
            let shared = match (action, mine) {
                // Linked bots record progress; a bot joins or leaves itself.
                ("events", Some(m)) => axe_core::goal::linked(conn, id, m)?,
                ("join" | "leave", Some(m)) => field(body, "bot").as_deref() == Some(m),
                _ => false,
            };
            if shared {
                None
            } else if !may(&owner)? {
                Some(refuse(
                    owner,
                    format!("goal {name}"),
                    format!("{action} goal {name}"),
                ))
            } else if matches!(action, "join" | "leave") {
                // Its own goal, another bot: that bot's call.
                give(
                    field(body, "bot").map(|b| format!("bot:{b}")),
                    &format!("{action} goal {name}"),
                )?
            } else {
                None
            }
        }
        Work::NewRoutine => give(
            body.get("template").and_then(|t| field(t, "owner")),
            "create a routine",
        )?,
        Work::Routine(id) => {
            let Ok(n) = id.parse::<i64>() else {
                return Ok(None);
            };
            let Ok(r) = axe_core::routine::get(conn, n) else {
                return Ok(None);
            };
            let owner = axe_core::routine::owner(conn, &r)?;
            if !may(&owner)? {
                Some(refuse(
                    owner,
                    format!("routine {n}"),
                    format!("{action} routine {n}"),
                ))
            } else {
                give(
                    body.get("template")
                        .and_then(|t| field(t, "owner"))
                        .filter(|o| *o != owner),
                    &format!("move routine {n}"),
                )?
            }
        }
        Work::Service(name) => match axe_core::service::get(conn, name) {
            Ok(s) => {
                let owner = s.owner().unwrap_or_else(|| "human".into());
                (!may(&owner)?).then(|| {
                    refuse(
                        owner,
                        format!("service {name}"),
                        format!("{action} service {name}"),
                    )
                })
            }
            Err(_) => {
                let owner = field(body, "owner").or_else(|| me.clone());
                give(owner, &format!("create service {name}"))?
            }
        },
        Work::NewTunnel => match field(body, "owner") {
            Some(o) => give(tunnel_owner(conn, &o)?, "open a tunnel")?,
            None => None,
        },
        Work::Tunnel(id) => {
            let Ok(t) = axe_core::tunnel::get(conn, id) else {
                return Ok(None);
            };
            let Some(owner) = tunnel_owner(conn, &t.owner)? else {
                return Ok(None);
            };
            (!may(&owner)?).then(|| {
                refuse(
                    owner,
                    format!("tunnel {id}"),
                    format!("{action} tunnel {id}"),
                )
            })
        }
        Work::Bot => None,
        Work::Principal => {
            let target = field(body, "principal").map(|p| match p.as_str() {
                "human" => iam::OWNER.to_string(),
                _ => p,
            });
            match target {
                Some(t) if !may(&t)? => Some(refuse(
                    t.clone(),
                    format!("{t}'s subscriptions and notifications"),
                    format!("change {t}'s subscriptions or notifications"),
                )),
                _ => None,
            }
        }
    })
}

/// Hint appended to a cross-bot IAM denial (`bot.reach` / `bot.control`).
fn denial_hint(resource: &str, perm: &str, policy: Option<&str>, caller: &str) -> Option<String> {
    let bot = resource.strip_prefix("bot:")?;
    let policy = policy?;
    match perm {
        "bot.reach" if policy == "owner_only" || policy == "allowlist" => Some(format!(
            "bot:{bot} is {} to other principals (the owner can run `axe bot access allow {bot} {caller}`)",
            if policy == "owner_only" {
                "owner-only"
            } else {
                "allowlist-only"
            }
        )),
        "bot.control" => Some(format!(
            "control of another bot (its inbox, notes, board, schedules, subscriptions, \
             Telegram) stays with the owner whatever its reach policy (bot:{bot} is \
             {policy}), unless the owner grants bot.control on it"
        )),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Waker {
    Anyone,
    Bot(String),
    Task(String),
    Agent,
}

fn resolve_waker(conn: &Connection, caller: &Caller, body: &Value) -> anyhow::Result<Waker> {
    if caller.ops || caller.portal_session {
        return Ok(Waker::Anyone);
    }
    let principal = if caller.open {
        body["actor"].as_str().unwrap_or_default().to_string()
    } else if caller.iam_ctx.principal == iam::AGENT {
        return Ok(match iam::acts_as(conn, &caller.iam_ctx)? {
            Some(bot) => Waker::Task(bot),
            None => Waker::Agent,
        });
    } else {
        caller.iam_ctx.principal.clone()
    };
    if principal.starts_with("bot:") {
        return Ok(Waker::Bot(principal));
    }
    if principal != iam::AGENT {
        return Ok(Waker::Anyone);
    }
    let session = body["session"].as_str().filter(|s| !s.is_empty());
    let owner = match session {
        Some(s) => axe_core::db::session_task_owner(conn, s)?,
        None => None,
    };
    Ok(match owner.filter(|o| o.starts_with("bot:")) {
        Some(bot) => Waker::Task(bot),
        None => Waker::Agent,
    })
}

fn wake_refusal(waker: &Waker, target: &str) -> Option<String> {
    let ask = format!("ask it in chat: `axe chat send {target} '<request>'`");
    match waker {
        Waker::Anyone => None,
        Waker::Bot(me) | Waker::Task(me) if me.strip_prefix("bot:") == Some(target) => None,
        Waker::Bot(me) => Some(format!(
            "{me} may not wake bot {target}: bots cannot wake other bots; {ask} \
             (`axe bot wake` schedules only your own follow-ups)"
        )),
        Waker::Task(owner) => Some(format!(
            "this task run may not wake bot {target}: a task run wakes only the bot that owns \
             its task ({owner}); {ask}"
        )),
        Waker::Agent => Some(format!(
            "this task run may not wake bot {target}: a task run wakes only the bot that owns \
             its task, and no bot owns this one; {ask}"
        )),
    }
}

/// A tunnel owner as a work owner: `task:<N>` is that task's owner.
fn tunnel_owner(conn: &Connection, owner: &str) -> anyhow::Result<Option<String>> {
    match owner.strip_prefix("task:").map(str::parse::<i64>) {
        Some(Ok(id)) => axe_core::db::task_owner(conn, id),
        Some(Err(_)) => Ok(None),
        None => Ok(Some(owner.to_string())),
    }
}
