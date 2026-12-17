//! Who each request is and what it may do (store doc
//! harvis/docs/decisions/axe-chat-channel.md §3, phase P1).
//!
//! AuthN: a bearer secret is the boot `ops` token (the file at
//! `$AXE_OPS_TOKEN_FILE`, else `ops.token` beside the database, made on
//! first start), else a `tokens` row (an API key or a run token,
//! `iam::resolve`). A browser sends its session cookie instead (`session`
//! in server.rs). The legacy instance token (`Cred::Legacy`, the server's
//! `AXE_TOKEN_FILE`) is gone (store doc
//! harvis/docs/decisions/axe-principal-isolation.md §7 step 9).
//!
//! AuthZ: every route needs one permission ([`route_perm`]), checked with
//! `iam::check` against the principal's bindings. Only an open server
//! (`--no-auth`, `[server] no_auth`) passes everything.
//!
//! Actors: a credential names its principal, so a write's body `actor`
//! never chooses who is recorded: it must match the principal (400
//! otherwise) and an omitted one is filled in ([`Expect`]).
use std::cell::RefCell;

use anyhow::Result;
use serde::Deserialize;
use serde_json::json;

use super::{ok, HttpError, Request, Response, State};
use crate::iam;
use crate::node_bind;
use crate::node_identity;

/// What the bearer header proves.
#[derive(Debug, Clone)]
pub(super) enum Cred {
    /// No auth to pass: `--no-auth` (`[server] no_auth`).
    Open,
    /// The boot ops token: the `ops` principal's bindings ([`ops_ctx`]).
    Ops,
    /// A `tokens` row (an API key or a run token). `enforce` is false on an
    /// open server, where it only attributes the caller.
    Token { t: iam::Resolved, enforce: bool },
    /// No bearer, or one that is nothing above.
    None,
}

/// The bearer credential of a request, resolved once ([`Request::auth`]).
#[derive(Debug, Clone)]
pub(super) struct Auth {
    pub cred: Cred,
    /// A node's signed token ([`node_identity`]): what it claimed, checked.
    pub signed: Option<node_identity::Claims>,
}

impl Auth {
    /// The token id and actor an IAM change records.
    pub fn by(&self) -> iam::By {
        match &self.cred {
            Cred::Token { t, .. } => iam::By {
                token_id: Some(t.id),
                actor: t.principal.clone(),
            },
            Cred::Ops => iam::By {
                token_id: None,
                actor: iam::OPS.into(),
            },
            _ => iam::By {
                token_id: None,
                actor: iam::OWNER.into(),
            },
        }
    }

    /// The actor a write must carry, for a `tokens` credential.
    pub fn expect(&self) -> Option<Expect> {
        match &self.cred {
            Cred::Token { t, .. } => Some(Expect::of(&t.principal)),
            Cred::Ops => Some(Expect::Fixed(iam::OPS.into())),
            _ => None,
        }
    }
}

/// The body `actor` a credential allows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Expect {
    /// The owner: omitted, `human` or `owner` (kept as sent; omitted is
    /// `human`, as before).
    Owner,
    /// A node: its own actors (`dispatcher`, `housekeeper`, `ops`).
    Node,
    /// Exactly this name (`bot:<name>`, `agent`); omitted is this name.
    Exact(String),
    /// Any body actor is ignored: this name is recorded (the ops token).
    Fixed(String),
}

impl Expect {
    pub fn of(principal: &str) -> Expect {
        match iam::kind_of(principal) {
            "owner" => Expect::Owner,
            "node" => Expect::Node,
            _ => Expect::Exact(principal.to_string()),
        }
    }

    /// Whether a body may name `actor` (`None`: omitted).
    pub fn accepts(&self, actor: Option<&str>) -> bool {
        match self {
            Expect::Fixed(_) => true,
            Expect::Owner => iam::actor_ok(iam::OWNER, actor),
            Expect::Node => iam::actor_ok(iam::NODE_DEFAULT, actor),
            Expect::Exact(principal) => iam::actor_ok(principal, actor),
        }
    }

    /// The actor a write records when its body names `given`.
    pub fn actor(&self, given: Option<String>) -> String {
        let given = given.filter(|a| !a.is_empty());
        match self {
            Expect::Fixed(name) => name.clone(),
            _ if self.accepts(given.as_deref()) && given.is_some() => given.unwrap_or_default(),
            Expect::Owner => "human".into(),
            Expect::Node => "dispatcher".into(),
            Expect::Exact(name) => name.clone(),
        }
    }
}

thread_local! {
    /// The actor rule of the request this thread serves ([`bind`]).
    static EXPECT: RefCell<Option<Expect>> = const { RefCell::new(None) };
}

/// Clears [`EXPECT`] when the request is done.
pub(super) struct Bound(Option<Expect>);

impl Drop for Bound {
    fn drop(&mut self) {
        let prior = self.0.take();
        EXPECT.with(|e| *e.borrow_mut() = prior);
    }
}

/// Binds the request's actor rule to this thread while it is served, so
/// every `Who` in its body takes the credential's principal.
pub(super) fn bind(expect: Option<Expect>) -> Bound {
    Bound(EXPECT.with(|e| std::mem::replace(&mut *e.borrow_mut(), expect)))
}

/// The actor a write records: the body's, under the bound credential's
/// rule ([`bind`]); with none bound (an open server, a portal session),
/// the body's or `human`.
pub(super) fn actor_name(given: Option<String>) -> String {
    EXPECT.with(|e| match &*e.borrow() {
        Some(x) => x.actor(given),
        None => given
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| "human".into()),
    })
}

