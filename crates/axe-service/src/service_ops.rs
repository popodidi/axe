//! `service`: long-running and scheduled processes owned by a bot
//! (`axe_core::service`).
use axe_core::{db, service};
use serde::{Deserialize, Serialize};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Request, Route, ServiceError, Work};

const PERM: &str = "service.manage";
const LOG_LINES_MAX: u64 = 2000;

/// Request body of `service.set` (`PUT /api/services/{name}`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Set {
    pub service: service::NewService,
    /// `bot:<name>` (`service set --owner`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Labels to add (`service set --label`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub label: Vec<String>,
    /// Labels to remove (`service set --unlabel`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unlabel: Vec<String>,
    /// The node it runs on (`service set --node`): one of its owner's
    /// allowed nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

fn service_work(req: &Request) -> Work {
    let bot = match req.param("bot") {
        "" => None,
        b => Some(b.to_string()),
    };
    Work::Service {
        bot,
        name: req.param("name").to_string(),
    }
}

pub static LIST: Op = Op {
    id: "service.list",
    kind: OpKind::Read,
    summary: "List services (`?owner=`, `?label=`, `?kind=`)",
    http: Route {
        method: "GET",
        path: "/api/services",
    },
    legacy: &[Route {
        method: "GET",
        path: "/api/bots/{bot}/services",
    }],
    cli: Some(["service", "list"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static SHOW: Op = Op {
    id: "service.show",
    kind: OpKind::Read,
    summary: "Show one service: declaration, state and tunnel address",
    http: Route {
        method: "GET",
        path: "/api/services/{name}",
    },
    legacy: &[Route {
        method: "GET",
        path: "/api/bots/{bot}/services/{name}",
    }],
    cli: Some(["service", "show"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static SET: Op = Op {
    id: "service.set",
    kind: OpKind::Write,
    summary: "Declare or replace a service",
    http: Route {
        method: "PUT",
        path: "/api/services/{name}",
    },
    legacy: &[Route {
        method: "PUT",
        path: "/api/bots/{bot}/services/{name}",
    }],
    cli: Some(["service", "set"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(service_work),
    security_check: None,
    handler: set,
};

pub static START: Op = Op {
    id: "service.start",
    kind: OpKind::Write,
    summary: "Enable a service so its node runs it",
    http: Route {
        method: "POST",
        path: "/api/services/{name}/start",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/bots/{bot}/services/{name}/start",
    }],
    cli: Some(["service", "start"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(service_work),
    security_check: None,
    handler: start,
};

pub static STOP: Op = Op {
    id: "service.stop",
    kind: OpKind::Write,
    summary: "Disable a service so its node stops it",
    http: Route {
        method: "POST",
        path: "/api/services/{name}/stop",
    },
    legacy: &[Route {
        method: "POST",
        path: "/api/bots/{bot}/services/{name}/stop",
    }],
    cli: Some(["service", "stop"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(service_work),
    security_check: None,
    handler: stop,
};

pub static RM: Op = Op {
    id: "service.rm",
    kind: OpKind::Destructive,
    summary: "Remove a service declaration and close its tunnel",
    http: Route {
        method: "DELETE",
        path: "/api/services/{name}",
    },
    legacy: &[Route {
        method: "DELETE",
        path: "/api/bots/{bot}/services/{name}",
    }],
    cli: Some(["service", "rm"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(service_work),
    security_check: None,
    handler: rm,
};

pub static LOG: Op = Op {
    id: "service.log",
    kind: OpKind::Read,
    summary: "Tail a service's log from its node (`?lines=`, default 100)",
    http: Route {
        method: "GET",
        path: "/api/services/{name}/logs",
    },
    legacy: &[Route {
        method: "GET",
        path: "/api/bots/{bot}/services/{name}/logs",
    }],
    cli: Some(["service", "log"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: log,
};

fn bot_param<'a>(call: &'a Call) -> Option<&'a str> {
    match call.req.param("bot") {
        "" => None,
        b => Some(b),
    }
}

fn view(call: &Call, mut s: service::Service) -> service::Service {
    s.tunnel_url = match &s.tunnel_id {
        Some(id) if s.spec.tunnel.is_some() => call.host.tunnel_url(id),
        _ => None,
    };
    s
}

fn named(call: &Call) -> Result<service::Service, ServiceError> {
    let name = call.req.param("name");
    let conn = call.host.conn(true);
    let s = match bot_param(call) {
        Some(b) => service::get_owned(&conn, b, name)?,
        None => service::get(&conn, name)?,
    };
    Ok(s)
}

fn list(call: &Call) -> Result<Reply, ServiceError> {
    let owner = match bot_param(call) {
        Some(b) => Some(format!("bot:{b}")),
        None => call.req.query("owner").map(String::from),
    };
    let f = service::Filter {
        owner,
        labels: db::label_filter(call.req.query("label"))?,
        kind: call.req.query("kind").map(String::from),
    };
    let all = service::list_filtered(&call.host.conn(true), &f)?;
    let out: Vec<service::Service> = all.into_iter().map(|s| view(call, s)).collect();
    Reply::ok(out)
}

fn show(call: &Call) -> Result<Reply, ServiceError> {
    Reply::ok(view(call, named(call)?))
}

fn set(call: &Call) -> Result<Reply, ServiceError> {
    let b: Set = call.req.json()?;
    let actor = call.actor()?;
    let bot = bot_param(call);
    let name = call.req.param("name");
    let tunnels = call.host.service_tunnels();
    let caller_bot = match bot {
        Some(b) => Some(format!("bot:{b}")),
        None => call.caller.acts_as(&call.host.conn(true))?,
    };
    // A bot's legacy route declares the bot's own: never another's.
    let d = service::Declare {
        owner: if bot.is_some() { None } else { b.owner },
        caller_bot,
        label: b.label,
        unlabel: b.unlabel,
        node: b.node,
    };
    let s = service::declare(
        &mut call.host.conn(false),
        &actor,
        name,
        &b.service,
        &d,
        tunnels.as_ref(),
    )?;
    Reply::ok(view(call, s))
}

fn start(call: &Call) -> Result<Reply, ServiceError> {
    switch(call, true)
}

fn stop(call: &Call) -> Result<Reply, ServiceError> {
    switch(call, false)
}

fn switch(call: &Call, on: bool) -> Result<Reply, ServiceError> {
    let actor = call.actor()?;
    let name = call.req.param("name");
    named(call)?;
    let tunnels = call.host.service_tunnels();
    let s = service::set_enabled(
        &mut call.host.conn(false),
        &actor,
        name,
        on,
        tunnels.as_ref(),
    )?;
    Reply::ok(view(call, s))
}

fn rm(call: &Call) -> Result<Reply, ServiceError> {
    let actor = call.actor()?;
    let name = call.req.param("name");
    named(call)?;
    Reply::ok(service::remove(&mut call.host.conn(false), &actor, name)?)
}

fn log(call: &Call) -> Result<Reply, ServiceError> {
    let lines = match call.req.query("lines") {
        Some(l) => l
            .parse::<u64>()
            .ok()
            .filter(|n| (1..=LOG_LINES_MAX).contains(n))
            .ok_or_else(|| {
                ServiceError::bad_request(format!("lines must be 1..{LOG_LINES_MAX}"))
            })?,
        None => 100,
    };
    let s = view(call, named(call)?);
    // Its log is on the node it runs on (store doc T4), else on the node
    // that last ran it (an unbound service).
    let node = {
        let conn = call.host.conn(true);
        service::node_of(&conn, &s)?
    };
    let on = call
        .host
        .node_for_work(&node)
        .or_else(|| s.status.dispatcher.clone());
    let mut response = call.host.service_log(on, &s.home, &s.name, lines);
    response["service"] =
        serde_json::to_value(&s).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    Reply::ok(response)
}
