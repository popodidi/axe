//! [`Service::dispatch`]: the access checks every operation passes, once,
//! before its handler runs.
use std::sync::MutexGuard;

use axe_core::iam;
use axe_core::rule::NewRule;
use axe_core::Connection;
use serde_json::{json, Value};

use crate::op::Call;
use crate::{Caller, Class, Op, Reply, Request, ServiceError, Work};

/// What the adapter serving the service layer (the server) provides: its
/// database and the state only it holds.
pub trait Host {
    /// A database connection: a read-only one for `read`, else the writer.
    fn conn(&self, read: bool) -> MutexGuard<'_, Connection>;
    /// Whether the owned-work gate refuses (`[server] owned_work =
    /// "enforce"`) or only records (`"audit"`).
    fn owned_work_enforced(&self) -> bool;
    /// Whether bot `owner`'s rule may use `rule`'s entries: each needs an
    /// enabled runtime its node last reported (403 otherwise).
    fn rule_runtimes_ok(&self, owner: &str, rule: &NewRule) -> Result<(), ServiceError>;
    /// The runtime config a task or bot resolves to, and what its node has
    /// of it (`axe rule explain`).
    fn runtime_config(&self, task: Option<i64>, bot: Option<&str>) -> Result<Value, ServiceError>;
    /// Whether agent `agent` (a task's or routine's `agent`) is one the
    /// config names (400 otherwise); `None` is the default.
    fn check_agent(&self, agent: Option<&str>) -> Result<(), ServiceError>;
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
    fn service_log(
        &self,
        dispatcher: Option<String>,
        home: &str,
        service: &str,
        lines: u64,
    ) -> Value;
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
}

/// The service layer over one host.
pub struct Service<'h> {
    host: &'h dyn Host,
}

impl<'h> Service<'h> {
    pub fn new(host: &'h dyn Host) -> Service<'h> {
        Service { host }
    }

    /// Runs `op` for `caller`: its permission ([`Op::perm`], `iam::check`
    /// on `*`), then its class (the owned-work gate for [`Class::Work`]),
    /// then its handler. A refusal is a 403 [`ServiceError`] and nothing
    /// changes.
    pub fn dispatch(&self, op: &Op, caller: &Caller, req: &Request) -> Result<Reply, ServiceError> {
        self.check_perm(op, caller)?;
        match op.class {
            None | Some(Class::Collaboration) => {}
            Some(Class::Work) => self.work_gate(op, caller, req)?,
            // The permission is the gate: no bot role holds a security
            // operation's (`tests/service_ops.rs`), so a bot or task run is
            // refused above unless the owner bound it one.
            Some(Class::Security) => {}
        }
        (op.handler)(&Call {
            host: self.host,
            caller,
            req,
        })
    }

    fn check_perm(&self, op: &Op, caller: &Caller) -> Result<(), ServiceError> {
        let Some(ctx) = &caller.checked else {
            return Ok(());
        };
        let ok = iam::check(&self.host.conn(true), ctx, op.perm, "*")
            .map_err(|e| ServiceError::forbidden(format!("checking access: {e:#}")))?;
        if ok {
            return Ok(());
        }
        let why = format!(
            "{} lacks {} on *{}",
            ctx.principal,
            op.perm,
            ctx.role_override
                .as_deref()
                .map(|r| format!(" (this credential carries only {r})"))
                .unwrap_or_default()
        );
        Err(ServiceError::forbidden(why)
            .with("missing_perm", op.perm)
            .with("blocked_by", "*"))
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
        let mut err = ServiceError::forbidden(no.why)
            .with("missing_perm", "bot.control")
            .with("owner", no.owner.clone());
        if no.owner.starts_with("bot:") {
            err = err.with("blocked_by", no.owner);
        }
        Err(err)
    }
}

/// A refused change to owned work: whose it is and why.
struct NotYours {
    owner: String,
    target: String,
    why: String,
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
            // Only a rule for the caller's own work; the runtimes it uses
            // are checked by the handler (`Host::rule_runtimes_ok`).
            let Some(o) = me else {
                return Ok(Some(NotYours {
                    owner: "human".into(),
                    target: "rules".into(),
                    why: format!(
                        "{who} may not add a rule: it acts for no bot, and every other rule \
                         is the owner's; {}",
                        ask_hint("the owner")
                    ),
                }));
            };
            rule.as_ref()
                .and_then(|r| axe_core::rule::check_bot_rule(&o, r))
                .map(|why| NotYours {
                    owner: "human".into(),
                    target: "rules".into(),
                    why: format!(
                        "{who} may not add this rule: {why}; a rule of any other shape \
                         (the default, bot=, goal=, another owner) is the owner's: ask the owner"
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
            let owner = r.owner.unwrap_or_else(|| "human".into());
            let mine = me.as_deref() == Some(owner.as_str());
            if mine || (owner.starts_with("bot:") && iam::check(conn, ctx, "bot.control", &owner)?)
            {
                return Ok(None);
            }
            let why = format!(
                "{who} may not {action} rule {n}: rule {n} is {owner}'s; {}",
                ask_hint(&owner)
            );
            Some(NotYours {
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
/// moves to) another bot is that bot's call. `None` for the other items.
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
        NotYours { owner, target, why }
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
        Work::NewGoal => give(
            body.get("goal").and_then(|g| field(g, "owner")),
            "propose a goal",
        )?,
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
            (!shared && !may(&owner)?).then(|| {
                refuse(
                    owner,
                    format!("goal {name}"),
                    format!("{action} goal {name}"),
                )
            })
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
        Work::Service { bot, name } => match axe_core::service::get(conn, name) {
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
                let owner = match bot {
                    Some(b) => Some(format!("bot:{b}")),
                    None => field(body, "owner"),
                }
                .or_else(|| me.clone());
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
    })
}

/// A tunnel owner as a work owner: `task:<N>` is that task's owner.
fn tunnel_owner(conn: &Connection, owner: &str) -> anyhow::Result<Option<String>> {
    match owner.strip_prefix("task:").map(str::parse::<i64>) {
        Some(Ok(id)) => axe_core::db::task_owner(conn, id),
        Some(Err(_)) => Ok(None),
        None => Ok(Some(owner.to_string())),
    }
}
