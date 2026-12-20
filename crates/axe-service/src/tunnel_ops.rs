//! `tunnel`: HTTP/WebSocket tunnels to a node's local apps (`axe_core::tunnel`).
use axe_core::{node_bind, remote, service, tunnel};
use serde::{Deserialize, Serialize};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Request, Route, ServiceError, Work};

const PERM: &str = "tunnel.rw";

/// Why every tunnel route answers 404 when tunnels are off.
const TUNNELS_OFF: &str = "tunnels are not enabled on this server: they need [server] domain \
     (a wildcard host for t-<id> sites) and [tunnels] enabled not set to false";

/// The window a tunnel list's access summary covers.
const ACCESS_WINDOW: i64 = 86_400;

/// Access log lines `GET /api/tunnels/{id}` returns unless `?limit=`.
const REQUESTS_SHOWN: i64 = 20;
const REQUESTS_MAX: i64 = 1000;

/// Request body of `tunnel.extend` (`POST /api/tunnels/{id}/extend`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Extend {
    pub ttl_seconds: i64,
}

/// A tunnel with its URL, as the API returns it.
#[derive(Serialize)]
struct TunnelView {
    #[serde(flatten)]
    tunnel: tunnel::Tunnel,
    url: String,
    /// `<bot>/<service>` for a service's tunnel (`axe service set --tunnel`).
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<String>,
    /// Its use over the last day (lists only).
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<tunnel::Access>,
}

fn tunnel_work(req: &Request) -> Work {
    Work::Tunnel(req.param("id").to_string())
}

