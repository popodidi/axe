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
use crate::hosts::HostKind;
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
    record_use(st, &t, now);
    Some((t, verified.claims))
}

/// Records a use of `t` at most every [`iam::TOUCH_SECS`]. A GET's handler
/// looks its session up on a read-only connection, so this runs on the
/// writer ([`super::writing`]).
fn record_use(st: &State, t: &iam::Resolved, now: i64) {
    if t.last_used_at.is_none_or(|at| now - at >= iam::TOUCH_SECS) {
        if let Err(e) = super::writing(|| iam::touch(&st.conn(), t.id, now)) {
            axe_core::warn!("axe server: token {} last use: {e:#}", t.id);
        }
    }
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
    record_use(st, &t, now);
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

/// Side-effects of a refused cross-bot call (`security_drop` event and
/// rate-limited owner alert), shared by `access::denied` and
/// `axe_service::Host::on_cross_bot_denial`. A refused GET gets here on a
/// read-only connection, so both run on the writer ([`super::writing`]).
pub(super) fn cross_bot_denial(
    st: &State,
    principal: &str,
    bot: &str,
    perm: Option<&str>,
    policy: Option<&str>,
    method: &str,
    path: &[String],
) {
    super::writing(|| record_denial(st, principal, bot, perm, policy, method, path));
}

fn record_denial(
    st: &State,
    principal: &str,
    bot: &str,
    perm: Option<&str>,
    policy: Option<&str>,
    method: &str,
    path: &[String],
) {
    let route = crate::metrics::route(path);
    let body = json!({"principal": principal, "perm": perm, "method": method,
        "route": route, "reason": "iam"});
    let actor = axe_core::db::Actor::new("server");
    if let Err(e) = crate::core::Axe::bot_event(st, bot, &actor, "security_drop", &body) {
        axe_core::warn!("axe server: security_drop on {bot}: {e:#}");
    }
    if drop_alert_due(principal, bot) {
        let perm = perm.unwrap_or("bot.reach");
        let tail = match (perm, policy) {
            ("bot.reach", Some(pol @ ("owner_only" | "allowlist"))) => format!(
                " {bot} is {}. To allow it: axe bot access allow {bot} {principal}",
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
            "axe: {principal} was refused on bot {bot}: {principal} lacks {perm} ({method} {route}).{tail}"
        );
        let told = super::owner_alert(st, alert_bot(st, principal, bot), &text);
        if told["sent"] != true {
            drop_alert_failed(principal, bot);
        }
        axe_core::info!("axe server: security_drop alert: {text} ({told})");
    }
}

/// The 403 for `d`. A refused call on another bot also writes a
/// metadata-only `security_drop` on that bot (who, what permission, which
/// route: no body) and alerts the owner, rate-limited per caller and bot:
/// in the calling bot's chat ([`alert_bot`]), where the call came from.
pub(super) fn denied(st: &State, req: &Request, d: &Denial) -> Response {
    if let Some(bot) = d.target_bot() {
        cross_bot_denial(
            st,
            &d.principal,
            bot,
            d.perm,
            d.policy,
            &req.method,
            &req.path,
        );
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

/// When each refused (caller, bot) pair last alerted the owner.
static DROP_ALERTS: std::sync::Mutex<
    std::collections::BTreeMap<(String, String), std::time::Instant>,
> = std::sync::Mutex::new(std::collections::BTreeMap::new());

/// Whether a refused (caller, bot) pair may alert the owner now. Counted
/// before the send, so refusals during it send no second one;
/// [`drop_alert_failed`] takes it back.
fn drop_alert_due(principal: &str, bot: &str) -> bool {
    use std::time::{Duration, Instant};
    let mut last = DROP_ALERTS.lock().unwrap_or_else(|e| e.into_inner());
    let key = (principal.to_string(), bot.to_string());
    let due = last
        .get(&key)
        .is_none_or(|t| t.elapsed() >= Duration::from_secs(DROP_ALERT_SECS));
    if due {
        last.insert(key, Instant::now());
    }
    due
}

/// The alert [`drop_alert_due`] allowed was not sent: the pair's next
/// refusal may alert.
fn drop_alert_failed(principal: &str, bot: &str) {
    let mut last = DROP_ALERTS.lock().unwrap_or_else(|e| e.into_inner());
    last.remove(&(principal.to_string(), bot.to_string()));
}

/// Whether `ctx` may make the request: its route's permission
/// ([`route_perm`]) on its resource. A route the table does not name is the
/// owner's alone.
pub(super) fn permits(st: &State, ctx: &iam::Ctx, method: &str, path: &[String]) -> Gate {
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    // The service layer checks its operations itself, once, at dispatch
    // (`axe_service::Service::dispatch`).
    if axe_service::route(method, &p).is_some() {
        return Gate::Ok;
    }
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

/// Why an open server (`--no-auth`) does not serve a request at all,
/// checked before every route (`ingress`). With no credential to ask for,
/// what is left is where a request comes from: a client that is no browser
/// page (the CLI, a node, a script) sends neither `Origin` nor
/// `Sec-Fetch-Site` and passes, and a page passes from the server's own
/// address only.
///
/// - `Host`: on loopback with no `[server] domain`, only loopback names and
///   the one it listens on ([`State::local_only`]; 404, as `Hosts` answers
///   an unknown host).
/// - `Origin`: the address the request was sent to, or the domain's. The
///   origins of `[server] cors_origins` may read.
/// - `Sec-Fetch-Site`: `same-origin` or `none` (typed, or not from a page).
///   From elsewhere a link may still open a page of the portal in a tab.
///
/// Open to any page as on every server: probes, signed `/b/` links, the
/// form page, and the blob and tunnel hosts, which are sites of their own.
pub(super) fn open_refusal(
    st: &State,
    method: &http::Method,
    uri: &http::Uri,
    headers: &http::HeaderMap,
) -> Option<Response> {
    if !st.no_auth {
        return None;
    }
    // A value that is not text matches nothing.
    let header = |name: &str| headers.get(name).map(|v| v.to_str().unwrap_or(""));
    let host = header("host");
    let kind = st.hosts.as_ref().map(|h| h.classify(host));
    if matches!(kind, Some(HostKind::Blob))
        || (st.tunnels_on && matches!(kind, Some(HostKind::Tunnel(_))))
    {
        return None;
    }
    let read = matches!(*method, http::Method::GET | http::Method::HEAD);
    let path = super::parse_target(uri.path()).0;
    if read && super::probe_path(st, &path) {
        return None;
    }
    if let (Some(listen), Some(host)) = (&st.local_only, host) {
        if !local_name(&axe_core::hosts::host_name(host), listen) {
            return Some(super::error(
                404,
                "unknown host: without sign-in this server answers on its loopback address \
                 only (set [server] domain to give it a name)",
            ));
        }
    }
    let link = path.first().is_some_and(|p| p == "b");
    if read && (link || crate::form_page::answer(uri.path()).is_some()) {
        return None;
    }
    let origin = header("origin");
    let reader = (read || *method == http::Method::OPTIONS)
        && origin.is_some_and(|o| st.cfg.server.cors_origins.iter().any(|c| c == o));
    if reader {
        return None;
    }
    let own = |o: &str| {
        let sent_to = host.is_some_and(|h| super::origin_matches(o, h, None));
        sent_to || st.hosts.as_ref().is_some_and(|h| h.portal_url() == o)
    };
    let opens_page = || {
        read && super::is_page(&path)
            && header("sec-fetch-mode") == Some("navigate")
            && header("sec-fetch-dest") == Some("document")
    };
    let from_here = origin.is_none_or(own)
        && match header("sec-fetch-site") {
            None | Some("same-origin" | "none") => true,
            Some(_) => opens_page(),
        };
    (!from_here).then(|| {
        super::error(
            403,
            "this server runs without sign-in and accepts browser requests only from its own \
             address",
        )
    })
}

/// Whether `name` (a `Host` without its port) is this machine's: a loopback
/// address, `localhost`, or `listen`, the host of `--listen`.
fn local_name(name: &str, listen: &str) -> bool {
    name == "localhost"
        || name == listen
        || name
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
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

/// The permission an explicit transport adapter needs and the resource it
/// acts on (`*`, or `bot:<name>` for binary bot adapters). `None`: a route
/// this table does not know (migrated JSON operations declare their
/// permission and resource in `axe_service::OPS`; anything else is the
/// owner's alone). Every arm here is an explicit transport, binary,
/// streaming, unauthenticated-pairing, UI-session or internal-dispatcher
/// adapter.
pub fn route_perm(method: &str, path: &[&str]) -> Option<(&'static str, String)> {
    let read = method == "GET";
    let resource = match path {
        ["api", "bots", name, ..] => format!("bot:{name}"),
        _ => "*".to_string(),
    };
    let perm = match path {
        // Portal HTML/static pages and probes (`/healthz`, `/metrics`).
        [first, ..] if *first != "api" => "meta.read",
        [] => "meta.read",
        // Browser UI session cookie endpoints.
        ["api", "session" | "session-end"] => "meta.read",
        // Streaming / SSE / WebSocket adapters.
        ["api", "rc", "clients", _, "watch"] if read => "rc.read",
        ["api", "stream"] | ["api", "chat", "ws"] if read => "stats.read",
        // Unauthenticated credential-exchange / pairing adapters (code is the credential).
        ["api", "tokens", "pairing", "redeem"] => "iam.admin",
        ["api", "nodes", "join"] => "node.manage",
        // Binary upload / download / backup adapters.
        ["api", "blobs", ..] => "blob.rw",
        ["api", "bots", _, "tg", "send-file"] => "bot.self",
        ["api", "bots", _, "tg", "file", _] | ["api", "bots", _, "tg", "file", _, _] if read => {
            "bot.self"
        }
        ["api", "bots", _, "wakes", _, "voice"] if read => "bot.self",
        ["api", "backup"] => "backup",
        // Internal node / dispatcher protocol adapters.
        ["api", "dispatcher"] if read => "stats.read",
        ["api", "dispatcher", "admission" | "log-catalog" | "upgrade" | "runtime-alert" | "service-notice"
        | "adopt-logs"] => "dispatcher.report",
        ["api", "dispatcher", ..] => "dispatcher.claim",
        ["api", "claim"] => "task.rw",
        _ => return None,
    };
    Some((perm, resource))
}

/// What a write changes (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §2): shared content any
/// bot may write, owned work that only its owner (or the human) changes,
/// or security config. Every non-GET route has one ([`route_class`], or its
/// operation's in the service layer; the route coverage tests), so no new
/// route skips the owner check.
pub use axe_service::Class;

/// The owned item an explicit transport write changes ([`work_of`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work {
    /// The legacy `POST /api/claim`: whichever task is next.
    AnyTask,
    /// Explicit binary Telegram upload (`POST /api/bots/{name}/tg/send-file`):
    /// `route_perm`'s `bot:<name>` resource is its owner check.
    BotUpload,
}

/// The owned item an explicit transport write changes; `None` for reads and
/// for routes that change no owned work.
pub fn work_of(method: &str, path: &[&str]) -> Option<Work> {
    if method == "GET" {
        return None;
    }
    Some(match *path {
        ["api", "claim"] => Work::AnyTask,
        ["api", "bots", _, "tg", "send-file"] => Work::BotUpload,
        _ => return None,
    })
}

/// The class of an explicit transport write ([`Class`]); `None` for a read
/// or a route this table does not know (migrated JSON operations declare
/// their class in `axe_service::OPS`).
pub fn route_class(method: &str, path: &[&str]) -> Option<Class> {
    if method == "GET" {
        return None;
    }
    if work_of(method, path).is_some() {
        return Some(Class::Work);
    }
    Some(match path {
        // Binary blob upload.
        ["api", "blobs", ..] => Class::Collaboration,
        // Unauthenticated pairing/join, internal dispatcher protocol, binary backup, session end.
        ["api", "tokens", "pairing", "redeem"]
        | ["api", "nodes", "join"]
        | ["api", "dispatcher", ..]
        | ["api", "backup" | "session-end"] => Class::Security,
        _ => return None,
    })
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

/// Whether `ctx` (a bot or task run) may change work `work`.
pub(super) fn work_denial(
    _conn: &rusqlite::Connection,
    ctx: &iam::Ctx,
    work: &Work,
    _body: &serde_json::Value,
) -> Result<Option<NotYours>> {
    let who = &ctx.principal;
    let refuse = |owner: String, target: String, what: String| {
        let why = format!(
            "{who} may not {what}: {target} is {owner}'s; {}",
            ask_hint(&owner)
        );
        NotYours { owner, target, why }
    };
    Ok(match *work {
        Work::BotUpload => None,
        Work::AnyTask => Some(refuse(
            "the node".into(),
            "the next task".into(),
            "claim a task (the node claims tasks)".into(),
        )),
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
    if work == Work::BotUpload {
        return None;
    }
    let body: serde_json::Value = if req.body.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&req.body).unwrap_or_default()
    };
    let ctx = t.ctx();
    let enforce = st.cfg.server.owned_work == crate::config::OwnedWork::Enforce;
    let found = super::reading(|| work_denial(&st.conn(), &ctx, &work, &body));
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
        ("POST", ["api", "dispatcher", _]) => body()["id"].as_str().map(String::from),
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

/// The node the request's credential is bound to (a node key's
/// `tokens.node`), if any.
pub(super) fn bound_node(st: &State, req: &Request) -> Option<String> {
    match &req.auth(st).cred {
        Cred::Token { t, .. } => super::reading(|| node_bind::key_node(&st.conn(), t.id))
            .ok()
            .flatten(),
        _ => None,
    }
}

/// Whether the request's credential is a node's (`node:*`): its `POST
/// /api/claim` takes only work bound to its node.
pub(super) fn node_caller(req: &Request, st: &State) -> bool {
    matches!(&req.auth(st).cred, Cred::Token { t, .. } if iam::kind_of(&t.principal) == "node")
}

/// Unauthenticated Desktop pairing redeem (`POST /api/tokens/pairing/redeem`):
/// the pairing code is its own credential; all other `/api/tokens` and
/// `/api/iam` routes live in `axe_service`.
pub(super) fn tokens_route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let now = crate::remote::epoch();
    match (req.method.as_str(), path) {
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
        _ => return Ok(None),
    }
    .map(Some)
}

/// Who calls a service-layer operation ([`axe_service::Caller`]), from the
/// same credential the gate let in: the principal its permission and the
/// owned-work gate are checked against (none for an open server, a token it
/// only attributes, or the owner's own session), and its actor rule.
pub(super) fn caller_of(st: &State, req: &Request) -> axe_service::Caller {
    let auth = req.auth(st);
    let session_tok = matches!(auth.cred, Cred::None)
        .then(|| super::session_token(st, req))
        .flatten();
    let (checked, bot, token_id, token_kind, run_id, context_id) = match &auth.cred {
        Cred::Open => (None, None, None, None, None, None),
        Cred::Ops => (Some(ops_ctx()), None, None, None, None, None),
        Cred::Token { t, enforce } => {
            let bot = (iam::kind_of(&t.principal) == "bot").then(|| t.ctx());
            (
                enforce.then(|| t.ctx()),
                bot,
                Some(t.id),
                Some(t.kind.clone()),
                t.run_id,
                t.context_id.clone(),
            )
        }
        Cred::None => match &session_tok {
            Some(t) if t.principal != iam::OWNER || t.role_override.is_some() => (
                Some(t.ctx()),
                None,
                Some(t.id),
                Some(t.kind.clone()),
                None,
                None,
            ),
            Some(t) => (None, None, Some(t.id), Some(t.kind.clone()), None, None),
            None => (None, None, None, None, None, None),
        },
    };
    let portal_session = matches!(auth.cred, Cred::None) && super::session(st, req).is_some();
    let owner = super::bearer_owner(st, req).is_some() || portal_session;
    let iam_ctx = match &auth.cred {
        Cred::Token { t, .. } => t.ctx(),
        Cred::Ops => ops_ctx(),
        Cred::None => match &session_tok {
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
    };
    let by = match &auth.cred {
        Cred::None => iam::By {
            token_id: session_tok.as_ref().map(|t| t.id),
            actor: iam::OWNER.into(),
        },
        _ => auth.by(),
    };
    axe_service::Caller {
        checked,
        bot,
        iam_ctx,
        by,
        actor_of: actor_name,
        node: node_caller(req, st),
        owner,
        portal_session,
        token_id,
        token_kind,
        run_id,
        context_id,
        open: matches!(auth.cred, Cred::Open),
        ops: matches!(auth.cred, Cred::Ops),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// This crate's sources, each up to its tests: a new file counts by
    /// itself.
    fn sources() -> Vec<String> {
        fn walk(dir: &std::path::Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    let s = std::fs::read_to_string(&p).unwrap();
                    let end = s.find("#[cfg(test)]\nmod ").unwrap_or(s.len());
                    out.push(s[..end].to_string());
                }
            }
        }
        let mut out = Vec::new();
        walk(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut out,
        );
        out
    }

    /// Every path the server's sources match on (`["api", ...]` anywhere,
    /// any other path compared with `path ==` or in a route arm), as sample
    /// paths: one per combination of alternatives, `x` for a name.
    fn matched_paths() -> std::collections::BTreeSet<Vec<String>> {
        let flat = sources()
            .iter()
            .flat_map(|s| s.lines())
            .map(str::trim)
            .filter(|l| !l.starts_with("//"))
            .collect::<Vec<_>>()
            .join(" ");
        let mut out = std::collections::BTreeSet::new();
        for (i, _) in flat.match_indices("[\"") {
            let before = &flat[..i];
            let api = flat[i..].starts_with("[\"api\"")
                && !before.ends_with(|c: char| c.is_alphanumeric() || c == ')' || c == ']');
            let arm = ["GET", "POST", "PUT", "PATCH", "DELETE"]
                .iter()
                .any(|m| before.ends_with(&format!("(\"{m}\", ")));
            if !(api || arm || before.ends_with("path == ")) {
                continue;
            }
            let mut depth = 0;
            let body = flat[i..]
                .char_indices()
                .find_map(|(j, c)| {
                    match c {
                        '[' => depth += 1,
                        ']' => depth -= 1,
                        _ => {}
                    }
                    (depth == 0).then(|| &flat[i + 1..i + j])
                })
                .unwrap();
            let mut paths: Vec<Vec<String>> = vec![vec![]];
            for item in items(body) {
                let names: Vec<&str> = item.split('"').skip(1).step_by(2).collect();
                let names = if names.is_empty() { vec!["x"] } else { names };
                paths = paths
                    .iter()
                    .flat_map(|p| {
                        names
                            .iter()
                            .map(move |n| p.iter().cloned().chain([n.to_string()]).collect())
                    })
                    .collect();
            }
            // `["api", ..]` names no route.
            out.extend(paths.into_iter().filter(|p| p.as_slice() != ["api"]));
        }
        out
    }

    /// A slice pattern's items but its rest (`..`), split at its own commas.
    fn items(pattern: &str) -> Vec<String> {
        let mut out = Vec::new();
        let (mut depth, mut item) = (0, String::new());
        for c in pattern.chars().chain([',']) {
            match c {
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                ',' if depth == 0 => {
                    let it = std::mem::take(&mut item).trim().to_string();
                    if !it.is_empty() && !it.ends_with("..") {
                        out.push(it);
                    }
                    continue;
                }
                _ => {}
            }
            item.push(c);
        }
        out
    }

    /// Rule R1 (docs/user/guides/development.md): every path the server
    /// routes, in the operation table or in its sources, has a bounded
    /// metrics label, so its load is never hidden in `unknown`.
    #[test]
    fn every_route_has_a_metrics_label() {
        let mut routed = matched_paths();
        let own = routed.len();
        assert!(own >= 40, "found only {own} paths in the sources");
        for route in axe_service::OPS.iter().flat_map(|op| op.routes()) {
            routed.insert(
                route
                    .segments()
                    .map(|s| if s.starts_with('{') { "x" } else { s }.to_string())
                    .collect(),
            );
        }
        let unknown: Vec<String> = routed
            .iter()
            .filter(|p| crate::metrics::route(p) == "unknown")
            .map(|p| format!("/{}", p.join("/")))
            .collect();
        assert!(
            unknown.is_empty(),
            "routes with no metrics label (add each to axe_core::metrics::route):\n{}",
            unknown.join("\n")
        );
    }

    /// Every `("METHOD", [...])` route arm in the server's sources, as a
    /// method and a sample path (`name` and `_` become `x`, alternatives
    /// their first, `..` nothing).
    fn route_arms() -> Vec<(String, Vec<String>)> {
        let flat: String = sources()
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
        assert!(arms.len() >= 15, "found only {} route arms", arms.len());
        arms
    }

    /// A pattern's sample path: `"api", "bots", name, action @ ("a" | "b"), ..`.
    fn sample(pattern: &str) -> Vec<String> {
        items(pattern)
            .iter()
            .map(|it| it.split('"').nth(1).unwrap_or("x").to_string())
            .collect()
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
        ("GET", &["api", "bots", "x", "tg", "file", "1"]),
        ("GET", &["api", "bots", "x", "tg", "file", "1", "1"]),
        ("GET", &["api", "bots", "x", "wakes", "1", "voice"]),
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
            writes.len() >= 15,
            "found only {} write routes",
            writes.len()
        );
        let mut missing = Vec::new();
        for (m, p) in &writes {
            let p: Vec<&str> = p.iter().map(String::as_str).collect();
            let route = format!("{m} /{}", p.join("/"));
            match route_class(m, &p) {
                None => missing.push(route),
                Some(Class::Work) if work_of(m, &p) == Some(Work::BotUpload) => {
                    let (_, resource) = route_perm(m, &p).unwrap();
                    assert!(
                        resource.starts_with("bot:"),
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
        assert_eq!(route_class("GET", &["api", "blobs", "x"]), None);
        assert_eq!(work_of("POST", &["api", "claim"]), Some(Work::AnyTask));
        assert_eq!(
            work_of("POST", &["api", "bots", "x", "tg", "send-file"]),
            Some(Work::BotUpload)
        );
        // Explicit binary bot adapters stay in route_perm with bot:<name>.
        assert_eq!(
            route_perm("GET", &["api", "bots", "cos", "tg", "file", "1"]),
            Some(("bot.self", "bot:cos".into()))
        );
        assert_eq!(
            route_perm("GET", &["api", "bots", "cos", "tg", "file", "1", "2"]),
            Some(("bot.self", "bot:cos".into()))
        );
        assert_eq!(
            route_perm("POST", &["api", "bots", "cos", "tg", "file", "1"]),
            None
        );
        assert_eq!(
            route_perm("GET", &["api", "bots", "cos", "tg", "file", "1", "2", "3"]),
            None
        );
        // Explicit unauthenticated pairing/join adapters stay in route_perm/route_class.
        assert_eq!(
            route_perm("POST", &["api", "nodes", "join"]),
            Some(("node.manage", "*".into()))
        );
        assert_eq!(
            route_class("POST", &["api", "nodes", "join"]),
            Some(Class::Security)
        );
        assert_eq!(
            route_perm("POST", &["api", "tokens", "pairing", "redeem"]),
            Some(("iam.admin", "*".into()))
        );
        // Retired S4a + S4b matchers are served by axe_service, not access.rs.
        for (m, p) in [
            ("PATCH", &["api", "bots", "x"][..]),
            ("POST", &["api", "chats"]),
            ("POST", &["api", "forms"]),
            ("GET", &["api", "asks"]),
            ("GET", &["api", "admission"]),
            ("GET", &["api", "iam", "bindings"]),
            ("GET", &["api", "tokens"]),
            ("GET", &["api", "nodes"]),
            ("POST", &["api", "nodes"]),
            ("POST", &["api", "nodes", "a", "drain"]),
            ("POST", &["api", "nodes", "a", "rotate-key"]),
            ("DELETE", &["api", "nodes", "a"]),
            ("GET", &["api", "node"]),
            ("GET", &["api", "node", "identity"]),
            ("GET", &["api", "node", "metrics"]),
            ("GET", &["api", "node", "tunnels"]),
            ("GET", &["api", "runtimes"]),
            ("POST", &["api", "runtimes"]),
            ("DELETE", &["api", "runtimes", "x"]),
            ("GET", &["api", "subscriptions"]),
            ("POST", &["api", "subscriptions"]),
            ("DELETE", &["api", "subscriptions"]),
            ("GET", &["api", "notifications"]),
            ("POST", &["api", "notifications", "read"]),
            ("GET", &["api", "notification-sinks"]),
            ("GET", &["api", "setup"]),
            ("POST", &["api", "setup", "dismissals"]),
            ("GET", &["api", "owner", "identities"]),
            ("DELETE", &["api", "owner", "identities", "telegram"]),
            ("POST", &["api", "labels", "a", "rename"]),
            ("GET", &["api", "runs"]),
            ("GET", &["api", "sessions"]),
            ("GET", &["api", "stats", "history"]),
            ("GET", &["api", "usage", "catalog"]),
            ("POST", &["api", "usage", "ingest"]),
            ("GET", &["api", "views", "status"]),
            ("GET", &["api", "refs"]),
            ("GET", &["api", "config"]),
            ("GET", &["api", "version"]),
            ("GET", &["api", "routing"]),
            ("GET", &["api", "store", "stats"]),
        ] {
            assert_eq!(route_perm(m, p), None, "{m} {p:?} should be retired");
            assert_eq!(route_class(m, p), None, "{m} {p:?} should be retired");
            assert!(
                axe_service::route(m, p).is_some(),
                "{m} {p:?} must be served by axe_service"
            );
        }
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
        for op in axe_service::OPS {
            if ops.contains(&op.perm) {
                ops_routes.insert(format!("{} {}", op.http.method, op.http.path));
            }
        }
        assert_eq!(
            ops_routes.into_iter().collect::<Vec<_>>(),
            [
                "GET /api/meta/ops",
                "GET /api/version",
                "POST /api/login-links"
            ]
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
        for op in axe_service::OPS {
            if !stats.contains(&op.perm) {
                continue;
            }
            assert_eq!(
                op.kind,
                axe_service::OpKind::Read,
                "the stats role may call non-read op {}",
                op.id
            );
            if op.http.path.starts_with("/api/stats") {
                reached += 1;
            }
        }
        assert!(reached > 0, "no /api/stats route found");
        for (m, p) in [
            ("GET", &["api", "blobs", "x"][..]),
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
