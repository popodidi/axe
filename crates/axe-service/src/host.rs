//! [`Service::dispatch`]: the access checks every operation passes, once,
//! before its handler runs.
use std::sync::MutexGuard;

use axe_core::iam;
use axe_core::rule::NewRule;
use axe_core::Connection;
use serde_json::{json, Value};

use crate::op::Call;
use crate::{Caller, Class, Op, Request, ServiceError, Work};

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
    /// A committed change: wakes the clients watching for one.
    fn changed(&self);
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
    pub fn dispatch(&self, op: &Op, caller: &Caller, req: &Request) -> Result<Value, ServiceError> {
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
    })
}
