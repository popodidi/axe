//! Ask operations (`ask.*`): list, stats, retro preview, show, rate,
//! recommend and accept recommendations.
use axe_core::{ask, flow, routine};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

/// `POST /api/asks/{id}/rate` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rate {
    pub rating: String,
}

/// `POST /api/asks/{id}/rec` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecOne {
    pub rating: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

/// `POST /api/asks/recs` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecMany {
    pub recs: Vec<ask::Rec>,
}

/// `POST /api/asks/accept` request body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Accept {
    pub asks: Vec<String>,
}

pub static LIST: Op = Op {
    id: "ask.list",
    kind: OpKind::Read,
    summary: "List asks in a time window",
    http: Route {
        method: "GET",
        path: "/api/asks",
    },
    legacy: &[],
    cli: Some(["ask", "list"]),
    perm: "ask.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static STATS: Op = Op {
    id: "ask.stats",
    kind: OpKind::Read,
    summary: "Summarize ask counts and ratings over a window",
    http: Route {
        method: "GET",
        path: "/api/asks/stats",
    },
    legacy: &[],
    cli: Some(["ask", "stats"]),
    perm: "ask.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: stats,
};

pub static RETRO: Op = Op {
    id: "ask.retro",
    kind: OpKind::Read,
    summary: "Preview the retro card of unrated asks",
    http: Route {
        method: "GET",
        path: "/api/asks/retro",
    },
    legacy: &[],
    cli: Some(["ask", "retro"]),
    perm: "ask.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: retro,
};

pub static SHOW: Op = Op {
    id: "ask.show",
    kind: OpKind::Read,
    summary: "Show one ask by id",
    http: Route {
        method: "GET",
        path: "/api/asks/{id}",
    },
    legacy: &[],
    cli: None,
    perm: "ask.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static RATE: Op = Op {
    id: "ask.rate",
    kind: OpKind::Write,
    summary: "Rate an ask",
    http: Route {
        method: "POST",
        path: "/api/asks/{id}/rate",
    },
    legacy: &[],
    cli: Some(["ask", "rate"]),
    perm: "ask.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: rate,
};

pub static REC: Op = Op {
    id: "ask.rec",
    kind: OpKind::Write,
    summary: "Record a rating recommendation for one ask",
    http: Route {
        method: "POST",
        path: "/api/asks/{id}/rec",
    },
    legacy: &[],
    cli: Some(["ask", "rec"]),
    perm: "ask.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: rec,
};

pub static RECS: Op = Op {
    id: "ask.recs",
    kind: OpKind::Write,
    summary: "Record rating recommendations for several asks",
    http: Route {
        method: "POST",
        path: "/api/asks/recs",
    },
    legacy: &[],
    cli: None,
    perm: "ask.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: recs,
};

pub static ACCEPT: Op = Op {
    id: "ask.accept",
    kind: OpKind::Write,
    summary: "Accept the current recommendations of unrated asks",
    http: Route {
        method: "POST",
        path: "/api/asks/accept",
    },
    legacy: &[],
    cli: Some(["ask", "accept"]),
    perm: "ask.rw",
    resource_of: None,
    class: Some(Class::Collaboration),
    work_of: None,
    security_check: None,
    handler: accept,
};

fn asks_until(c: &Call, now: i64) -> Result<i64, ServiceError> {
    match c.req.query("until") {
        Some(s) => {
            flow::parse_bound(s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
        }
        None => Ok(now + 1),
    }
}

fn retro_limit(s: Option<&str>) -> Result<Option<usize>, ServiceError> {
    let Some(s) = s else {
        return Ok(None);
    };
    match s.trim().parse::<usize>() {
        Ok(n) if (1..=ask::RETRO_ITEMS).contains(&n) => Ok(Some(n)),
        _ => Err(ServiceError::bad_request(format!(
            "limit {s:?}: expected 1 to {} asks",
            ask::RETRO_ITEMS
        ))),
    }
}

fn list(c: &Call) -> Result<Reply, ServiceError> {
    let now = routine::now();
    let since_s = c.req.query("since").unwrap_or("7d");
    let since =
        flow::parse_bound(since_s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let until = asks_until(c, now)?;
    let f = ask::Filter {
        since,
        until,
        label: c.req.query("label").or_else(|| c.req.query("project")),
        bot: c.req.query("bot"),
        kind: c.req.query("kind"),
        unrated: c.req.flag("unrated"),
    };
    let conn = c.host.conn(true);
    Reply::ok(ask::list(&conn, &f)?)
}

fn stats(c: &Call) -> Result<Reply, ServiceError> {
    let now = routine::now();
    let since_s = c.req.query("since").unwrap_or("28d");
    let since =
        flow::parse_bound(since_s, now).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    let until = asks_until(c, now)?;
    if since >= until {
        return Err(ServiceError::bad_request("since must be before until"));
    }
    let conn = c.host.conn(true);
    Reply::ok(ask::stats(
        &conn,
        c.req.query("label").or_else(|| c.req.query("project")),
        since,
        until,
    )?)
}

fn retro(c: &Call) -> Result<Reply, ServiceError> {
    let limit = retro_limit(c.req.query("limit"))?;
    let now = routine::now();
    let conn = c.host.conn(true);
    let out = if let Some(b) = c.req.query("bot") {
        ask::bot_retro(&conn, now, b, limit)?
    } else {
        let scope = ask::RetroScope {
            limit,
            ..Default::default()
        };
        ask::retro(&conn, now, &scope)?
    };
    Reply::ok(out)
}

fn show(c: &Call) -> Result<Reply, ServiceError> {
    let id = c.req.param("id");
    let conn = c.host.conn(true);
    let out = ask::find(&conn, id).map_err(|e| ServiceError::not_found(format!("{e:#}")))?;
    Reply::ok(out)
}

fn rate(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        rating: String,
        #[serde(flatten)]
        who: Who,
    }
    let id = c.req.param("id");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let mut conn = c.host.conn(false);
    let a = ask::rate(&mut conn, &actor, id, &b.rating)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    drop(conn);
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Tasks,
    ]));
    Reply::ok(a)
}

fn rec(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        rating: String,
        why: Option<String>,
        #[serde(flatten)]
        who: Who,
    }
    let id = c.req.param("id");
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let rec = ask::Rec {
        ask: id.to_string(),
        rating: b.rating,
        why: b.why,
    };
    let mut conn = c.host.conn(false);
    let mut a = ask::recommend(&mut conn, &actor, &[rec])
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    drop(conn);
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Tasks,
    ]));
    Reply::ok(a.pop())
}

fn recs(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        recs: Vec<ask::Rec>,
        #[serde(flatten)]
        who: Who,
    }
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let mut conn = c.host.conn(false);
    let a = ask::recommend(&mut conn, &actor, &b.recs)
        .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
    drop(conn);
    c.host.changed_on(&axe_core::topic::Topics::of([
        axe_core::topic::Topic::Tasks,
    ]));
    Reply::ok(a)
}

fn accept(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    struct Body {
        asks: Vec<String>,
        #[serde(flatten)]
        who: Who,
    }
    let b: Body = c.req.json()?;
    let actor = c.caller.actor(b.who.actor, b.who.session);
    let items = {
        let conn = c.host.conn(true);
        ask::recs_of(&conn, &b.asks).map_err(|e| ServiceError::bad_request(format!("{e:#}")))?
    };
    let n = c.host.accept_recs(&actor, &items)?;
    Reply::ok(json!({ "accepted": n }))
}
