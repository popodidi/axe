//! Principal-owned subscriptions, notifications and notification sinks.
//! Each op names a principal (`?principal=` on a read, `principal` in a
//! write's body; none: the caller's own). Writes are [`Class::Work`] with
//! [`Work::Principal`].
use axe_core::iam;
use axe_core::notification::{self, ReadWhat, SinkChange};
use axe_core::remote;
use axe_core::subscription::{self, Change, Target};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Request, ServiceError, Work};

pub(crate) fn principal_work(_: &Request) -> Work {
    Work::Principal
}

/// The principal a call acts on (`given`, else the caller's own), once the
/// caller may: itself, anyone for the owner, another bot with `bot.control`.
pub(crate) fn target(call: &Call, given: Option<&str>) -> Result<String, ServiceError> {
    let conn = call.host.conn(true);
    let me = call.caller.chat_principal(&conn, None, None)?;
    let Some(p) = given.map(str::trim).filter(|p| !p.is_empty()) else {
        return Ok(me);
    };
    let p = match p {
        "human" => iam::OWNER.to_string(),
        p => p.to_string(),
    };
    if p != iam::OWNER && !p.starts_with("bot:") {
        return Err(ServiceError::bad_request(format!(
            "principal {p:?}: owner or bot:<name>"
        )));
    }
    if me == p || me == iam::OWNER {
        return Ok(p);
    }
    let controls = if p.starts_with("bot:") {
        match call.caller.bot.as_ref().or(call.caller.checked.as_ref()) {
            Some(ctx) => iam::check(&conn, ctx, "bot.control", &p)?,
            None => false,
        }
    } else {
        false
    };
    if controls {
        return Ok(p);
    }
    Err(ServiceError::forbidden(format!(
        "{me} may not read or change {p}'s subscriptions and notifications: a principal manages its own"
    )))
}

fn why_of(principal: &str, why: Option<String>) -> Result<String, ServiceError> {
    match why.filter(|w| !w.trim().is_empty()) {
        Some(w) => Ok(w),
        None if principal == iam::OWNER => Ok(String::new()),
        None => Err(ServiceError::bad_request(
            "why is required for a bot's subscription",
        )),
    }
}

pub(crate) fn num_query(req: &Request, k: &str) -> Result<Option<i64>, ServiceError> {
    req.query(k)
        .map(|v| {
            v.trim_start_matches('#')
                .parse()
                .map_err(|_| ServiceError::bad_request(format!("invalid {k} {v:?}")))
        })
        .transpose()
}

fn parse_notif_id(s: &str) -> Result<i64, ServiceError> {
    s.parse()
        .map_err(|_| ServiceError::not_found(format!("notification {s:?} not found")))
}

#[derive(Deserialize)]
struct SubscribeBody {
    principal: Option<String>,
    #[serde(flatten)]
    change: Change,
    why: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize)]
struct RemoveBody {
    principal: Option<String>,
    label: Option<String>,
    #[serde(default)]
    all: bool,
    task: Option<i64>,
    service: Option<String>,
    routine: Option<String>,
    chat: Option<String>,
    bot: Option<String>,
    why: Option<String>,
    #[serde(flatten)]
    who: Who,
}

#[derive(Deserialize, Default)]
struct ReadBody {
    principal: Option<String>,
    #[serde(flatten)]
    what: ReadWhat,
}

#[derive(Deserialize)]
struct SinkBody {
    principal: Option<String>,
    #[serde(flatten)]
    change: SinkChange,
}

/// Request body for `subscription.rm` (from the CLI).
#[derive(Debug, Clone, Default, Serialize)]
pub struct Unsubscribe {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub principal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub all: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routine: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

pub static SUBSCRIPTION_LIST: Op = Op {
    id: "subscription.list",
    kind: OpKind::Read,
    summary: "List a principal's subscriptions",
    http: crate::Route {
        method: "GET",
        path: "/api/subscriptions",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let p = target(call, call.req.query("principal"))?;
        let subs = subscription::list_of(&call.host.conn(true), &p)?;
        Reply::ok(json!({"principal": p, "subscriptions": subs}))
    },
};

pub static SUBSCRIPTION_ADD: Op = Op {
    id: "subscription.add",
    kind: OpKind::Write,
    summary: "Add or update a principal's subscription",
    http: crate::Route {
        method: "POST",
        path: "/api/subscriptions",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        let b: SubscribeBody = call.req.json()?;
        let p = target(call, b.principal.as_deref())?;
        let why = why_of(&p, b.why)?;
        let actor = call.caller.actor(b.who.actor, b.who.session);
        let now = remote::epoch();
        let s = subscription::subscribe_as(
            &mut call.host.conn(false),
            &actor,
            &p,
            &b.change,
            &why,
            now,
        )?;
        Reply::ok(s)
    },
};

pub static SUBSCRIPTION_RM: Op = Op {
    id: "subscription.rm",
    kind: OpKind::Destructive,
    summary: "Remove a principal's subscription",
    http: crate::Route {
        method: "DELETE",
        path: "/api/subscriptions",
    },
    legacy: &[crate::Route {
        method: "POST",
        path: "/api/subscriptions/remove",
    }],
    cli: None,
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        let b: RemoveBody = call.req.json()?;
        let p = target(call, b.principal.as_deref())?;
        let why = why_of(&p, b.why)?;
        let actor = call.caller.actor(b.who.actor, b.who.session);
        let t = match (&b.task, &b.service, &b.routine, &b.chat, &b.bot) {
            (Some(t), ..) => Target::Task(*t),
            (_, Some(s), ..) => Target::Service(s),
            (_, _, Some(r), ..) => Target::Routine(r),
            (_, _, _, Some(c), _) => Target::Chat(c),
            (.., Some(bt)) => Target::Bot(bt),
            _ if b.all => Target::All,
            _ => Target::Label(b.label.as_deref()),
        };
        subscription::unsubscribe_as(&mut call.host.conn(false), &actor, &p, &t, &why)?;
        Reply::ok(json!({"removed": true}))
    },
};

