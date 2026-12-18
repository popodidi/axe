//! Node lifecycle and telemetry operations (`node.*`).
//! Unauthenticated `POST /api/nodes/join` stays an explicit transport adapter
//! in `axe-server` (its join code is its own credential).
use axe_core::topic::{Topic, Topics};
use axe_core::{bot, iam, node_bind, node_identity, remote};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::op::{Call, Who};
use crate::{Class, Op, OpKind, Reply, Route, ServiceError};

const ROTATE_GRACE: i64 = 3600;

fn named(name: &str) -> Result<String, ServiceError> {
    node_bind::name(name).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
}

fn migrate_problems(bots: &Value) -> Vec<String> {
    bots.as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["ok"] != true)
        .map(|p| {
            let bot = p["bot"].as_str().unwrap_or("?");
            let errs: Vec<&str> = p["problems"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            format!("{bot}: {}", errs.join(", "))
        })
        .collect()
}

/// Request body for `node.add`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Add {
    pub name: String,
}

/// Request body for `node.code`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JoinCode {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Request body for `node.drain`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Drain {
    #[serde(default)]
    pub stop_services: bool,
}

/// Request body for `node.set`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Set {
    #[serde(default)]
    pub label: Vec<String>,
    #[serde(default)]
    pub unlabel: Vec<String>,
}

/// Request body for `node.migrate`.
#[derive(Debug, Clone, Serialize)]
pub struct Migrate {
    pub to: String,
    pub why: String,
    pub dry_run: bool,
    pub stop: bool,
}

#[derive(Deserialize)]
struct MigrateBody {
    to: String,
    why: String,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    stop: bool,
    #[serde(flatten)]
    who: Who,
}

/// Request body for `node.rotate-key`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RotateKey {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grace_seconds: Option<i64>,
}

/// Request body for `node.reconcile`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Reconcile {
    pub note: String,
}

/// Request body for `node.rm`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Rm {
    #[serde(default)]
    pub force: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn drain_op(call: &Call, action: &str) -> Result<Reply, ServiceError> {
    let b: Drain = serde_json::from_value(call.req.body.clone()).unwrap_or_default();
    let name = named(call.req.param("name"))?;
    let to = if action == "drain" {
        "draining"
    } else {
        "active"
    };
    let now = remote::epoch();
    let by = &call.caller.by;
    let (from, was_stopping) = {
        let mut conn = call.host.conn(false);
        let tx = conn.transaction().map_err(anyhow::Error::from)?;
        let was = node_bind::meta(&tx, &name)
            .map(|m| m.stop_services)
            .unwrap_or(false);
        let from = node_bind::set_state(&tx, &name, to, b.stop_services)?;
        if from != to || was != (to == "draining" && b.stop_services) {
            iam::record(
                &tx,
                by,
                &format!("node_{action}"),
                &node_bind::of_dispatcher(&name),
                &json!({"from": from, "to": to, "stop_services": b.stop_services}),
                None,
                now,
            )?;
        }
        tx.commit().map_err(anyhow::Error::from)?;
        (from, was)
    };
    if from != to || was_stopping != b.stop_services {
        axe_core::info!(
            "axe server: node {name}: {from} -> {to}{}",
            if to == "draining" && b.stop_services {
                " (services stop too)"
            } else {
                ""
            }
        );
    }
    if to == "draining" && (from != to || was_stopping != b.stop_services) {
        call.host.node_warn_drain(&name, b.stop_services, now);
    }
    call.host.changed_on(&Topics::of([Topic::Node]));
    let n = node_bind::get(&call.host.conn(true), &name)?;
    Reply::ok(call.host.node_view(n))
}

