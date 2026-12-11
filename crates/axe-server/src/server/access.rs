//! Who each request is and what it may do (store doc
//! harvis/docs/decisions/axe-chat-channel.md §3, phase P1).
//!
//! AuthN: a bearer secret is the boot `ops` token (the file at
//! `$AXE_OPS_TOKEN_FILE`, else `ops.token` beside the database, made on
//! first start), else a `tokens` row (an API key or a run token,
//! `iam::resolve`), else the legacy instance token (`st.token`: the owner,
//! with the self-declared `actor` of before, for one release). A browser
//! sends its session cookie instead (`session` in server.rs).
//!
//! AuthZ: every route needs one permission ([`route_perm`]), checked with
//! `iam::check` against the principal's bindings. The legacy token and an
//! open server (no token on loopback, `--no-auth`) pass everything, as
//! before.
//!
//! Actors: a `tokens` credential names its principal, so a write's body
//! `actor` must match it (400 otherwise) and an omitted one is filled in
//! ([`Expect`]).
use std::cell::RefCell;

use anyhow::Result;
use serde::Deserialize;
use serde_json::json;

use super::{ok, HttpError, Request, Response, State};
use crate::iam;

/// What the bearer header proves.
#[derive(Debug, Clone)]
pub(super) enum Cred {
    /// No auth to pass: no instance token (loopback) or `--no-auth`.
    Open,
    /// The legacy instance token: the owner, actor self-declared.
    Legacy,
    /// The boot ops token: `login_link.create` only.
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
/// rule ([`bind`]); with none bound (the legacy token, an open server, a
/// portal session), the body's or `human`.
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
    let open = st.auth_token().is_none();
    let given = bearer(req);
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
        (Some(s), None) if st.token.as_deref().is_some_and(|t| iam::same_secret(s, t)) => {
            Cred::Legacy
        }
        _ => Cred::None,
    };
    Auth { cred }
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
    Forbidden(String),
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
            Gate::Forbidden(format!(
                "{} may not call {method} /{}",
                ctx.principal,
                p.join("/")
            ))
        };
    };
    let allowed = super::reading(|| iam::check(&st.conn(), ctx, perm, &resource));
    match allowed {
        Ok(true) => Gate::Ok,
        Ok(false) => Gate::Forbidden(format!(
            "{} lacks {perm} on {resource}{}",
            ctx.principal,
            ctx.role_override
                .as_deref()
                .map(|r| format!(" (this credential carries only {r})"))
                .unwrap_or_default()
        )),
        Err(e) => Gate::Forbidden(format!("checking access: {e:#}")),
    }
}

/// The bearer half of the sign-in gate: the request's own credential and
/// the route it calls.
pub(super) fn bearer_gate(st: &State, req: &Request) -> Gate {
    match &req.auth(st).cred {
        Cred::Open | Cred::Legacy => Gate::Ok,
        Cred::Token { enforce: false, .. } => Gate::Ok,
        Cred::Ops => {
            let ctx = iam::Ctx {
                principal: iam::OPS.into(),
                role_override: Some(iam::ROLE_OPS.into()),
            };
            permits(st, &ctx, &req.method, &req.path)
        }
        Cred::Token { t, enforce: true } => permits(st, &t.ctx(), &req.method, &req.path),
        Cred::None => Gate::Unauthorized,
    }
}

/// The permission a route needs and the resource it acts on (`*`, or
/// `bot:<name>` under `/api/bots/<name>`). `None`: a route the table does
/// not know, the owner's alone; the unit test below fails for any route
/// arm in the server that is missing here.
pub fn route_perm(method: &str, path: &[&str]) -> Option<(&'static str, String)> {
    let _ = method;
    let resource = match path {
        ["api", "bots", name, ..] => format!("bot:{name}"),
        _ => "*".to_string(),
    };
    let perm = match path {
        // Pages and probes: the data they show comes from the API.
        [first, ..] if *first != "api" => "meta.read",
        [] => "meta.read",
        ["api", "version"] | ["api", "session" | "session-end"] => "meta.read",
        ["api", "login-links"] => "login_link.create",
        ["api", "tokens", ..] | ["api", "iam", ..] => "iam.admin",
        ["api", "dispatcher"] => "stats.read",
        ["api", "dispatcher", "admission" | "services" | "log-catalog" | "upgrade" | "runtime-alert"
        | "service-notice" | "adopt-logs"] => "dispatcher.report",
        ["api", "dispatcher", ..] => "dispatcher.claim",
        ["api", "admission", "lapsed"] => "dispatcher.report",
        ["api", "admission", ..] => "admission.manage",
        ["api", "tasks", ..] | ["api", "claim"] | ["api", "runs", ..] | ["api", "sessions", ..] => {
            "task.rw"
        }
        ["api", "docs" | "store", ..] => "doc.rw",
        ["api", "blobs", ..] => "blob.rw",
        ["api", "bots", _, "services", ..] | ["api", "services", ..] => "service.manage",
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
        ["api", "owner", "identities", ..] => "owner.identity",
        ["api", "usage", "ingest"] => "usage.rw",
        ["api", "backup"] => "backup",
        ["api", "stats", ..]
        | ["api", "overview"]
        | ["api", "views", _]
        | ["api", "node", ..]
        | ["api", "config"]
        | ["api", "usage", "catalog"]
        | ["api", "stream"] => "stats.read",
        _ => return None,
    };
    Some((perm, resource))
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
            // Run tokens are the node's, one per live run: listed only by kind.
            if kind.is_none() {
                list.retain(|t| t.kind != iam::RUN && t.kind != iam::LOGIN_LINK);
            }
            // The caller's own credential, so a page can mark "this session".
            let current = match &req.auth(st).cred {
                Cred::Token { t, .. } => Some(t.id),
                _ => super::session_token(st, req).map(|t| t.id),
            };
            ok(200, &json!({"tokens": list, "current": current}))
        }
        ("POST", ["api", "tokens"]) => {
            #[derive(Deserialize)]
            struct New {
                label: Option<String>,
                role: Option<String>,
                /// Seconds; omitted: no expiry.
                ttl: Option<i64>,
                #[serde(flatten)]
                _who: super::Who,
            }
            let b: New = req.json()?;
            let label = b
                .label
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty());
            let role = b.role.filter(|r| r != iam::ROLE_OWNER);
            let new = iam::NewToken {
                principal: iam::OWNER.into(),
                kind: iam::API_KEY.into(),
                label,
                role_override: role,
                ttl: b.ttl,
                ..Default::default()
            };
            let by = super::request_by(st, req);
            let (token, secret) = iam::mint(&st.conn(), &new, &by, now)
                .map_err(|e| HttpError(400, format!("{e:#}")))?;
            ok(201, &json!({"token": token, "secret": secret}))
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
            include_str!("ingress.rs"),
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