pub static NOTIFICATION_LIST: Op = Op {
    id: "notification.list",
    kind: OpKind::Read,
    summary: "List a principal's notifications and unread cursor",
    http: crate::Route {
        method: "GET",
        path: "/api/notifications",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let p = target(call, call.req.query("principal"))?;
        let q = notification::Query {
            unread: matches!(call.req.query("unread"), Some("1" | "true")),
            after: num_query(call.req, "after")?,
            limit: num_query(call.req, "limit")?,
        };
        let conn = call.host.conn(true);
        let list = notification::list(&conn, &p, &q)?;
        let cursor = notification::cursor(&conn, &p)?;
        Reply::ok(json!({"principal": p, "notifications": list, "cursor": cursor}))
    },
};

pub static NOTIFICATION_SHOW: Op = Op {
    id: "notification.show",
    kind: OpKind::Read,
    summary: "Show one notification of a principal",
    http: crate::Route {
        method: "GET",
        path: "/api/notifications/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let p = target(call, call.req.query("principal"))?;
        let nid = parse_notif_id(call.req.param("id"))?;
        let item = notification::get(&call.host.conn(true), &p, nid)?;
        Reply::ok(item)
    },
};

pub static NOTIFICATION_READ: Op = Op {
    id: "notification.read",
    kind: OpKind::Write,
    summary: "Mark notifications read for a principal",
    http: crate::Route {
        method: "POST",
        path: "/api/notifications/read",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        let b: ReadBody = call.req.json()?;
        let p = target(call, b.principal.as_deref())?;
        let read = notification::read(&mut call.host.conn(false), &p, &b.what)?;
        Reply::ok(json!({"read": read}))
    },
};

pub static NOTIFICATION_READ_ONE: Op = Op {
    id: "notification.read_one",
    kind: OpKind::Write,
    summary: "Mark one notification read for a principal",
    http: crate::Route {
        method: "POST",
        path: "/api/notifications/{id}/read",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        let b: ReadBody = call.req.json().unwrap_or_default();
        let p = target(call, b.principal.as_deref())?;
        let nid = parse_notif_id(call.req.param("id"))?;
        let what = ReadWhat {
            ids: vec![nid],
            ..ReadWhat::default()
        };
        let read = notification::read(&mut call.host.conn(false), &p, &what)?;
        Reply::ok(json!({"read": read}))
    },
};

pub static NOTIFICATION_SINKS: Op = Op {
    id: "notification.sinks",
    kind: OpKind::Read,
    summary: "List a principal's notification delivery sinks",
    http: crate::Route {
        method: "GET",
        path: "/api/notification-sinks",
    },
    legacy: &[],
    cli: None,
    perm: "bot.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let p = target(call, call.req.query("principal"))?;
        let sinks = notification::sinks(&call.host.conn(true), &p)?;
        Reply::ok(json!({"principal": p, "sinks": sinks}))
    },
};

pub static NOTIFICATION_SINK_SET: Op = Op {
    id: "notification.sink_set",
    kind: OpKind::Write,
    summary: "Register or update a principal's notification delivery sink",
    http: crate::Route {
        method: "POST",
        path: "/api/notification-sinks",
    },
    legacy: &[],
    cli: None,
    perm: "bot.self",
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(principal_work),
    security_check: None,
    handler: |call| {
        let b: SinkBody = call.req.json()?;
        let p = target(call, b.principal.as_deref())?;
        let sink = notification::set_sink(&mut call.host.conn(false), &p, &b.change)?;
        Reply::ok(sink)
    },
};
