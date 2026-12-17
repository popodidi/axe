//! Security & IAM operations (`iam.*`, `token.*`, `web.login-link`,
//! `bot.access*`): bindings, audit wakes, API keys/pairing, login links, and
//! per-bot reach access lists.
use axe_core::{bot, channel, iam, node_bind, remote, sealed};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Request, Route, ServiceError};

const LOGIN_DEFAULT_TTL: i64 = 600;
const LOGIN_MIN_TTL: i64 = 60;
const LOGIN_MAX_TTL: i64 = 3600;

/// `POST /api/tokens` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenCreate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

/// `DELETE /api/tokens/{id}` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TokenRevoke {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `POST` / `DELETE /api/iam/bindings` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Binding {
    pub principal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `POST` / `DELETE /api/bots/{name}/access` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotAccess {
    pub principal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `POST /api/login-links` request body.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LoginLink {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

fn bot_resource(req: &Request) -> String {
    format!("bot:{}", req.param("name"))
}

pub static IAM_LIST: Op = Op {
    id: "iam.list",
    kind: OpKind::Read,
    summary: "List IAM role and permission bindings",
    http: Route {
        method: "GET",
        path: "/api/iam/bindings",
    },
    legacy: &[],
    cli: Some(["iam", "list"]),
    perm: "iam.admin",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: iam_list,
};

pub static IAM_GRANT: Op = Op {
    id: "iam.grant",
    kind: OpKind::Write,
    summary: "Grant an IAM role or permission binding",
    http: Route {
        method: "POST",
        path: "/api/iam/bindings",
    },
    legacy: &[],
    cli: Some(["iam", "grant"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: iam_grant,
};

pub static IAM_REVOKE: Op = Op {
    id: "iam.revoke",
    kind: OpKind::Destructive,
    summary: "Revoke an IAM role or permission binding",
    http: Route {
        method: "DELETE",
        path: "/api/iam/bindings",
    },
    legacy: &[],
    cli: Some(["iam", "revoke"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: iam_revoke,
};

pub static IAM_AUDIT_WAKES: Op = Op {
    id: "iam.audit_wakes",
    kind: OpKind::Read,
    summary: "Audit recent cross-bot wakes",
    http: Route {
        method: "GET",
        path: "/api/iam/audit-wakes",
    },
    legacy: &[],
    cli: None,
    perm: "iam.admin",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: iam_audit_wakes,
};

pub static TOKEN_LIST: Op = Op {
    id: "token.list",
    kind: OpKind::Read,
    summary: "List API keys, sessions and tokens with effective access",
    http: Route {
        method: "GET",
        path: "/api/tokens",
    },
    legacy: &[],
    cli: Some(["token", "list"]),
    perm: "iam.admin",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: token_list,
};

pub static TOKEN_CREATE: Op = Op {
    id: "token.create",
    kind: OpKind::Write,
    summary: "Create a new API key or node token",
    http: Route {
        method: "POST",
        path: "/api/tokens",
    },
    legacy: &[],
    cli: Some(["token", "create"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: token_create,
};

pub static TOKEN_PAIR: Op = Op {
    id: "token.pair",
    kind: OpKind::Write,
    summary: "Mint a one-time Desktop pairing code (owner only)",
    http: Route {
        method: "POST",
        path: "/api/tokens/pairing",
    },
    legacy: &[],
    cli: Some(["token", "pair"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: token_pair,
};

pub static TOKEN_REVOKE: Op = Op {
    id: "token.revoke",
    kind: OpKind::Destructive,
    summary: "Revoke a token by id",
    http: Route {
        method: "DELETE",
        path: "/api/tokens/{id}",
    },
    legacy: &[],
    cli: Some(["token", "revoke"]),
    perm: "iam.admin",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: token_revoke,
};

pub static WEB_LOGIN_LINK: Op = Op {
    id: "web.login-link",
    kind: OpKind::Write,
    summary: "Mint a one-time portal sign-in link",
    http: Route {
        method: "POST",
        path: "/api/login-links",
    },
    legacy: &[],
    cli: Some(["web", "login-link"]),
    perm: "login_link.create",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: web_login_link,
};

pub static BOT_ACCESS_LIST: Op = Op {
    id: "bot.access",
    kind: OpKind::Read,
    summary: "Show a bot's reach policy and access list",
    http: Route {
        method: "GET",
        path: "/api/bots/{name}/access",
    },
    legacy: &[],
    cli: Some(["bot", "access"]),
    perm: "bot.read",
    resource_of: Some(bot_resource),
    class: None,
    work_of: None,
    security_check: None,
    handler: bot_access_list,
};

pub static BOT_ACCESS_ALLOW: Op = Op {
    id: "bot.access_allow",
    kind: OpKind::Write,
    summary: "Allow a principal to reach a bot",
    http: Route {
        method: "POST",
        path: "/api/bots/{name}/access",
    },
    legacy: &[],
    cli: None,
    perm: "iam.admin",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: bot_access_allow,
};

pub static BOT_ACCESS_DENY: Op = Op {
    id: "bot.access_deny",
    kind: OpKind::Destructive,
    summary: "Revoke a principal's reach permission on a bot",
    http: Route {
        method: "DELETE",
        path: "/api/bots/{name}/access",
    },
    legacy: &[],
    cli: None,
    perm: "iam.admin",
    resource_of: Some(bot_resource),
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: bot_access_deny,
};

fn access_principal(p: &str) -> String {
    match p.trim() {
        "local_bots" => iam::LOCAL_BOTS.into(),
        p if p.contains(':') || p == iam::AGENT => p.into(),
        p => format!("bot:{p}"),
    }
}

#[allow(clippy::too_many_arguments)]
fn change_binding(
    c: &Call,
    add: bool,
    principal: &str,
    role: bool,
    name: &str,
    resource: &str,
    why: Option<&str>,
) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let f = if add { iam::grant } else { iam::ungrant };
    let changed = f(
        &c.host.conn(false),
        &c.caller.iam_ctx,
        &c.caller.by,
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
        ServiceError::new(status, format!("{e:#}"))
    })?;
    let mut notice = Value::Null;
    if changed {
        let kind = if role { "role" } else { "permission" };
        let text = format!(
            "axe IAM: {} {} {kind} {name} {} {resource}{} (by {})",
            if add { "granted" } else { "revoked" },
            principal,
            if add { "on" } else { "from" },
            why.map(|w| format!(": {w}")).unwrap_or_default(),
            c.caller.by.actor
        );
        let bot_name = resource.strip_prefix("bot:").unwrap_or("");
        notice = c.host.owner_alert(bot_name, &text);
        axe_core::info!("axe server: {text} ({notice})");
        c.host.changed();
    }
    Reply::with(
        if add && changed { 201 } else { 200 },
        json!({
            "changed": changed,
            "principal": principal,
            "grant_kind": if role { "role" } else { "perm" },
            "grant": name,
            "resource": resource,
            "notice": notice,
        }),
    )
}

fn iam_list(c: &Call) -> Result<Reply, ServiceError> {
    let conn = c.host.conn(true);
    let list = iam::bindings(&conn, c.req.query("principal"), c.req.query("resource"))?;
    Reply::ok(json!({"bindings": list}))
}

fn parse_binding(c: &Call) -> Result<(Binding, bool, String), ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        binding: Binding,
        #[serde(flatten)]
        _who: Who,
    }
    let b: Body = c.req.json()?;
    let (role, name) = match (&b.binding.role, &b.binding.perm) {
        (Some(r), None) => (true, r.clone()),
        (None, Some(p)) => (false, p.clone()),
        _ => {
            return Err(ServiceError::bad_request(
                "give exactly one of role or perm",
            ))
        }
    };
    Ok((b.binding, role, name))
}

fn iam_grant(c: &Call) -> Result<Reply, ServiceError> {
    let (b, role, name) = parse_binding(c)?;
    let resource = b.resource.as_deref().unwrap_or("*");
    change_binding(
        c,
        true,
        b.principal.trim(),
        role,
        &name,
        resource,
        b.why.as_deref(),
    )
}

fn iam_revoke(c: &Call) -> Result<Reply, ServiceError> {
    let (b, role, name) = parse_binding(c)?;
    let resource = b.resource.as_deref().unwrap_or("*");
    change_binding(
        c,
        false,
        b.principal.trim(),
        role,
        &name,
        resource,
        b.why.as_deref(),
    )
}

fn iam_audit_wakes(c: &Call) -> Result<Reply, ServiceError> {
    let days: i64 = match c.req.query("days") {
        Some(d) => d
            .parse()
            .map_err(|_| ServiceError::bad_request(format!("invalid days {d:?}")))?,
        None => 30,
    };
    let now = remote::epoch();
    let conn = c.host.conn(true);
    let links = iam::audit_wakes(&conn, days, now)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    Reply::ok(json!({"days": days, "links": links}))
}

fn token_list(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let all = c.req.flag("all");
    let kind = c.req.query("kind");
    if let Some(k) = kind {
        if !iam::KINDS.contains(&k) {
            return Err(ServiceError::bad_request(format!(
                "unknown token kind {k:?}"
            )));
        }
    }
    let conn = c.host.conn(true);
    let mut list = iam::list(&conn, all, kind, now)?;
    if kind.is_none() {
        list.retain(|t| ![iam::RUN, iam::LOGIN_LINK, iam::PAIRING].contains(&t.kind.as_str()));
    }
    let access = list
        .iter()
        .map(|t| iam::key_access(&conn, t))
        .collect::<anyhow::Result<Vec<_>>>()?;
    Reply::ok(json!({
        "tokens": list,
        "current": c.caller.token_id,
        "access": access,
    }))
}

fn token_create(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        token: TokenCreate,
        #[serde(flatten)]
        _who: Who,
    }
    let now = remote::epoch();
    let b: Body = c.req.json()?;
    let node = match b.token.node.as_deref().filter(|n| !n.trim().is_empty()) {
        Some(n) => {
            Some(node_bind::parse(n).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?)
        }
        None => None,
    };
    if node.as_deref() == Some(node_bind::DEFAULT) {
        return Err(ServiceError::bad_request(
            "a node key names its node's id, not default",
        ));
    }
    let label = b
        .token
        .label
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty());
    let role = b.token.role.filter(|r| r != iam::ROLE_OWNER);
    let conn = c.host.conn(false);
    if let Some(n) = node.as_deref().and_then(node_bind::dispatcher_of) {
        node_bind::enroll(&conn, n).map_err(|e| ServiceError::new(409, format!("{e:#}")))?;
    }
    let new = iam::NewToken {
        principal: node.clone().unwrap_or_else(|| iam::OWNER.into()),
        kind: iam::API_KEY.into(),
        label,
        role_override: if node.is_some() { None } else { role },
        ttl: b.token.ttl,
        node,
        ..Default::default()
    };
    let (token, secret) = iam::mint(&conn, &new, &c.caller.by, now)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    drop(conn);
    c.host.changed();
    Reply::with(201, json!({"token": token, "secret": secret}))
}

fn token_pair(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let is_owner = c.caller.open || (!c.caller.ops && c.caller.iam_ctx.principal == iam::OWNER);
    if !is_owner {
        return Err(ServiceError::forbidden(
            "only the owner mints a pairing code",
        ));
    }
    let (code, secret) = iam::mint_pairing(&c.host.conn(false), &c.caller.by, now)?;
    c.host.changed();
    let server = c.host.portal_url();
    let link = server.as_deref().map(|s| {
        format!(
            "axe-desktop://connect?server={}&pair={secret}",
            channel::pct_encode(s)
        )
    });
    Reply::with(
        201,
        json!({
            "id": code.id,
            "code": secret,
            "expires_at": code.expires_at,
            "server": server,
            "link": link,
        }),
    )
}

fn token_revoke(c: &Call) -> Result<Reply, ServiceError> {
    let now = remote::epoch();
    let id_s = c.req.param("id");
    let id: i64 = id_s
        .parse()
        .map_err(|_| ServiceError::bad_request(format!("invalid token id {id_s:?}")))?;
    let b: TokenRevoke = serde_json::from_value(c.req.body.clone()).unwrap_or_default();
    let conn = c.host.conn(false);
    if iam::get(&conn, id)?.is_none() {
        return Err(ServiceError::not_found(format!("no token {id}")));
    }
    let out = iam::revoke(&conn, id, &c.caller.by, b.why.as_deref(), now)?;
    drop(conn);
    c.host.changed();
    Reply::ok(out)
}

fn safe_next(n: &str) -> bool {
    n.starts_with('/')
        && !n.starts_with("//")
        && !n.starts_with("/\\")
        && n.len() <= 2048
        && !n.chars().any(char::is_control)
}

fn web_login_link(c: &Call) -> Result<Reply, ServiceError> {
    let b: LoginLink = c.req.json()?;
    let next = match b.next.as_deref() {
        None => None,
        Some(n) if safe_next(n) => Some(n),
        Some(_) => {
            return Err(ServiceError::bad_request(
                "next must be a path on this server",
            ));
        }
    };
    let ttl = b.ttl.unwrap_or(LOGIN_DEFAULT_TTL);
    if !(LOGIN_MIN_TTL..=LOGIN_MAX_TTL).contains(&ttl) {
        return Err(ServiceError::bad_request("a login link lives 1m to 1h"));
    }
    if let Some(r) = b.role.as_deref() {
        if iam::role_perms(r).is_none() {
            return Err(ServiceError::bad_request(format!("unknown role {r:?}")));
        }
    }
    let (path, expires) = c
        .host
        .login_link(ttl, next, b.role.as_deref(), &c.caller.by)?;
    Reply::with(
        201,
        json!({
            "url": c.host.page_url(&path),
            "path": path,
            "expires_at": sealed::format_time(expires),
        }),
    )
}

fn bot_access_list(c: &Call) -> Result<Reply, ServiceError> {
    let name = c.req.param("name");
    let conn = c.host.conn(true);
    bot::get(&conn, name)?;
    let reach = iam::reach_of(&conn, name)?;
    let policy = iam::reach_policy(&conn, name)?;
    Reply::ok(json!({"bot": name, "policy": policy, "reach": reach}))
}

fn bot_access_change(c: &Call, add: bool) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        #[serde(flatten)]
        access: BotAccess,
        #[serde(flatten)]
        _who: Who,
    }
    let name = c.req.param("name");
    let b: Body = c.req.json()?;
    if add {
        bot::get(&c.host.conn(true), name)?;
    }
    let principal = access_principal(&b.access.principal);
    if principal == format!("bot:{name}") {
        return Err(ServiceError::bad_request(format!(
            "bot {name} always reaches itself"
        )));
    }
    change_binding(
        c,
        add,
        &principal,
        false,
        "bot.reach",
        &format!("bot:{name}"),
        b.access.why.as_deref(),
    )
}

fn bot_access_allow(c: &Call) -> Result<Reply, ServiceError> {
    bot_access_change(c, true)
}

fn bot_access_deny(c: &Call) -> Result<Reply, ServiceError> {
    bot_access_change(c, false)
}