/// A write whose body names an actor its `tokens` credential does not
/// allow: the error (400).
pub(super) fn actor_mismatch(auth: &Auth, req: &Request) -> Option<String> {
    let Cred::Token { t, .. } = &auth.cred else {
        return None;
    };
    if req.method == "GET" || req.body.is_empty() {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(&req.body).ok()?;
    let actor = v.get("actor")?.as_str();
    let expect = Expect::of(&t.principal);
    (!expect.accepts(actor)).then(|| {
        format!(
            "actor {:?} does not match this credential's principal {} (drop --actor/AXE_ACTOR or use its own)",
            actor.unwrap_or_default(),
            t.principal
        )
    })
}

/// A write by a bot or task run credential that records an owner
/// decision but does not cite one of the owner's messages: the error (403).
/// Covers every body `owner_ref` (bot and label renames, goal and bot
/// edits). The cited ids must be inbound messages from the owner
/// (`iam::verify_owner_cite`), checked here, server-side. An approval's
/// `approval_ref` is not a citation: recorded as given, never checked.
pub(super) fn cite_mismatch(st: &State, auth: &Auth, req: &Request) -> Option<String> {
    let Cred::Token { t, enforce: true } = &auth.cred else {
        return None;
    };
    if iam::kind_of(&t.principal) == "owner" || req.method == "GET" || req.body.is_empty() {
        return None;
    }
    let v: serde_json::Value = serde_json::from_slice(&req.body).ok()?;
    let cite = match v.get("owner_ref").and_then(|r| r.as_str()) {
        Some(r) if !r.trim().is_empty() => r.to_string(),
        _ => return None,
    };
    let checked = super::reading(|| iam::verify_owner_cite(&st.conn(), &cite));
    checked.err().map(|e| {
        format!(
            "{} cites an owner decision it cannot show: {e:#}",
            t.principal
        )
    })
}

/// Whether a credential may take bot `bot`'s inbox (`inbox --take`, the
/// hooks): only that bot's own live run token, for its own run. An open
/// server takes as before.
pub(super) fn take_ok(auth: &Auth, bot: &str, run: Option<i64>) -> Result<(), String> {
    let Cred::Token { t, enforce: true } = &auth.cred else {
        return Ok(());
    };
    let own = t.principal.strip_prefix("bot:") == Some(bot);
    if !own || t.kind != iam::RUN {
        return Err(format!(
            "{} may not take bot {bot}'s inbox: only {bot}'s own run token takes it",
            t.principal
        ));
    }
    match run {
        Some(r) if t.run_id != Some(r) => Err(format!(
            "this run token is run {}'s, not run {r}'s",
            t.run_id.unwrap_or_default()
        )),
        _ => Ok(()),
    }
}

/// The `Authorization: Bearer` secret, if any.
fn bearer(req: &Request) -> Option<&str> {
    req.headers
        .get("authorization")
        .and_then(|h| h.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Resolves the bearer secret ([`Cred`]); a token's use is recorded at
/// most every [`iam::TOUCH_SECS`].
pub(super) fn resolve(st: &State, req: &Request) -> Auth {
    let open = st.no_auth;
    let given = bearer(req);
    if let Some(signed) = given.filter(|g| node_identity::is_token(g)) {
        return match resolve_signed(st, signed) {
            Some((t, claims)) => Auth {
                cred: Cred::Token { t, enforce: !open },
                signed: Some(claims),
            },
            None if open => Auth {
                cred: Cred::Open,
                signed: None,
            },
            None => Auth {
                cred: Cred::None,
                signed: None,
            },
        };
    }
    let token = given.and_then(|secret| resolve_token(st, secret));
    let cred = match (given, token) {
        (_, Some(t)) => {
            let kind_ok = matches!(t.kind.as_str(), iam::API_KEY | iam::RUN);
            match (kind_ok, open) {
                (true, _) => Cred::Token { t, enforce: !open },
                (false, true) => Cred::Open,
                (false, false) => Cred::None,
            }
        }
        _ if open => Cred::Open,
        (Some(s), None)
            if st
                .ops_token
                .as_deref()
                .is_some_and(|o| iam::same_secret(s, o)) =>
        {
            Cred::Ops
        }
        _ => Cred::None,
    };
    Auth { cred, signed: None }
}

/// A node's signed token ([`node_identity`]): checked against the public
/// key its node pinned at join, it stands for the node's key row. A token
/// whose reconnect epoch is below the one the server holds comes from a
/// clone or a stale backup of the node: refused (no claim, no request
/// goes through), recorded and told to the owner once per epoch.
fn resolve_signed(st: &State, token: &str) -> Option<(iam::Resolved, node_identity::Claims)> {
    let now = crate::remote::epoch();
    let verified = match super::reading(|| node_identity::resolve(&st.conn(), token, now)) {
        Ok(v) => v?,
        Err(e) => {
            axe_core::warn!("axe server: resolving a node token: {e:#}");
            return None;
        }
    };
    let c = &verified.claims;
    if c.epoch < verified.pinned_epoch {
        let why = node_identity::StaleEpoch {
            held: verified.pinned_epoch,
            given: c.epoch,
        };
        let key = format!("epoch:{}:{}", c.node, c.epoch);
        if super::first_conflict(st, &key) {
            let by = iam::By {
                token_id: Some(verified.token_id),
                actor: node_bind::of_dispatcher(&c.node),
            };
            let detail = json!({"node": c.node, "epoch": c.epoch, "held": verified.pinned_epoch,
                "class": "node_clone"});
            if let Err(e) = iam::record(
                &st.conn(),
                &by,
                "deny",
                &node_bind::of_dispatcher(&c.node),
                &detail,
                Some(&why.to_string()),
                now,
            ) {
                axe_core::warn!("axe server: node clone record: {e:#}");
            }
            let text = format!(
                "axe node {} conflict: a copy of it connected with reconnect epoch {}, but the \
                 server holds {}: a cloned VM or a restored backup. Its requests and claims are \
                 refused. If that host is the real node, remove the stale copy; else stop the \
                 copy and `axe node rm {}` then join the real host again.",
                c.node, c.epoch, verified.pinned_epoch, c.node
            );
            let told = super::owner_alert(st, "", &text);
            axe_core::warn!("axe server: {why} (node {}): {told}", c.node);
        }
        return None;
    }
    let t = match super::reading(|| iam::resolve_key(&st.conn(), verified.token_id, now)) {
        Ok(t) => t?,
        Err(e) => {
            axe_core::warn!("axe server: node key {}: {e:#}", verified.token_id);
            return None;
        }
    };
    if t.last_used_at.is_none_or(|at| now - at >= iam::TOUCH_SECS) {
        if let Err(e) = iam::touch(&st.conn(), t.id, now) {
            axe_core::warn!("axe server: token {} last use: {e:#}", t.id);
        }
    }
    Some((t, verified.claims))
}

/// The live `tokens` row `secret` names, its use recorded.
pub(super) fn resolve_token(st: &State, secret: &str) -> Option<iam::Resolved> {
    if !iam::looks_like_token(secret) {
        return None;
    }
    let now = crate::remote::epoch();
    let found = super::reading(|| iam::resolve(&st.conn(), secret, now));
    let t = match found {
        Ok(t) => t?,
        Err(e) => {
            axe_core::warn!("axe server: resolving a token: {e:#}");
            return None;
        }
    };
    if t.last_used_at.is_none_or(|at| now - at >= iam::TOUCH_SECS) {
        if let Err(e) = iam::touch(&st.conn(), t.id, now) {
            axe_core::warn!("axe server: token {} last use: {e:#}", t.id);
        }
    }
    Some(t)
}

/// A gate's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Gate {
    Ok,
    /// No credential (401).
    Unauthorized,
    /// A credential without the permission (403).
    Forbidden(Denial),
}

/// Why a credential was refused: the message and, for a policy denial, the
/// structured part a client can act on (`missing_perm`, `blocked_by`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Denial {
    pub why: String,
    /// Who was refused.
    pub principal: String,
    /// The permission it lacks (after [`iam::effective_perm`]).
    pub perm: Option<&'static str>,
    /// The resource whose policy refused it (`bot:<name>`, `*`).
    pub resource: Option<String>,
    /// That bot's reach policy ([`iam::reach_policy`]), for a bot resource.
    pub policy: Option<&'static str>,
}

impl Denial {
    fn plain(principal: &str, why: String) -> Denial {
        Denial {
            why,
            principal: principal.to_string(),
            perm: None,
            resource: None,
            policy: None,
        }
    }

    /// What would let the caller in, after the denial's facts: for missing
    /// `bot.reach` on an `owner_only`/`allowlist` bot, the owner's `axe bot
    /// access allow`; for missing `bot.control`, that control of another bot
    /// stays with the owner whatever its reach policy (`access allow` grants
    /// only reach); else nothing.
    fn hint(&self, caller: &str) -> Option<String> {
        let bot = self.resource.as_deref()?.strip_prefix("bot:")?;
        let policy = self.policy?;
        match self.perm? {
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

    /// The 403 body: `error`, plus `missing_perm` and `blocked_by` for a
    /// policy denial.
    pub fn body(&self) -> serde_json::Value {
        let mut v = json!({"error": self.why});
        if let Some(p) = self.perm {
            v["missing_perm"] = json!(p);
        }
        if let Some(r) = &self.resource {
            v["blocked_by"] = json!(r);
            if let Some(p) = self.policy {
                v["policy"] = json!(p);
            }
        }
        v
    }

    /// The bot whose policy refused another principal, if this is a
    /// cross-bot denial.
    fn target_bot(&self) -> Option<&str> {
        let r = self.resource.as_deref()?;
        (r.starts_with("bot:") && r != self.principal).then(|| &r[4..])
    }
}

/// Alerts the owner of refused cross-bot calls at most this often per
/// (caller, bot) pair.
const DROP_ALERT_SECS: u64 = 600;

/// The 403 for `d`. A refused call on another bot also writes a
/// metadata-only `security_drop` on that bot (who, what permission, which
/// route: no body) and alerts the owner, rate-limited per caller and bot:
/// in the calling bot's chat ([`alert_bot`]), where the call came from.
pub(super) fn denied(st: &State, req: &Request, d: &Denial) -> Response {
    if let Some(bot) = d.target_bot() {
        let route = crate::metrics::route(&req.path);
        let body = json!({"principal": d.principal, "perm": d.perm, "method": req.method,
            "route": route, "reason": "iam"});
        let actor = axe_core::db::Actor::new("server");
        if let Err(e) = crate::core::Axe::bot_event(st, bot, &actor, "security_drop", &body) {
            axe_core::warn!("axe server: security_drop on {bot}: {e:#}");
        }
        if drop_alert_due(&d.principal, bot) {
            let perm = d.perm.unwrap_or("bot.reach");
            let p = &d.principal;
            let tail = match (perm, d.policy) {
                ("bot.reach", Some(pol @ ("owner_only" | "allowlist"))) => format!(
                    " {bot} is {}. To allow it: axe bot access allow {bot} {p}",
                    if pol == "owner_only" {
                        "owner-only"
                    } else {
                        "allowlist-only"
                    }
                ),
                ("bot.control", _) => {
                    " Control of another bot stays with the owner whatever its reach policy."
                        .to_string()
                }
                _ => String::new(),
            };
            let text = format!(
                "axe: {p} was refused on bot {bot}: {p} lacks {perm} ({} {route}).{tail}",
                req.method
            );
            let told = super::owner_alert(st, alert_bot(st, p, bot), &text);
            axe_core::info!("axe server: security_drop alert: {text} ({told})");
        }
    }
    Response {
        status: 403,
        body: serde_json::to_vec(&d.body()).unwrap_or_default(),
    }
}

/// The bot whose chat tells the owner that `principal` was refused on
/// `target`: the caller when it is a bot whose Telegram channel reaches the
/// owner's private chat, else the target as before.
fn alert_bot<'a>(st: &State, principal: &'a str, target: &'a str) -> &'a str {
    principal
        .strip_prefix("bot:")
        .filter(|c| st.telegram.as_ref().is_some_and(|gw| gw.reaches_owner(c)))
        .unwrap_or(target)
}

/// Whether a refused (caller, bot) pair may alert the owner now.
fn drop_alert_due(principal: &str, bot: &str) -> bool {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static LAST: Mutex<Option<HashMap<(String, String), Instant>>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let map = last.get_or_insert_with(HashMap::new);
    let key = (principal.to_string(), bot.to_string());
    let due = map
        .get(&key)
        .is_none_or(|t| t.elapsed() >= Duration::from_secs(DROP_ALERT_SECS));
    if due {
        map.insert(key, Instant::now());
    }
    due
}

/// Whether `ctx` may make the request: its route's permission
/// ([`route_perm`]) on its resource. A route the table does not name is the
/// owner's alone.
pub(super) fn permits(st: &State, ctx: &iam::Ctx, method: &str, path: &[String]) -> Gate {
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    let Some((perm, resource)) = route_perm(method, &p) else {
        let owner = ctx.principal == iam::OWNER && ctx.role_override.is_none();
        return if owner {
            Gate::Ok
        } else {
            Gate::Forbidden(Denial::plain(
                &ctx.principal,
                format!("{} may not call {method} /{}", ctx.principal, p.join("/")),
            ))
        };
    };
    type Checked = (bool, String, Option<String>, Option<&'static str>);
    let checked = super::reading(|| -> Result<Checked> {
        let conn = st.conn();
        let resource = match resource.strip_prefix("wake:") {
            Some(id) => {
                wake_bot(&conn, id)?.map_or_else(|| "*".to_string(), |b| format!("bot:{b}"))
            }
            None => resource,
        };
        let own = iam::acts_as(&conn, ctx)?;
        let ok = iam::check(&conn, ctx, perm, &resource)?;
        let policy = match resource.strip_prefix("bot:") {
            Some(bot) if !ok => Some(iam::reach_policy(&conn, bot)?),
            _ => None,
        };
        Ok((ok, resource, own, policy))
    });
    match checked {
        Ok((true, ..)) => Gate::Ok,
        Ok((false, resource, own, policy)) => {
            let need = iam::effective_perm(own.as_deref(), perm, &resource);
            let mut d = Denial {
                why: format!(
                    "{} lacks {need} on {resource}{}",
                    ctx.principal,
                    ctx.role_override
                        .as_deref()
                        .map(|r| format!(" (this credential carries only {r})"))
                        .unwrap_or_default()
                ),
                principal: ctx.principal.clone(),
                perm: Some(need),
                resource: Some(resource),
                policy,
            };
            if let Some(h) = d.hint(own.as_deref().unwrap_or(&ctx.principal)) {
                d.why = format!("{}; {h}", d.why);
            }
            Gate::Forbidden(d)
        }
        Err(e) => Gate::Forbidden(Denial::plain(
            &ctx.principal,
            format!("checking access: {e:#}"),
        )),
    }
}

/// The bot a queued wake belongs to.
fn wake_bot(conn: &rusqlite::Connection, id: &str) -> Result<Option<String>> {
    let Ok(id) = id.parse::<i64>() else {
        return Ok(None);
    };
    use rusqlite::OptionalExtension as _;
    Ok(conn
        .query_row(
            "SELECT b.name FROM bot_wakes w JOIN bots b ON b.id = w.bot_id WHERE w.id = ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?)
}

/// The boot ops token's context: the `ops` principal's bindings, with no
/// role override, so a permission bound to `ops` (`axe iam grant ops --perm
/// node.manage`) applies. Its seeded binding is `roles/ops.login_minter`, so
/// with no other binding it mints login links and nothing else.
fn ops_ctx() -> iam::Ctx {
    iam::Ctx {
        principal: iam::OPS.into(),
        role_override: None,
        task: None,
    }
}

/// The bearer half of the sign-in gate: the request's own credential and
/// the route it calls.
pub(super) fn bearer_gate(st: &State, req: &Request) -> Gate {
    match &req.auth(st).cred {
        Cred::Open => Gate::Ok,
        Cred::Token { enforce: false, .. } => Gate::Ok,
        Cred::Ops => permits(st, &ops_ctx(), &req.method, &req.path),
        Cred::Token { t, enforce: true } => permits(st, &t.ctx(), &req.method, &req.path),
        Cred::None => Gate::Unauthorized,
    }
}

/// The permission a route needs and the resource it acts on (`*`,
/// `bot:<name>` under `/api/bots/<name>`, or `wake:<id>` for a queued
/// wake, checked as its bot's). `None`: a route the table does not know,
/// the owner's alone; the unit test below fails for any route arm in the
/// server that is missing here.
///
/// On a bot (store doc harvis/docs/decisions/axe-chat-channel.md §3.2):
/// reads need `bot.read`; a wake `bot.reach`; Telegram (sends, history,
/// files), control, notes, board, schedules, subscriptions and the inbox
/// `bot.self`, which on another bot means `bot.control`
/// (`iam::effective_perm`); its access list `iam.admin` to change.
pub fn route_perm(method: &str, path: &[&str]) -> Option<(&'static str, String)> {
    let read = method == "GET";
    let resource = match path {
        ["api", "bots", name, ..] => format!("bot:{name}"),
        ["api", "bot-wakes", id, ..] if !read => format!("wake:{id}"),
        _ => "*".to_string(),
    };
    let perm = match path {
        // Pages and probes: the data they show comes from the API.
        [first, ..] if *first != "api" => "meta.read",
        [] => "meta.read",
        ["api", "version"] | ["api", "session" | "session-end"] => "meta.read",
        ["api", "login-links"] => "login_link.create",
        ["api", "tokens", ..] | ["api", "iam", ..] => "iam.admin",
        // Node lifecycle is the human's (store doc
        // harvis/docs/decisions/axe-principal-isolation.md §3.6): its own
        // permission, so an orchestrator may hold it without `iam.admin`.
        ["api", "nodes", ..] if read => "stats.read",
        ["api", "nodes", ..] => "node.manage",
        ["api", "dispatcher"] => "stats.read",
        ["api", "dispatcher", "admission" | "services" | "log-catalog" | "upgrade" | "runtime-alert"
        | "service-notice" | "adopt-logs"] => "dispatcher.report",
        ["api", "dispatcher", ..] => "dispatcher.claim",
        ["api", "admission", "lapsed"] => "dispatcher.report",
        // Security config (store doc
        // harvis/docs/decisions/axe-principal-isolation.md §3.5): any
        // signed-in principal reads it; only the human changes it.
        ["api", "admission" | "runtimes" | "runtime-config" | "rules" | "routing" | "repos" | "setup", ..]
            if read =>
        {
            "stats.read"
        }
        ["api", "admission", ..] => "admission.manage",
        // Bot creation is the human's alone (store doc
        // harvis/docs/decisions/axe-principal-isolation.md §3.5). An
        // approval is a task write like any other: the owned-work gate
        // decides (harvis/docs/decisions/axe-channel-approvals.md).
        ["api", "bots"] if !read => "iam.admin",
        ["api", "tasks", ..] | ["api", "claim"] | ["api", "runs", ..] | ["api", "sessions", ..] => {
            "task.rw"
        }
        ["api", "docs" | "store", ..] => "doc.rw",
        ["api", "blobs", ..] => "blob.rw",
        ["api", "bots", _, "services", ..] | ["api", "services", ..] => "service.manage",
        ["api", "bots", _, "access"] if read => "bot.read",
        ["api", "bots", _, "access"] => "iam.admin",
        ["api", "bots", _, "wakes"] if !read => "bot.reach",
        ["api", "bots", _, "tg", ..] => "bot.self",
        // A voice input's audio, as a Telegram file is.
        ["api", "bots", _, "wakes", _, "voice"] => "bot.self",
        ["api", "bots", ..] | ["api", "bot-runs" | "bot-wakes", ..] | ["api", "channels"]
            if read =>
        {
            "bot.read"
        }
        ["api", "bots", ..] | ["api", "bot-runs" | "bot-wakes", ..] | ["api", "channels"] => {
            "bot.self"
        }
        ["api", "runtimes", ..] | ["api", "runtime-config"] => "runtime.manage",
        ["api", "goals", ..] => "goal.rw",
        ["api", "routines", ..] => "routine.rw",
        ["api", "rules", ..] | ["api", "routing"] => "rule.rw",
        ["api", "repos", ..] => "repo.rw",
        ["api", "forms", ..] => "form.rw",
        ["api", "asks", ..] => "ask.rw",
        ["api", "tunnels", ..] | ["api", "node", "tunnels"] => "tunnel.rw",
        ["api", "labels", _, "rename"] => "label.rename",
        ["api", "setup", ..] => "setup.rw",
        // Membership is checked per chat (`messaging`).
        ["api", "chats", ..] => "chat.member",
        // A principal's own subscriptions and notifications (store doc
        // harvis/docs/decisions/axe-desktop-notifications-design.md §1):
        // the principal is checked per request (`notify_api`) and, on a
        // write, by the owned-work gate (`Work::Principal`).
        ["api", "subscriptions" | "notifications" | "notification-sinks", ..] if read => "bot.read",
        ["api", "subscriptions" | "notifications" | "notification-sinks", ..] => "bot.self",
        // Preview cards of chat refs; a chat ref resolves per membership.
        ["api", "refs"] => "chat.member",
        ["api", "owner", "identities", ..] => "owner.identity",
        ["api", "usage", "ingest"] => "usage.rw",
        ["api", "backup"] => "backup",
        ["api", "stats", ..]
        | ["api", "overview"]
        | ["api", "views", _]
        | ["api", "node", ..]
        | ["api", "config"]
        | ["api", "usage", "catalog"]
        | ["api", "stream"]
        | ["api", "chat", "ws"] => "stats.read",
        _ => return None,
    };
    Some((perm, resource))
}

/// What a write changes (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §2): shared content any
/// bot may write, owned work that only its owner (or the human) changes,
/// or security config. Every non-GET route has one ([`route_class`]; the
/// route coverage test below), so no new route skips the owner check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Collaboration,
    Work,
    Security,
}

/// The owned item a work route changes ([`work_of`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work<'a> {
    /// An existing task, by id.
    Task(&'a str),
    NewTask,
    /// The legacy `POST /api/claim`: whichever task is next.
    AnyTask,
    Goal(&'a str),
    NewGoal,
    Routine(&'a str),
    NewRoutine,
    /// A service by name, or under a bot's route.
    Service {
        bot: Option<&'a str>,
        name: &'a str,
    },
    Tunnel(&'a str),
    NewTunnel,
    /// A selection rule by id (`rules.owner`: a bot's, or the human's).
    Rule(&'a str),
    /// A new selection rule: a bot adds only one for its own work
    /// (`rule::check_bot_rule`).
    NewRule,
    /// A bot's own configuration, notes, board, schedules, subscriptions
    /// and wakes: [`route_perm`]'s `bot:<name>` resource is its owner check
    /// (`bot.self`, which on another bot needs `bot.control`).
    Bot,
    /// A principal's subscriptions, notifications and delivery
    /// subscribers: the body's `principal` (none: the caller's own).
    Principal,
}

/// The owned item a write changes; `None` for reads and for routes that
/// change no owned work.
pub fn work_of<'a>(method: &str, path: &[&'a str]) -> Option<Work<'a>> {
    if method == "GET" {
        return None;
    }
    Some(match *path {
        ["api", "tasks"] => Work::NewTask,
        ["api", "tasks", id, ..] => Work::Task(id),
        ["api", "claim"] => Work::AnyTask,
        ["api", "goals"] => Work::NewGoal,
        ["api", "goals", name, ..] => Work::Goal(name),
        ["api", "routines"] => Work::NewRoutine,
        ["api", "routines", id, ..] => Work::Routine(id),
        ["api", "services", name, ..] => Work::Service { bot: None, name },
        ["api", "bots", bot, "services", name, ..] => Work::Service {
            bot: Some(bot),
            name,
        },
        ["api", "tunnels"] => Work::NewTunnel,
        ["api", "tunnels", id, ..] => Work::Tunnel(id),
        ["api", "rules"] => Work::NewRule,
        ["api", "rules", id, "remove"] => Work::Rule(id),
        ["api", "subscriptions" | "notifications" | "notification-sinks", ..] => Work::Principal,
        ["api", "bots", _, "access" | "channels" | "wakes", ..] => return None,
        ["api", "bots", _, ..] | ["api", "bot-wakes", ..] | ["api", "bot-runs", ..] => Work::Bot,
        _ => return None,
    })
}

/// The class of a write ([`Class`]); `None` for a read or a route this
/// table does not know (the route coverage test fails for any write route
/// missing here).
pub fn route_class(method: &str, path: &[&str]) -> Option<Class> {
    if method == "GET" {
        return None;
    }
    if work_of(method, path).is_some() {
        return Some(Class::Work);
    }
    Some(match path {
        // Shared content and talking to other bots.
        ["api", "docs" | "store" | "blobs" | "chats" | "asks", ..]
        | ["api", "refs"]
        | ["api", "bots", _, "wakes"] => Class::Collaboration,
        // The human's: credentials, nodes, routing, a bot's channels and
        // secrets, bot creation (`iam::BOT_PERMS` holds none of their
        // permissions; forms take only the caller's own bot or task,
        // [`security_gate`]).
        ["api", "login-links" | "tokens" | "iam" | "dispatcher" | "admission" | "nodes", ..]
        | ["api", "runtimes" | "runtime-config" | "rules" | "routing" | "repos", ..]
        | ["api", "labels" | "setup" | "owner" | "usage" | "forms", ..]
        | ["api", "backup" | "session-end" | "bots" | "channels"]
        | ["api", "bots", _, "access" | "channels", ..] => Class::Security,
        _ => return None,
    })
}

/// The principal whose work a bot or task run credential changes freely:
/// a bot's own `bot:<name>`; a task run's task owner (the run acts for
/// it, `iam::acts_as`). `None`: no work of its own.
fn work_self(conn: &rusqlite::Connection, ctx: &iam::Ctx) -> Result<Option<String>> {
    if ctx.principal.starts_with("bot:") {
        return Ok(Some(ctx.principal.clone()));
    }
    let Some(task) = ctx.task.filter(|_| ctx.principal == iam::AGENT) else {
        return Ok(None);
    };
    task_owner(conn, task)
}

/// The owner a bot or task run credential's new work gets when the request
/// names none ([`work_self`]); `None` for any other caller.
pub(super) fn own_work_owner(st: &State, req: &Request) -> Option<String> {
    let Cred::Token { t, .. } = &req.auth(st).cred else {
        return None;
    };
    if iam::kind_of(&t.principal) != "bot" {
        return None;
    }
    super::reading(|| work_self(&st.conn(), &t.ctx()))
        .ok()
        .flatten()
}

fn task_owner(conn: &rusqlite::Connection, id: i64) -> Result<Option<String>> {
    use rusqlite::OptionalExtension as _;
    Ok(conn
        .query_row("SELECT owner FROM tasks WHERE id=?1", [id], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten()
        .filter(|o| !o.is_empty()))
}

/// A tunnel owner as a work owner: `task:<N>` is that task's owner.
fn tunnel_owner(conn: &rusqlite::Connection, owner: &str) -> Result<Option<String>> {
    match owner.strip_prefix("task:").map(str::parse::<i64>) {
        Some(Ok(id)) => task_owner(conn, id),
        Some(Err(_)) => Ok(None),
        None => Ok(Some(owner.to_string())),
    }
}

/// A refused change to owned work: whose it is and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct NotYours {
    pub owner: String,
    pub target: String,
    pub why: String,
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

/// Whether `ctx` (a bot or task run) may change work `work`, given the
/// request body: its own, or another bot's with `bot.control` on that bot
/// (the human's to grant). Store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.2.
pub(super) fn work_denial(
    conn: &rusqlite::Connection,
    ctx: &iam::Ctx,
    method: &str,
    path: &[&str],
    work: &Work,
    body: &serde_json::Value,
) -> Result<Option<NotYours>> {
    let me = work_self(conn, ctx)?;
    let may = |owner: &str| -> Result<bool> {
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
    let field = |v: &serde_json::Value, k: &str| -> Option<String> {
        v.get(k)
            .and_then(|o| o.as_str())
            .map(str::trim)
            .filter(|o| !o.is_empty())
            .map(String::from)
    };
    // Work made for (or moved to) another principal: the new owner's call.
    let give = |owner: Option<String>, what: &str| -> Result<Option<NotYours>> {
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
    let action = path.get(3).copied().unwrap_or(match method {
        "DELETE" => "remove",
        _ => "change",
    });
    Ok(match *work {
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
        Work::NewTask => give(field(body, "owner"), "create a task")?,
        Work::AnyTask => Some(refuse(
            "the node".into(),
            "the next task".into(),
            "claim a task (the node claims tasks)".into(),
        )),
        Work::Task(id) => {
            let Ok(n) = id.parse::<i64>() else {
                return Ok(None);
            };
            let Some(owner) = task_owner(conn, n)? else {
                return Ok(None);
            };
            if !may(&owner)? {
                let what = match action {
                    "notes" => format!("post notes on task {n}"),
                    "artifacts" => format!("add artifacts to task {n}"),
                    "change" => format!("change task {n}"),
                    a => format!("{a} task {n}"),
                };
                Some(refuse(owner, format!("task {n}"), what))
            } else if method == "PATCH" {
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
            use rusqlite::OptionalExtension as _;
            let Some((id, owner)) = conn
                .query_row("SELECT id, owner FROM goals WHERE name=?1", [name], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
                })
                .optional()?
            else {
                return Ok(None);
            };
            let mine = me.as_deref().and_then(|m| m.strip_prefix("bot:"));
            // Linked bots record progress; a bot joins or leaves itself.
            let linked = || -> Result<bool> {
                Ok(conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM goal_bots gb JOIN bots b ON b.id=gb.bot_id
                      WHERE gb.goal_id=?1 AND b.name=?2)",
                    rusqlite::params![id, mine.unwrap_or("")],
                    |r| r.get(0),
                )?)
            };
            let shared = match action {
                "events" => mine.is_some() && linked()?,
                "join" | "leave" => mine.is_some() && field(body, "bot").as_deref() == mine,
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
                // As `service::declare` gets it from the route (server.rs).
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
        Work::NewRule => {
            // Only a rule for the caller's own work; the runtimes it uses
            // are checked where the node's report is (server.rs).
            let Some(o) = me.filter(|m| m.starts_with("bot:")) else {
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
            let rule = body
                .get("rule")
                .cloned()
                .and_then(|r| serde_json::from_value::<axe_core::rule::NewRule>(r).ok());
            rule.and_then(|r| axe_core::rule::check_bot_rule(&o, &r))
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
            (!may(&owner)?)
                .then(|| refuse(owner, format!("rule {n}"), format!("{action} rule {n}")))
        }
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

/// The owned-work gate (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.2, rollout step 3):
/// a bot or task run credential changing another principal's work. With
/// `[server] owned_work = "enforce"` (default) it is refused (403, with how
/// to ask the owner in chat); with `"audit"` it goes through. Either way an
/// `iam_events` row records it (`deny` or `would_deny`).
pub(super) fn work_gate(st: &State, req: &Request) -> Option<Response> {
    let Cred::Token { t, enforce: true } = &req.auth(st).cred else {
        return None;
    };
    if iam::kind_of(&t.principal) != "bot" {
        return None;
    }
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    if route_class(&req.method, &path) != Some(Class::Work) {
        return None;
    }
    let work = work_of(&req.method, &path)?;
    if work == Work::Bot {
        return None;
    }
    let body: serde_json::Value = if req.body.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&req.body).unwrap_or_default()
    };
    let ctx = t.ctx();
    let enforce = st.cfg.server.owned_work == crate::config::OwnedWork::Enforce;
    let found = super::reading(|| work_denial(&st.conn(), &ctx, &req.method, &path, &work, &body));
    let no = match found {
        Ok(None) => return None,
        Ok(Some(no)) => no,
        Err(e) => {
            axe_core::warn!("axe server: owned-work check: {e:#}");
            if !enforce {
                return None;
            }
            let body = json!({"error": format!("checking who owns this work: {e:#}")});
            return Some(Response {
                status: 403,
                body: serde_json::to_vec(&body).unwrap_or_default(),
            });
        }
    };
    let kind = if enforce { "deny" } else { "would_deny" };
    let detail = json!({"principal": t.principal, "owner": no.owner, "method": req.method,
        "route": crate::metrics::route(&req.path), "path": format!("/{}", path.join("/")),
        "mode": if enforce { "enforce" } else { "audit" }});
    let now = crate::remote::epoch();
    let by = req.auth(st).by();
    if let Err(e) = iam::record(
        &st.conn(),
        &by,
        kind,
        &no.target,
        &detail,
        Some(&no.why),
        now,
    ) {
        axe_core::warn!("axe server: owned-work {kind}: {e:#}");
    }
    if !enforce {
        axe_core::info!("axe server: owned work (audit): {}", no.why);
        return None;
    }
    let mut body = json!({"error": no.why, "missing_perm": "bot.control", "owner": no.owner});
    if no.owner.starts_with("bot:") {
        body["blocked_by"] = json!(no.owner);
    }
    Some(Response {
        status: 403,
        body: serde_json::to_vec(&body).unwrap_or_default(),
    })
}

/// The bot settings that change what a bot executes or with what: its
/// runtime and backup runtime, the repos cloned into its runs, its labels
/// (which pick rules, skills and docs) and its node. Only the human sets them
/// (store doc harvis/docs/decisions/axe-principal-isolation.md §2, §3.5).
pub const EXEC_BOT_FIELDS: [&str; 6] = [
    "agent",
    "backup",
    "repos",
    "add_labels",
    "remove_labels",
    "node",
];

/// Why a bot or task run credential may not make a security-config write
/// the route table leaves open to it (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.5): a bot's
/// executable settings ([`EXEC_BOT_FIELDS`]) and channels, and a form for
/// anything but its own bot or task (or the owner's reply key), sent from
/// any bot but its own. `None`: allowed. The second value is what it
/// targets, for the audit record.
pub(super) fn security_denial(
    conn: &rusqlite::Connection,
    ctx: &iam::Ctx,
    method: &str,
    path: &[&str],
    body: &serde_json::Value,
) -> Result<Option<(String, String)>> {
    let who = &ctx.principal;
    let owner_sets = "only the owner changes it (the portal, or the owner's own CLI)";
    match (method, path) {
        ("PATCH", ["api", "bots", name]) => {
            let fields: Vec<&str> = EXEC_BOT_FIELDS
                .into_iter()
                .filter(|f| match body.get(*f) {
                    None | Some(serde_json::Value::Null) => false,
                    // An empty label change changes nothing; an empty
                    // `repos` clears them.
                    Some(serde_json::Value::Array(a)) => !a.is_empty() || *f == "repos",
                    Some(_) => true,
                })
                .collect();
            if fields.is_empty() {
                return Ok(None);
            }
            let why = format!(
                "{who} may not change bot {name}'s {}: a bot's runtime, repos and labels are security settings; {owner_sets}",
                fields.join(", ")
            );
            Ok(Some((why, format!("bot:{name}"))))
        }
        (m, ["api", "bots", name, "channels", ..]) if m != "GET" => {
            let why = format!(
                "{who} may not change bot {name}'s channels: a bot's channels are security settings; {owner_sets}"
            );
            Ok(Some((why, format!("bot:{name}"))))
        }
        ("POST", ["api", "forms"]) => {
            use crate::sealed::Target;
            #[derive(Deserialize)]
            struct Ask {
                request: crate::sealed::Request,
                bot: Option<String>,
            }
            // A body that does not parse is the handler's 400.
            let Ok(ask) = serde_json::from_value::<Ask>(body.clone()) else {
                return Ok(None);
            };
            let me = work_self(conn, ctx)?;
            let mine = |p: String| me.as_deref() == Some(p.as_str());
            let target = ask.request.target.describe();
            let allowed = match &ask.request.target {
                Target::Bot { bot } => mine(format!("bot:{bot}")),
                Target::Task { task } => {
                    ctx.task == Some(*task)
                        || task_owner(conn, *task)?.is_some_and(|o| me.as_deref() == Some(&o))
                }
                Target::Reply => true,
                Target::Git { .. } | Target::Runtime { .. } => false,
            };
            if !allowed {
                let why = format!(
                    "{who} may not ask for a form for {target}: a bot asks only for its own bot's or task's secrets; {owner_sets}"
                );
                return Ok(Some((why, "form".into())));
            }
            let own_bot = me.as_deref().and_then(|m| m.strip_prefix("bot:"));
            match (own_bot, ask.bot.as_deref()) {
                (Some(own), Some(sender)) if own != sender => {
                    let why = format!(
                        "{who} may not send a form from bot {sender}: a bot's forms go from its own bot ({own})"
                    );
                    Ok(Some((why, format!("bot:{sender}"))))
                }
                _ => Ok(None),
            }
        }
        _ => Ok(None),
    }
}

/// Refuses a bot or task run credential's write to security config the
/// route table leaves open to it ([`security_denial`]): a 403, recorded as
/// an `iam_events` `deny`. No owner alert: the caller learns why at once.
pub(super) fn security_gate(st: &State, req: &Request) -> Option<Response> {
    let Cred::Token { t, enforce: true } = &req.auth(st).cred else {
        return None;
    };
    if iam::kind_of(&t.principal) != "bot" || req.method == "GET" {
        return None;
    }
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    if route_class(&req.method, &path) != Some(Class::Security)
        && !matches!(path.as_slice(), ["api", "bots", _])
    {
        return None;
    }
    let body: serde_json::Value = if req.body.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&req.body).unwrap_or_default()
    };
    let ctx = t.ctx();
    let found = super::reading(|| security_denial(&st.conn(), &ctx, &req.method, &path, &body));
    let (why, target) = match found {
        Ok(None) => return None,
        Ok(Some(d)) => d,
        Err(e) => (
            format!("checking security config access: {e:#}"),
            "*".into(),
        ),
    };
    let detail = json!({"principal": t.principal, "method": req.method,
        "route": crate::metrics::route(&req.path), "path": format!("/{}", path.join("/")),
        "class": "security"});
    let by = req.auth(st).by();
    let now = crate::remote::epoch();
    if let Err(e) = iam::record(&st.conn(), &by, "deny", &target, &detail, Some(&why), now) {
        axe_core::warn!("axe server: security deny: {e:#}");
    }
    let body = json!({"error": why, "missing_perm": "iam.admin"});
    Some(Response {
        status: 403,
        body: serde_json::to_vec(&body).unwrap_or_default(),
    })
}

/// Who queues a wake, as far as the cross-bot rule cares ([`wake_gate`]).
/// A task run is its task's owner bot's work (`iam::acts_as`).
#[derive(Debug, PartialEq, Eq)]
enum Waker {
    /// The owner, the node or an operator: wakes any bot.
    Anyone,
    /// A bot (`bot:<name>`).
    Bot(String),
    /// A task run of a task this bot owns (`bot:<name>`).
    Task(String),
    /// A task run whose task no bot owns.
    Agent,
}

/// The [`Waker`] of a wake request: a `tokens` credential's principal (a
/// task run as its task's owner bot, `iam::acts_as`); on an open server
/// (`--no-auth`), the body's self-declared actor (a task run's session
/// names its task); a browser session is the owner.
fn waker(conn: &rusqlite::Connection, cred: &Cred, body: &serde_json::Value) -> Result<Waker> {
    use rusqlite::OptionalExtension as _;
    let principal = match cred {
        Cred::Token { t, .. } => {
            if t.principal == iam::AGENT {
                return Ok(match iam::acts_as(conn, &t.ctx())? {
                    Some(bot) => Waker::Task(bot),
                    None => Waker::Agent,
                });
            }
            t.principal.clone()
        }
        Cred::Open => body["actor"].as_str().unwrap_or_default().to_string(),
        Cred::Ops | Cred::None => return Ok(Waker::Anyone),
    };
    if principal.starts_with("bot:") {
        return Ok(Waker::Bot(principal));
    }
    if principal != iam::AGENT {
        return Ok(Waker::Anyone);
    }
    let session = body["session"].as_str().filter(|s| !s.is_empty());
    let owner: Option<String> = match session {
        Some(s) => conn
            .query_row(
                "SELECT t.owner FROM runs r JOIN tasks t ON t.id = r.task_id
                 WHERE r.session_id = ?1 ORDER BY r.id DESC LIMIT 1",
                [s],
                |r| r.get(0),
            )
            .optional()?
            .flatten(),
        None => None,
    };
    Ok(match owner.filter(|o| o.starts_with("bot:")) {
        Some(bot) => Waker::Task(bot),
        None => Waker::Agent,
    })
}

/// Why `waker` may not wake bot `target` (store doc
/// harvis/docs/decisions/axe-chat-model.md §3, changes 1 and 4): a bot
/// wakes only itself, a task run only its task's owner bot; bots ask each
/// other in chat. `None`: allowed.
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

/// Refuses a wake naming another bot
/// ([`wake_refusal`]): a plain 403 with the `axe chat send` hint, recorded
/// as an `iam_events` `deny` and logged, with no owner alert. It runs before
/// the route's permission check, so a caller without `bot.reach` learns the
/// same thing.
pub(super) fn wake_gate(st: &State, req: &Request) -> Option<Response> {
    if req.method != "POST" {
        return None;
    }
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    let ["api", "bots", target, "wakes"] = path.as_slice() else {
        return None;
    };
    let body: serde_json::Value = serde_json::from_slice(&req.body).unwrap_or_default();
    let cred = &req.auth(st).cred;
    let why = match super::reading(|| waker(&st.conn(), cred, &body)) {
        Ok(w) => wake_refusal(&w, target)?,
        Err(e) => format!("checking who wakes bot {target}: {e:#}"),
    };
    axe_core::info!("axe server: wake refused: {why}");
    let by = req.auth(st).by();
    let detail = json!({"method": req.method, "path": format!("/{}", req.path.join("/")),
        "class": "cross_bot_wake"});
    let now = crate::remote::epoch();
    let target = format!("bot:{target}");
    if let Err(e) = iam::record(&st.conn(), &by, "deny", &target, &detail, Some(&why), now) {
        axe_core::warn!("axe server: wake deny: {e:#}");
    }
    let body = json!({"error": why, "blocked_by": target});
    Some(Response {
        status: 403,
        body: serde_json::to_vec(&body).unwrap_or_default(),
    })
}

/// The dispatcher id a node route names: the WebSocket link's `id`, an
/// operation's `dispatcher`, the other node routes' `id`. `None`: not a
/// node route, or one that names no node.
fn named_node(req: &Request) -> Option<String> {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    let body = || -> serde_json::Value { serde_json::from_slice(&req.body).unwrap_or_default() };
    let id = match (req.method.as_str(), path.as_slice()) {
        ("GET", ["api", "dispatcher", "connect"]) => req.query("id").map(String::from),
        ("POST", ["api", "dispatcher", "operation"]) => {
            body()["dispatcher"].as_str().map(String::from)
        }
        (
            "POST",
            ["api", "dispatcher", "register" | "recovery" | "reconcile" | "log-catalog" | "admission" | "adopt-logs"
            | "services" | "service-token"],
        ) => body()["id"].as_str().map(String::from),
        _ => None,
    }?;
    Some(node_bind::of_dispatcher(&id))
}

/// Why the request's credential may not speak for `node`: a node key bound
/// to another node, or (once `node` is enrolled with a key of its own) any
/// credential but that key and the owner's. `None`: it may.
fn node_identity_denial(
    conn: &rusqlite::Connection,
    cred: &Cred,
    node: &str,
    now: i64,
) -> Result<Option<String>> {
    let bound = match cred {
        Cred::Token { t, .. } => {
            if let Some(b) = node_bind::key_node(conn, t.id)? {
                return Ok((b != node).then(|| format!("this key speaks for {b}, not {node}")));
            }
            if iam::kind_of(&t.principal) == "owner" {
                return Ok(None);
            }
            "a key not bound to it"
        }
        Cred::Open => "an open server",
        Cred::Ops | Cred::None => return Ok(None),
    };
    Ok(node_bind::enrolled(conn, node, now)?
        .then(|| format!("{node} is enrolled with its own key; {bound} does not speak for it")))
}

/// The node identity gate (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §3.3, rollout step 5):
/// a node route naming a node its credential does not speak for
/// ([`node_identity_denial`]). With `[server] node_binding = "enforce"` it
/// is refused (403); with `"audit"` (default) it goes through. Either way
/// an `iam_events` row records it (`deny` or `would_deny`).
pub(super) fn node_gate(st: &State, req: &Request) -> Option<Response> {
    let node = named_node(req)?;
    let enforce = st.cfg.server.node_binding == crate::config::NodeBinding::Enforce;
    let cred = &req.auth(st).cred;
    let now = crate::remote::epoch();
    let why = match super::reading(|| node_identity_denial(&st.conn(), cred, &node, now)) {
        Ok(None) => return None,
        Ok(Some(why)) => why,
        Err(e) => {
            axe_core::warn!("axe server: node identity check: {e:#}");
            if !enforce {
                return None;
            }
            format!("checking which node this credential speaks for: {e:#}")
        }
    };
    let kind = if enforce { "deny" } else { "would_deny" };
    let detail = json!({"method": req.method, "route": crate::metrics::route(&req.path),
        "node": node, "class": "node", "mode": if enforce { "enforce" } else { "audit" }});
    let by = req.auth(st).by();
    if let Err(e) = iam::record(&st.conn(), &by, kind, &node, &detail, Some(&why), now) {
        axe_core::warn!("axe server: node identity {kind}: {e:#}");
    }
    if !enforce {
        axe_core::info!("axe server: node binding (audit): {why}");
        return None;
    }
    let body = json!({"error": why, "node": node});
    Some(Response {
        status: 403,
        body: serde_json::to_vec(&body).unwrap_or_default(),
    })
}

/// The node a node route's caller runs work for ([`node_bind::Scope`]):
/// its key's node, else the dispatcher id it names.
pub(super) fn node_scope(st: &State, req: &Request, dispatcher: &str) -> Result<node_bind::Scope> {
    let auth = req.auth(st);
    let key = match &auth.cred {
        Cred::Token { t, .. } => super::reading(|| node_bind::key_node(&st.conn(), t.id))?,
        _ => None,
    };
    Ok(node_bind::Scope {
        node: key.unwrap_or_else(|| node_bind::of_dispatcher(dispatcher)),
        enforce: st.cfg.server.node_binding == crate::config::NodeBinding::Enforce,
        by: auth.by(),
    })
}

/// Whether the request's credential is a node's (`node:*`): its `POST
/// /api/claim` takes only work bound to its node.
pub(super) fn node_caller(req: &Request, st: &State) -> bool {
    matches!(&req.auth(st).cred, Cred::Token { t, .. } if iam::kind_of(&t.principal) == "node")
}

/// `/api/tokens`: list, mint and revoke tokens (`iam.admin`, the owner's).
/// A minted secret is in the reply once and never again.
pub(super) fn tokens_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let now = crate::remote::epoch();
    match (req.method.as_str(), path) {
        ("GET", ["api", "tokens"]) => {
            let all = req.flag("all");
            let kind = req.query("kind");
            if let Some(k) = kind {
                if !iam::KINDS.contains(&k) {
                    return Err(HttpError(400, format!("unknown token kind {k:?}")).into());
                }
            }
            let mut list = iam::list(&st.conn(), all, kind, now)?;
            // Run tokens are the node's, one per live run, and one-time
            // codes are not keys: listed only by kind.
            if kind.is_none() {
                list.retain(|t| {
                    ![iam::RUN, iam::LOGIN_LINK, iam::PAIRING].contains(&t.kind.as_str())
                });
            }
            // The caller's own credential, so a page can mark "this session".
            let current = match &req.auth(st).cred {
                Cred::Token { t, .. } => Some(t.id),
                _ => super::session_token(st, req).map(|t| t.id),
            };
            // Each token's effective access (task 3371), as `iam::check` decides.
            let conn = st.conn();
            let access = list
                .iter()
                .map(|t| iam::key_access(&conn, t))
                .collect::<Result<Vec<_>>>()?;
            drop(conn);
            ok(
                200,
                &json!({"tokens": list, "current": current, "access": access}),
            )
        }
        ("POST", ["api", "tokens"]) => {
            #[derive(Deserialize)]
            struct New {
                label: Option<String>,
                role: Option<String>,
                /// Seconds; omitted: no expiry.
                ttl: Option<i64>,
                /// A node key: the node it speaks for (`node_bind.rs`).
                node: Option<String>,
                #[serde(flatten)]
                _who: super::Who,
            }
            let b: New = req.json()?;
            let node = match b.node.as_deref().filter(|n| !n.trim().is_empty()) {
                Some(n) => Some(node_bind::parse(n).map_err(|e| HttpError(400, format!("{e:#}")))?),
                None => None,
            };
            if node.as_deref() == Some(node_bind::DEFAULT) {
                return Err(
                    HttpError(400, "a node key names its node's id, not default".into()).into(),
                );
            }
            let label = b
                .label
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty());
            let role = b.role.filter(|r| r != iam::ROLE_OWNER);
            // A key for a node enrolls it (as `axe node add` does).
            if let Some(n) = node.as_deref().and_then(node_bind::dispatcher_of) {
                node_bind::enroll(&st.conn(), n).map_err(|e| HttpError(409, format!("{e:#}")))?;
            }
            let new = iam::NewToken {
                principal: node.clone().unwrap_or_else(|| iam::OWNER.into()),
                kind: iam::API_KEY.into(),
                label,
                role_override: if node.is_some() { None } else { role },
                ttl: b.ttl,
                node,
                ..Default::default()
            };
            let by = super::request_by(st, req);
            let (token, secret) = iam::mint(&st.conn(), &new, &by, now)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(201, &json!({"token": token, "secret": secret}))
        }
        // Connect Axe Desktop (task 3715): the owner's 10-minute,
        // single-use pairing code, as a code and an `axe-desktop://` link.
        // Only the owner pairs: an operator or a bot holding `iam.admin`
        // still gets 403.
        ("POST", ["api", "tokens", "pairing"]) => {
            let owner = match &req.auth(st).cred {
                Cred::Open => true,
                Cred::Token { t, .. } => t.principal == iam::OWNER,
                Cred::Ops => false,
                Cred::None => {
                    super::session_token(st, req).is_none_or(|t| t.principal == iam::OWNER)
                }
            };
            if !owner {
                return Err(HttpError(403, "only the owner mints a pairing code".into()).into());
            }
            let by = super::request_by(st, req);
            let (code, secret) = iam::mint_pairing(&st.conn(), &by, now)?;
            let server = st.links().portal();
            let link = server.as_deref().map(|s| {
                format!(
                    "axe-desktop://connect?server={}&pair={secret}",
                    crate::channel::pct_encode(s)
                )
            });
            ok(
                201,
                &json!({"id": code.id, "code": secret, "expires_at": code.expires_at,
                    "server": server, "link": link}),
            )
        }
        // No credential: the code is one (`server::gate`). Every refusal
        // says the same; failures are rate-limited server-wide.
        ("POST", ["api", "tokens", "pairing", "redeem"]) => {
            #[derive(Deserialize)]
            struct Redeem {
                code: String,
                label: Option<String>,
            }
            if let Err(retry) = st.pair_attempts.check(now) {
                let body = json!({"error": "too many pairing attempts: retry later",
                    "retry_after": retry});
                return Ok(Some(Response {
                    status: 429,
                    body: serde_json::to_vec(&body)?,
                }));
            }
            let b: Redeem = match req.json() {
                Ok(b) => b,
                Err(_) => {
                    st.pair_attempts.failed(now);
                    return Err(HttpError(400, "a pairing code is needed".into()).into());
                }
            };
            // Bound first: the connection guard must not outlive this line
            // (the refusal below writes its audit row on the same one).
            let redeemed = iam::redeem_pairing(&st.conn(), b.code.trim(), b.label.as_deref(), now)?;
            match redeemed {
                Some((token, secret)) => {
                    axe_core::info!("axe server: pairing code redeemed (key {})", token.id);
                    ok(201, &json!({"token": token, "secret": secret}))
                }
                None => {
                    st.pair_attempts.failed(now);
                    let by = iam::By {
                        token_id: None,
                        actor: "pairing".into(),
                    };
                    iam::record(
                        &st.conn(),
                        &by,
                        "pair_refuse",
                        "token:*",
                        &json!({}),
                        None,
                        now,
                    )?;
                    Err(HttpError(400, "invalid pairing code".into()).into())
                }
            }
        }
        ("DELETE", ["api", "tokens", id]) => {
            #[derive(Deserialize, Default)]
            struct Why {
                why: Option<String>,
            }
            let id: i64 = id
                .parse()
                .map_err(|_| HttpError(400, format!("invalid token id {id:?}")))?;
            let b: Why = if req.body.is_empty() {
                Why::default()
            } else {
                serde_json::from_slice(&req.body).unwrap_or_default()
            };
            let by = super::request_by(st, req);
            let conn = st.conn();
            if iam::get(&conn, id)?.is_none() {
                return Err(HttpError(404, format!("no token {id}")).into());
            }
            ok(200, &iam::revoke(&conn, id, &by, b.why.as_deref(), now)?)
        }
        _ => return Ok(None),
    }
    .map(Some)
}

/// Who a request is, for an IAM write: its credential's principal (a
/// portal session's, or the owner's on an open server).
fn caller(st: &State, req: &Request) -> iam::Ctx {
    match &req.auth(st).cred {
        Cred::Token { t, .. } => t.ctx(),
        Cred::Ops => ops_ctx(),
        Cred::None => match super::session_token(st, req) {
            Some(t) => t.ctx(),
            None => iam::Ctx {
                principal: iam::OWNER.into(),
                ..iam::Ctx::default()
            },
        },
        Cred::Open => iam::Ctx {
            principal: iam::OWNER.into(),
            ..iam::Ctx::default()
        },
    }
}

/// Lets every local bot reach (wake, message) the new bot `name`: the
/// `group:local_bots` `bot.reach` binding on `bot:<name>` that `bot add`
/// adds unless asked for an owner-only bot. No owner notice: the owner is
/// the one adding the bot.
pub(super) fn open_to_local_bots(st: &State, req: &Request, name: &str, now: i64) -> Result<()> {
    iam::grant(
        &st.conn(),
        &caller(st, req),
        &super::request_by(st, req),
        iam::LOCAL_BOTS,
        false,
        "bot.reach",
        &format!("bot:{name}"),
        Some("bot add: local bots reach it by default"),
        now,
    )?;
    Ok(())
}

/// A binding change's body: a role or a single permission for `principal`
/// on `resource` (default `*`).
#[derive(Deserialize)]
struct BindingBody {
    principal: String,
    role: Option<String>,
    perm: Option<String>,
    resource: Option<String>,
    why: Option<String>,
    #[serde(flatten)]
    _who: super::Who,
}

/// `principal` as the access sugar takes it: `local_bots` is the group, a
/// bare name a bot.
fn access_principal(p: &str) -> String {
    match p.trim() {
        "local_bots" => iam::LOCAL_BOTS.into(),
        p if p.contains(':') || p == iam::AGENT => p.into(),
        p => format!("bot:{p}"),
    }
}

/// Adds or removes one binding (`iam.admin`, checked again by `iam`) and,
/// when it changed something, tells the owner once on the bot's channel (a
/// binding on `bot:<name>`), else on the ops bot's.
#[allow(clippy::too_many_arguments)]
fn change_binding(
    st: &State,
    req: &Request,
    add: bool,
    principal: &str,
    role: bool,
    name: &str,
    resource: &str,
    why: Option<&str>,
) -> Result<Response> {
    let now = crate::remote::epoch();
    let ctx = caller(st, req);
    let by = super::request_by(st, req);
    let f = if add { iam::grant } else { iam::ungrant };
    let changed = f(
        &st.conn(),
        &ctx,
        &by,
        principal,
        role,
        name,
        resource,
        why,
        now,
    )
    .map_err(|e| {
        let status = if format!("{e}").contains("lacks iam.admin") {
            403
        } else {
            400
        };
        HttpError(status, format!("{e:#}"))
    })?;
    let mut notice = serde_json::Value::Null;
    if changed {
        let kind = if role { "role" } else { "permission" };
        let text = format!(
            "axe IAM: {} {} {kind} {name} {} {resource}{} (by {})",
            if add { "granted" } else { "revoked" },
            principal,
            if add { "on" } else { "from" },
            why.map(|w| format!(": {w}")).unwrap_or_default(),
            by.actor
        );
        let bot = resource.strip_prefix("bot:").unwrap_or("");
        notice = super::owner_alert(st, bot, &text);
        axe_core::info!("axe server: {text} ({notice})");
    }
    ok(
        if add && changed { 201 } else { 200 },
        &json!({"changed": changed, "principal": principal,
            "grant_kind": if role { "role" } else { "perm" }, "grant": name,
            "resource": resource, "notice": notice}),
    )
}

/// `/api/iam/*` and `/api/bots/<name>/access`: list, grant and revoke
/// bindings (`iam.admin` to change; store doc
/// harvis/docs/decisions/axe-chat-channel.md §3.3), and the cross-bot wake
/// audit a migration starts from.
pub(super) fn iam_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let one = |b: &BindingBody| -> Result<(bool, String)> {
        match (&b.role, &b.perm) {
            (Some(r), None) => Ok((true, r.clone())),
            (None, Some(p)) => Ok((false, p.clone())),
            _ => Err(HttpError(400, "give exactly one of role or perm".into()).into()),
        }
    };
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "iam", "bindings"]) => {
            let list = iam::bindings(&st.conn(), req.query("principal"), req.query("resource"))?;
            ok(200, &json!({"bindings": list}))
        }
        ("POST" | "DELETE", ["api", "iam", "bindings"]) => {
            let b: BindingBody = req.json()?;
            let (role, name) = one(&b)?;
            let resource = b.resource.as_deref().unwrap_or("*");
            change_binding(
                st,
                req,
                req.method == "POST",
                b.principal.trim(),
                role,
                &name,
                resource,
                b.why.as_deref(),
            )
        }
        ("GET", ["api", "iam", "audit-wakes"]) => {
            let days = match req.query("days") {
                Some(d) => d
                    .parse()
                    .map_err(|_| HttpError(400, format!("invalid days {d:?}")))?,
                None => 30,
            };
            let now = crate::remote::epoch();
            let links = iam::audit_wakes(&st.conn(), days, now)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(200, &json!({"days": days, "links": links}))
        }
        ("GET", ["api", "bots", name, "access"]) => {
            axe_core::bot::get(&st.conn(), name)?;
            let reach = iam::reach_of(&st.conn(), name)?;
            let policy = iam::reach_policy(&st.conn(), name)?;
            ok(200, &json!({"bot": name, "policy": policy, "reach": reach}))
        }
        ("POST" | "DELETE", ["api", "bots", name, "access"]) => {
            #[derive(Deserialize)]
            struct Body {
                principal: String,
                why: Option<String>,
                #[serde(flatten)]
                _who: super::Who,
            }
            let b: Body = req.json()?;
            if req.method == "POST" {
                axe_core::bot::get(&st.conn(), name)?;
            }
            let principal = access_principal(&b.principal);
            if principal == format!("bot:{name}") {
                return Err(HttpError(400, format!("bot {name} always reaches itself")).into());
            }
            change_binding(
                st,
                req,
                req.method == "POST",
                &principal,
                false,
                "bot.reach",
                &format!("bot:{name}"),
                b.why.as_deref(),
            )
        }
        _ => return Ok(None),
    };
    r.map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every `("METHOD", [...])` route arm in the server's sources, as a
    /// method and a sample path (`name` and `_` become `x`, alternatives
    /// their first, `..` nothing).
    fn route_arms() -> Vec<(String, Vec<String>)> {
        let sources = [
            include_str!("../server.rs"),
            include_str!("channel_api.rs"),
            include_str!("chat_api.rs"),
            include_str!("ingress.rs"),
            include_str!("nodes_api.rs"),
        ];
        let flat: String = sources
            .join("\n")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let mut arms = Vec::new();
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            let open = format!("(\"{method}\", [");
            let mut rest = flat.as_str();
            while let Some(i) = rest.find(&open) {
                let body = &rest[i + open.len()..];
                let mut depth = 1;
                let mut end = 0;
                for (j, c) in body.char_indices() {
                    match c {
                        '[' => depth += 1,
                        ']' => {
                            depth -= 1;
                            if depth == 0 {
                                end = j;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                arms.push((method.to_string(), sample(&body[..end])));
                rest = &body[end..];
            }
        }
        assert!(arms.len() > 150, "found only {} route arms", arms.len());
        arms
    }

    /// A pattern's sample path: `"api", "bots", name, action @ ("a" | "b"), ..`.
    fn sample(pattern: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut depth = 0;
        let mut item = String::new();
        for c in pattern.chars().chain([',']) {
            match c {
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                ',' if depth == 0 => {
                    let it = item.trim().to_string();
                    item.clear();
                    if it.is_empty() || it == ".." {
                        continue;
                    }
                    let lit = it
                        .split('"')
                        .nth(1)
                        .map(str::to_string)
                        .unwrap_or_else(|| "x".into());
                    out.push(lit);
                    continue;
                }
                _ => {}
            }
            item.push(c);
        }
        out
    }

    /// Routes served outside the match arms (`serve`, `handle`, ingress).
    const OTHER_ROUTES: &[(&str, &[&str])] = &[
        ("POST", &["api", "backup"]),
        ("GET", &["api", "stream"]),
        ("GET", &["api", "chat", "ws"]),
        ("GET", &["api", "session"]),
        ("POST", &["api", "session-end"]),
        ("GET", &["api", "dispatcher", "connect"]),
        ("GET", &["api", "dispatcher", "tunnel", "x"]),
        ("GET", &["healthz"]),
        ("GET", &["metrics"]),
    ];

    #[test]
    fn every_route_has_a_permission() {
        let mut missing = Vec::new();
        for (m, p) in route_arms() {
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            if p.first() == Some(&"api") && route_perm(&m, &p).is_none() {
                missing.push(format!("{m} /{}", p.join("/")));
            }
        }
        for (m, p) in OTHER_ROUTES {
            if route_perm(m, p).is_none() {
                missing.push(format!("{m} /{}", p.join("/")));
            }
        }
        assert!(
            missing.is_empty(),
            "routes with no permission in access::route_perm (add each to the table):\n{}",
            missing.join("\n")
        );
    }

    /// Test 11 (store doc harvis/docs/decisions/axe-principal-isolation.md
    /// §5): every write route declares its class: collaboration, work or
    /// security. A work route either names its owned item ([`work_of`]),
    /// which the owned-work gate checks, or is a bot's own, whose
    /// `bot:<name>` resource `route_perm` checks.
    #[test]
    fn every_write_route_declares_its_class() {
        let mut writes: Vec<(String, Vec<String>)> = route_arms()
            .into_iter()
            .filter(|(m, p)| m != "GET" && p.first().map(String::as_str) == Some("api"))
            .collect();
        for (m, p) in OTHER_ROUTES.iter().filter(|(m, _)| *m != "GET") {
            writes.push((m.to_string(), p.iter().map(|s| s.to_string()).collect()));
        }
        assert!(
            writes.len() > 100,
            "found only {} write routes",
            writes.len()
        );
        let mut missing = Vec::new();
        for (m, p) in &writes {
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let route = format!("{m} /{}", p.join("/"));
            match route_class(m, &p) {
                None => missing.push(route),
                Some(Class::Work) if work_of(m, &p) == Some(Work::Bot) => {
                    let (_, resource) = route_perm(m, &p).unwrap();
                    assert!(
                        resource.starts_with("bot:") || resource.starts_with("wake:"),
                        "{route}: a bot's own work must name its bot, not {resource}"
                    );
                }
                Some(_) => {}
            }
        }
        assert!(
            missing.is_empty(),
            "write routes with no class in access::route_class (add each):\n{}",
            missing.join("\n")
        );
        // Reads have none; the owned items resolve as the gate needs.
        assert_eq!(route_class("GET", &["api", "tasks", "1"]), None);
        assert_eq!(
            work_of("POST", &["api", "tasks", "7", "notes"]),
            Some(Work::Task("7"))
        );
        assert_eq!(
            work_of("PUT", &["api", "bots", "x", "services", "s"]),
            Some(Work::Service {
                bot: Some("x"),
                name: "s"
            })
        );
        assert_eq!(
            route_class("POST", &["api", "bots", "x", "wakes"]),
            Some(Class::Collaboration)
        );
        assert_eq!(route_class("POST", &["api", "bots"]), Some(Class::Security));
        // Node lifecycle is the human's (§3.6); reading it is not.
        for (m, p) in [
            ("POST", &["api", "nodes"][..]),
            ("POST", &["api", "nodes", "a", "drain"]),
            ("POST", &["api", "nodes", "a", "rotate-key"]),
            ("DELETE", &["api", "nodes", "a"]),
        ] {
            assert_eq!(route_class(m, p), Some(Class::Security), "{m} {p:?}");
            assert_eq!(route_perm(m, p).unwrap().0, "node.manage", "{m} {p:?}");
        }
        assert_eq!(
            route_perm("GET", &["api", "nodes"]).unwrap().0,
            "stats.read"
        );
    }

    #[test]
    fn every_permission_is_known_and_ops_reaches_only_login_links() {
        let ops = iam::role_perms(iam::ROLE_OPS).unwrap();
        let bot = iam::role_perms(iam::ROLE_BOT).unwrap();
        let node = iam::role_perms(iam::ROLE_NODE).unwrap();
        let mut ops_routes = std::collections::BTreeSet::new();
        for (m, p) in route_arms() {
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let Some((perm, _)) = route_perm(&m, &p) else {
                continue;
            };
            assert!(
                iam::PERMS.contains(&perm),
                "{m} /{}: unknown {perm}",
                p.join("/")
            );
            if ops.contains(&perm) && p.first() == Some(&"api") {
                ops_routes.insert(format!("{m} /{}", p.join("/")));
            }
            if p.starts_with(&["api", "dispatcher"]) && p.len() > 2 {
                assert!(!bot.contains(&perm), "a bot may call {m} /{}", p.join("/"));
                assert!(
                    node.contains(&perm),
                    "the node may not call {m} /{}",
                    p.join("/")
                );
            }
            if p.starts_with(&["api", "tokens"]) {
                assert_eq!(perm, "iam.admin");
            }
        }
        assert_eq!(
            ops_routes.into_iter().collect::<Vec<_>>(),
            ["GET /api/version", "POST /api/login-links"]
        );
    }

    /// The stats role (task 3449) reaches only reads: no route it may
    /// call changes anything but its own sign-in session.
    #[test]
    fn the_stats_role_reaches_only_reads() {
        let stats = iam::role_perms(iam::ROLE_STATS).unwrap();
        let mut reached = 0;
        for (m, p) in route_arms() {
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let Some((perm, _)) = route_perm(&m, &p) else {
                continue;
            };
            if !stats.contains(&perm) {
                continue;
            }
            assert!(
                m == "GET" || matches!(p.as_slice(), ["api", "session" | "session-end"]),
                "the stats role may call {m} /{}",
                p.join("/")
            );
            if p.starts_with(&["api", "stats"]) {
                reached += 1;
            }
        }
        assert!(reached > 0, "no /api/stats route found");
        for (m, p) in [
            ("GET", &["api", "tasks"][..]),
            ("GET", &["api", "docs", "x"][..]),
            ("GET", &["api", "tokens"][..]),
            ("GET", &["api", "backup"][..]),
        ] {
            let (perm, _) = route_perm(m, p).unwrap();
            assert!(!stats.contains(&perm), "the stats role reads {m} {p:?}");
        }
    }

    #[test]
    fn the_actor_rule_follows_the_principal() {
        let owner = Expect::of("owner");
        for a in [None, Some(""), Some("human"), Some("owner")] {
            assert!(owner.accepts(a), "{a:?}");
        }
        assert!(!owner.accepts(Some("bot:a")));
        assert_eq!(owner.actor(None), "human");
        assert_eq!(owner.actor(Some("owner".into())), "owner");
        let bot = Expect::of("bot:cos");
        assert!(bot.accepts(Some("bot:cos")) && bot.accepts(None));
        assert!(!bot.accepts(Some("owner")) && !bot.accepts(Some("human")));
        assert_eq!(bot.actor(None), "bot:cos");
        assert_eq!(bot.actor(Some("owner".into())), "bot:cos");
        let agent = Expect::of("agent");
        assert!(agent.accepts(Some("agent")) && !agent.accepts(Some("bot:cos")));
        let node = Expect::of("node:default");
        assert!(node.accepts(Some("dispatcher")) && !node.accepts(Some("owner")));
        assert_eq!(
            Expect::Fixed("ops".into()).actor(Some("human".into())),
            "ops"
        );
    }
}