pub static LIST: Op = Op {
    id: "node.list",
    kind: OpKind::Read,
    summary: "List enrolled nodes",
    http: Route {
        method: "GET",
        path: "/api/nodes",
    },
    legacy: &[],
    cli: Some(["node", "list"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let list = node_bind::list(&call.host.conn(true), call.req.flag("all"))?;
        let views: Vec<Value> = list.into_iter().map(|n| call.host.node_view(n)).collect();
        Reply::ok(views)
    },
};

pub static SHOW: Op = Op {
    id: "node.show",
    kind: OpKind::Read,
    summary: "Show one enrolled node",
    http: Route {
        method: "GET",
        path: "/api/nodes/{name}",
    },
    legacy: &[],
    cli: Some(["node", "show"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = named(call.req.param("name"))?;
        let n = node_bind::get(&call.host.conn(true), &name)?;
        Reply::ok(call.host.node_view(n))
    },
};

pub static ADD: Op = Op {
    id: "node.add",
    kind: OpKind::Write,
    summary: "Enroll a node with a static key",
    http: Route {
        method: "POST",
        path: "/api/nodes",
    },
    legacy: &[],
    cli: Some(["node", "add"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: Add = call.req.json()?;
        let name = named(&b.name)?;
        let now = remote::epoch();
        let by = &call.caller.by;
        let (token, secret) = {
            let mut conn = call.host.conn(false);
            let tx = conn.transaction().map_err(anyhow::Error::from)?;
            node_bind::add(&tx, &name)?;
            let key = node_bind::mint_key(&tx, &name, by, now)?;
            iam::record(
                &tx,
                by,
                "node_add",
                &node_bind::of_dispatcher(&name),
                &json!({"token": key.0}),
                None,
                now,
            )?;
            tx.commit().map_err(anyhow::Error::from)?;
            key
        };
        axe_core::info!("axe server: node {name} enrolled (key {token})");
        let n = node_bind::get(&call.host.conn(true), &name)?;
        Reply::with(
            201,
            json!({
                "node": call.host.node_view(n),
                "token": token,
                "secret": secret,
                "server": call.host.portal_url(),
            }),
        )
    },
};

pub static CODE: Op = Op {
    id: "node.code",
    kind: OpKind::Write,
    summary: "Mint a 10-minute node join code",
    http: Route {
        method: "POST",
        path: "/api/nodes/join-codes",
    },
    legacy: &[],
    cli: Some(["node", "code"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: JoinCode = call.req.json()?;
        let now = remote::epoch();
        let by = &call.caller.by;
        let (code, expires) = {
            let mut conn = call.host.conn(false);
            let tx = conn.transaction().map_err(anyhow::Error::from)?;
            let r = node_identity::create_code(&tx, b.name.as_deref(), &by.actor, now)
                .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
            iam::record(
                &tx,
                by,
                "node_join_code",
                "node:*",
                &json!({"name": b.name, "expires_at": r.1}),
                None,
                now,
            )?;
            tx.commit().map_err(anyhow::Error::from)?;
            r
        };
        let server = call.host.portal_url();
        let command = format!(
            "axe node join {} {code}",
            server.as_deref().unwrap_or("<server>")
        );
        Reply::with(
            201,
            json!({
                "code": code,
                "expires_at": expires,
                "name": b.name,
                "server": server,
                "command": command,
            }),
        )
    },
};

pub static LOGS: Op = Op {
    id: "node.logs",
    kind: OpKind::Read,
    summary: "Read a connected node's recent daemon log",
    http: Route {
        method: "GET",
        path: "/api/nodes/{name}/logs",
    },
    legacy: &[],
    cli: Some(["node", "logs"]),
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let name = named(call.req.param("name"))?;
        node_bind::get(&call.host.conn(true), &name)?;
        let lines = match call.req.query("lines") {
            Some(l) => l
                .parse::<usize>()
                .map_err(|_| ServiceError::bad_request(format!("invalid lines {l:?}")))?,
            None => 200,
        }
        .clamp(1, axe_core::log::RECENT_LINES);
        Reply::ok(call.host.node_logs(&name, lines)?)
    },
};

pub static DRAIN: Op = Op {
    id: "node.drain",
    kind: OpKind::Write,
    summary: "Soft-drain a node",
    http: Route {
        method: "POST",
        path: "/api/nodes/{name}/drain",
    },
    legacy: &[],
    cli: Some(["node", "drain"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| drain_op(call, "drain"),
};

pub static UNDRAIN: Op = Op {
    id: "node.undrain",
    kind: OpKind::Write,
    summary: "Undrain a drained node",
    http: Route {
        method: "POST",
        path: "/api/nodes/{name}/undrain",
    },
    legacy: &[],
    cli: Some(["node", "undrain"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| drain_op(call, "undrain"),
};

pub static SET: Op = Op {
    id: "node.set",
    kind: OpKind::Write,
    summary: "Set or remove informational labels on a node",
    http: Route {
        method: "PATCH",
        path: "/api/nodes/{name}",
    },
    legacy: &[],
    cli: Some(["node", "set"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: Set = call.req.json()?;
        let name = named(call.req.param("name"))?;
        let now = remote::epoch();
        let by = &call.caller.by;
        {
            let mut conn = call.host.conn(false);
            let tx = conn.transaction().map_err(anyhow::Error::from)?;
            let before = node_bind::meta(&tx, &name).map(|m| m.labels).ok();
            let after = node_bind::set_labels(&tx, &name, &b.label, &b.unlabel)
                .map_err(|e| ServiceError::bad_request(format!("{e:#}")))?;
            if before.as_ref() != Some(&after) {
                iam::record(
                    &tx,
                    by,
                    "node_set",
                    &node_bind::of_dispatcher(&name),
                    &json!({"labels": {"from": before, "to": after}}),
                    None,
                    now,
                )?;
            }
            tx.commit().map_err(anyhow::Error::from)?;
        }
        call.host.changed_on(&Topics::of([Topic::Node]));
        let n = node_bind::get(&call.host.conn(true), &name)?;
        Reply::ok(call.host.node_view(n))
    },
};

pub static MIGRATE: Op = Op {
    id: "node.migrate",
    kind: OpKind::Write,
    summary: "Move all bots from one node to another",
    http: Route {
        method: "POST",
        path: "/api/nodes/{name}/migrate",
    },
    legacy: &[],
    cli: Some(["node", "migrate"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: MigrateBody = call.req.json()?;
        let from = named(call.req.param("name"))?;
        let to = named(&b.to)?;
        let why = b.why.trim().to_string();
        if why.is_empty() {
            return Err(ServiceError::bad_request("why must not be empty"));
        }
        let actor = call.caller.writer(b.who.actor, b.who.session);
        let plan = call.host.node_migrate_plan(&from, &to, b.stop)?;
        let blocked = plan.iter().any(|p| p["ok"] != true);
        let mut out = json!({
            "from": from,
            "to": to,
            "dry_run": b.dry_run,
            "bots": plan,
            "moved": [],
        });
        if b.dry_run {
            return Reply::ok(out);
        }
        if blocked {
            return Err(ServiceError::new(
                409,
                format!(
                    "no bot moved: {}",
                    migrate_problems(&out["bots"]).join("; ")
                ),
            ));
        }
        let mut moved = vec![];
        for p in out["bots"].as_array().cloned().unwrap_or_default() {
            let bot_name = p["bot"].as_str().unwrap_or_default().to_string();
            let e = bot::Edit {
                node: Some(to.clone()),
                stop: b.stop,
                ..Default::default()
            };
            let edit_why = format!("axe node migrate {from} {to}: {why}");
            if let Err(err) = call.host.bot_edit(&actor, &bot_name, &e, &edit_why) {
                let done = if moved.is_empty() {
                    "none moved".to_string()
                } else {
                    format!("moved before it: {}", moved.join(", "))
                };
                return Err(ServiceError::new(
                    409,
                    format!("bot {bot_name} did not move ({done}): {err}"),
                ));
            }
            moved.push(bot_name);
        }
        out["moved"] = json!(moved);
        let now = remote::epoch();
        iam::record(
            &call.host.conn(false),
            &call.caller.by,
            "node_migrate",
            &node_bind::of_dispatcher(&from),
            &json!({"to": to, "bots": out["moved"], "stop": b.stop}),
            Some(&why),
            now,
        )?;
        axe_core::info!(
            "axe server: node {from}: {} bot(s) moved to {to}",
            out["moved"].as_array().map_or(0, Vec::len)
        );
        Reply::ok(out)
    },
};

pub static ROTATE_KEY: Op = Op {
    id: "node.rotate-key",
    kind: OpKind::Write,
    summary: "Mint a new key for a node with a grace window for old keys",
    http: Route {
        method: "POST",
        path: "/api/nodes/{name}/rotate-key",
    },
    legacy: &[],
    cli: Some(["node", "rotate-key"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: RotateKey = call.req.json()?;
        let name = named(call.req.param("name"))?;
        let grace = b.grace_seconds.unwrap_or(ROTATE_GRACE);
        if grace < 0 {
            return Err(ServiceError::bad_request("grace_seconds must be 0 or more"));
        }
        let now = remote::epoch();
        let by = &call.caller.by;
        let (token, secret, old) = {
            let mut conn = call.host.conn(false);
            let tx = conn.transaction().map_err(anyhow::Error::from)?;
            let r = node_bind::rotate_key(&tx, &name, grace, by, now)?;
            tx.commit().map_err(anyhow::Error::from)?;
            r
        };
        axe_core::info!("axe server: node {name}: new key {token}, old {old:?} (grace {grace} s)");
        Reply::with(
            201,
            json!({
                "node": name,
                "token": token,
                "secret": secret,
                "old_tokens": old,
                "grace_seconds": grace,
                "server": call.host.portal_url(),
            }),
        )
    },
};

pub static RECONCILE: Op = Op {
    id: "node.reconcile",
    kind: OpKind::Write,
    summary: "Resolve open runs and tasks left by an offline node",
    http: Route {
        method: "POST",
        path: "/api/nodes/{name}/reconcile",
    },
    legacy: &[],
    cli: Some(["node", "reconcile"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: Reconcile = call.req.json()?;
        let name = named(call.req.param("name"))?;
        let now = remote::epoch();
        {
            let conn = call.host.conn(false);
            node_bind::get(&conn, &name)?;
            let live = remote::leases(&conn)?
                .into_iter()
                .any(|(id, expires)| id == name && expires > now);
            if live || call.host.node_connected(&name) {
                return Err(ServiceError::new(
                    409,
                    format!(
                        "node {name} is live (its lease is held): stop it, or let it reconcile itself (`axe node --reconcile-note`)"
                    ),
                ));
            }
            let sink = call.host.chat_sink();
            remote::reconcile_node_to(&conn, &name, &b.note, sink.as_ref())?;
            iam::record(
                &conn,
                &call.caller.by,
                "node_reconcile",
                &node_bind::of_dispatcher(&name),
                &json!({}),
                Some(&b.note),
                now,
            )?;
        }
        let n = node_bind::get(&call.host.conn(true), &name)?;
        Reply::ok(call.host.node_view(n))
    },
};

pub static RM: Op = Op {
    id: "node.rm",
    kind: OpKind::Destructive,
    summary: "Remove an enrolled node and revoke its keys",
    http: Route {
        method: "DELETE",
        path: "/api/nodes/{name}",
    },
    legacy: &[],
    cli: Some(["node", "rm"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: |call| {
        let b: Rm = serde_json::from_value(call.req.body.clone()).unwrap_or_default();
        let name = named(call.req.param("name"))?;
        let note = b
            .note
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or("axe node rm")
            .to_string();
        let now = remote::epoch();
        let by = &call.caller.by;
        let removed = node_bind::remove(&mut call.host.conn(false), &name, b.force, &note, by)
            .map_err(|e| ServiceError::new(409, format!("{e:#}")))?;
        let removed_val =
            serde_json::to_value(&removed).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
        iam::record(
            &call.host.conn(false),
            by,
            "node_rm",
            &node_bind::of_dispatcher(&name),
            &removed_val,
            Some(&note),
            now,
        )?;
        let forms = call.host.node_removed(&name, now);
        if b.force {
            let bots = if removed.paused_bots.is_empty() {
                "no bots were bound to it".to_string()
            } else {
                format!(
                    "paused and unbound: {}; bind each again (`axe bot set <bot> --node <other>`, then `axe bot resume <bot>`)",
                    removed.paused_bots.join(", ")
                )
            };
            let text = format!("Node {name} was force-removed ({note}). {bots}.");
            let told = call.host.owner_alert("", &text);
            axe_core::info!("axe server: node {name} force-removed: {told}");
        } else {
            axe_core::info!("axe server: node {name} removed");
        }
        let mut v = removed_val;
        v["closed_forms"] = json!(forms);
        Reply::ok(v)
    },
};

pub static CURRENT: Op = Op {
    id: "node.current",
    kind: OpKind::Read,
    summary: "Show the server's primary or selected node report",
    http: Route {
        method: "GET",
        path: "/api/node",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| Reply::ok(call.host.node_current()),
};

pub static IDENTITY: Op = Op {
    id: "node.identity",
    kind: OpKind::Read,
    summary: "Show the principal and bound node of the caller's token",
    http: Route {
        method: "GET",
        path: "/api/node/identity",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let (principal, node) = match call.caller.token_id.filter(|_| !call.caller.portal_session) {
            Some(id) => (
                Some(call.caller.iam_ctx.principal.clone()),
                node_bind::key_node(&call.host.conn(true), id)?,
            ),
            None => (None, None),
        };
        Reply::ok(json!({"principal": principal, "node": node}))
    },
};

pub static METRICS: Op = Op {
    id: "node.metrics",
    kind: OpKind::Read,
    summary: "Show node CPU, memory, disk and network telemetry series",
    http: Route {
        method: "GET",
        path: "/api/node/metrics",
    },
    legacy: &[],
    cli: None,
    perm: "stats.read",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let range = call.req.query("range").unwrap_or("1h");
        Reply::ok(call.host.node_metrics(range)?)
    },
};

pub static TUNNELS: Op = Op {
    id: "node.tunnels",
    kind: OpKind::Read,
    summary: "Show node tunnel traffic series on the node metrics grid",
    http: Route {
        method: "GET",
        path: "/api/node/tunnels",
    },
    legacy: &[],
    cli: None,
    perm: "tunnel.rw",
    resource_of: None,
    class: None,
    work_of: None,
    security_check: None,
    handler: |call| {
        let range = call.req.query("range").unwrap_or("1h");
        Reply::ok(call.host.node_tunnels(range)?)
    },
};