pub static LIST: Op = Op {
    id: "tunnel.list",
    kind: OpKind::Read,
    summary: "List open tunnels (`?all=1` includes closed and expired)",
    http: Route {
        method: "GET",
        path: "/api/tunnels",
    },
    legacy: &[],
    cli: Some(["tunnel", "list"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: list,
};

pub static SHOW: Op = Op {
    id: "tunnel.show",
    kind: OpKind::Read,
    summary: "Show one tunnel, its events and recent requests (`?limit=`)",
    http: Route {
        method: "GET",
        path: "/api/tunnels/{id}",
    },
    legacy: &[],
    cli: Some(["tunnel", "show"]),
    perm: PERM,
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: show,
};

pub static ADD: Op = Op {
    id: "tunnel.add",
    kind: OpKind::Write,
    summary: "Open a tunnel to a local port on the owner's node (201)",
    http: Route {
        method: "POST",
        path: "/api/tunnels",
    },
    legacy: &[],
    cli: Some(["tunnel", "add"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(|_| Work::NewTunnel),
    security_check: None,
    handler: add,
};

pub static EXTEND: Op = Op {
    id: "tunnel.extend",
    kind: OpKind::Write,
    summary: "Extend a tunnel's lifetime from now",
    http: Route {
        method: "POST",
        path: "/api/tunnels/{id}/extend",
    },
    legacy: &[],
    cli: Some(["tunnel", "extend"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(tunnel_work),
    security_check: None,
    handler: extend,
};

pub static RM: Op = Op {
    id: "tunnel.rm",
    kind: OpKind::Destructive,
    summary: "Close a tunnel",
    http: Route {
        method: "DELETE",
        path: "/api/tunnels/{id}",
    },
    legacy: &[],
    cli: Some(["tunnel", "rm"]),
    perm: PERM,
    resource_of: None,
    class: Some(Class::Work),
    work_of: Some(tunnel_work),
    security_check: None,
    handler: rm,
};

fn prepare(call: &Call) -> Result<i64, ServiceError> {
    if !call.host.tunnels_enabled() {
        return Err(ServiceError::not_found(TUNNELS_OFF));
    }
    let now = remote::epoch();
    call.host.tunnel_settle();
    tunnel::expire_due(&mut call.host.conn(false), now)?;
    Ok(now)
}

fn view(call: &Call, t: tunnel::Tunnel) -> TunnelView {
    let url = call.host.tunnel_url(&t.id).unwrap_or_default();
    TunnelView {
        url,
        tunnel: t,
        service: None,
        access: None,
    }
}

fn list(call: &Call) -> Result<Reply, ServiceError> {
    let now = prepare(call)?;
    let conn = call.host.conn(true);
    let all = tunnel::list(&conn, call.req.flag("all"))?;
    let services = service::tunnel_services(&conn)?;
    let since = tunnel::at(now - ACCESS_WINDOW);
    let mut views = Vec::with_capacity(all.len());
    for t in all {
        let mut v = view(call, t);
        v.access = Some(tunnel::access(&conn, &v.tunnel.id, &since)?);
        v.service = services.get(&v.tunnel.id).cloned();
        views.push(v);
    }
    Reply::ok(views)
}

fn show(call: &Call) -> Result<Reply, ServiceError> {
    prepare(call)?;
    let id = call.req.param("id");
    let limit = match call.req.query("limit") {
        Some(l) => l
            .parse::<i64>()
            .map_err(|_| ServiceError::bad_request(format!("invalid limit {l:?}")))?,
        None => REQUESTS_SHOWN,
    }
    .clamp(1, REQUESTS_MAX);
    let conn = call.host.conn(true);
    let t = tunnel::get(&conn, id)?;
    let events = tunnel::events(&conn, id)?;
    let requests = tunnel::requests(&conn, id, limit)?;
    let mut tv = view(call, t);
    tv.service = service::tunnel_services(&conn)?.remove(id);
    let mut v = serde_json::to_value(tv).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    v["events"] =
        serde_json::to_value(events).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    v["requests"] =
        serde_json::to_value(requests).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
    Reply::ok(v)
}

fn add(call: &Call) -> Result<Reply, ServiceError> {
    let now = prepare(call)?;
    let new: tunnel::NewTunnel = call.req.json()?;
    let actor = call.actor()?;
    let work = {
        let conn = call.host.conn(true);
        tunnel_node(&conn, call.caller, &new)?
    };
    let node = call.host.node_for_work(&work);
    let (default_ttl, caps) = call.host.tunnel_config();
    let t = tunnel::add(
        &mut call.host.conn(false),
        &actor,
        &new,
        node.as_deref(),
        default_ttl,
        caps,
        now,
    )?;
    Reply::with(201, view(call, t))
}

/// The node that reaches a new tunnel's target (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §1.3, ST-3 A):
/// inside a run (a bot, task or service credential) the node the caller
/// runs on, and a `--node` naming another is refused; outside one the
/// `--node` named, one of the owner's allowed nodes (a task's: its pinned
/// node once it ran), required when there are several, else the only one.
fn tunnel_node(
    conn: &axe_core::Connection,
    caller: &crate::Caller,
    new: &tunnel::NewTunnel,
) -> Result<String, ServiceError> {
    let owner = new.owner.as_str();
    let named = new
        .node
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(node_bind::parse_placement)
        .transpose()?;
    let here = node_bind::caller_node(
        conn,
        caller.token_id,
        caller.token_kind.as_deref(),
        caller.run_id,
        caller.context_id.as_deref(),
    )?;
    if let Some(here) = here {
        return match named {
            Some(n) if n != here => Err(ServiceError::new(
                403,
                format!(
                    "a tunnel opened from a run binds to the node the run is on ({here}); \
                     --node {n} names another"
                ),
            )),
            _ => Ok(here),
        };
    }
    let allowed = match owner.strip_prefix("task:").map(str::parse::<i64>) {
        Some(Ok(t)) => node_bind::task_nodes(conn, t)?,
        _ => node_bind::owner_nodes(conn, Some(owner))?,
    };
    match named {
        Some(n) => Ok(node_bind::check_allowed(&allowed, &n)?),
        None if allowed.len() > 1 => Err(ServiceError::bad_request(format!(
            "{owner} is allowed on {} nodes ({}): name the node that reaches the target with --node",
            allowed.len(),
            allowed.join(", ")
        ))),
        None => Ok(allowed
            .into_iter()
            .next()
            .unwrap_or_else(|| node_bind::UNBOUND.to_string())),
    }
}

fn extend(call: &Call) -> Result<Reply, ServiceError> {
    let now = prepare(call)?;
    let id = call.req.param("id");
    let b: Extend = call.req.json()?;
    let actor = call.actor()?;
    let t = tunnel::extend(&mut call.host.conn(false), &actor, id, b.ttl_seconds, now)?;
    Reply::ok(view(call, t))
}

fn rm(call: &Call) -> Result<Reply, ServiceError> {
    let now = prepare(call)?;
    let id = call.req.param("id");
    let actor = call.actor()?;
    let t = tunnel::close(&mut call.host.conn(false), &actor, id, now)?;
    Reply::ok(view(call, t))
}
