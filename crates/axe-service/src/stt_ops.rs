//! `stt`: each node's speech-to-text model (store doc
//! harvis/docs/decisions/axe-stt-model-choice.md §2): pick it, and download,
//! cancel or remove a model on the node. The node does the work; the host
//! relays each job to it ([`crate::Host::node_relay`]). Each change is an
//! `iam_events` row on the node (`node_stt`, `node_stt_install`,
//! `node_stt_cancel`, `node_stt_rm`).
use axe_core::{iam, node_bind};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::op::{Call, Reply};
use crate::{Class, Op, OpKind, Route, ServiceError};

pub static USE: Op = Op {
    id: "stt.use",
    kind: OpKind::Write,
    summary: "Set a node's speech-to-text model (`{\"model\"}`, `null`: the default); a connected node starts downloading it",
    http: Route {
        method: "PATCH",
        path: "/api/nodes/{node}/stt",
    },
    legacy: &[],
    cli: Some(["stt", "use"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: set,
};

pub static INSTALL: Op = Op {
    id: "stt.install",
    kind: OpKind::Write,
    summary: "Download a speech model on a connected node without switching to it (`{\"model\"}`)",
    http: Route {
        method: "POST",
        path: "/api/nodes/{node}/stt/install",
    },
    legacy: &[],
    cli: Some(["stt", "install"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: install,
};

pub static CANCEL: Op = Op {
    id: "stt.cancel",
    kind: OpKind::Write,
    summary:
        "Stop a speech model's download on a node (`{\"model\"}`); its partial files are removed",
    http: Route {
        method: "POST",
        path: "/api/nodes/{node}/stt/cancel",
    },
    legacy: &[],
    cli: Some(["stt", "cancel"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: cancel,
};

pub static RM: Op = Op {
    id: "stt.rm",
    kind: OpKind::Destructive,
    summary: "Remove a cached speech model from a node (`?force=1`: even the active one)",
    http: Route {
        method: "DELETE",
        path: "/api/nodes/{node}/stt/{model}",
    },
    legacy: &[],
    cli: Some(["stt", "rm"]),
    perm: "node.manage",
    resource_of: None,
    class: Some(Class::Security),
    work_of: None,
    security_check: None,
    handler: rm,
};

/// The bare node id the path names (`<id>` or `node:<id>`).
fn node(c: &Call) -> Result<String, ServiceError> {
    node_bind::name(c.req.param("node")).map_err(|e| ServiceError::bad_request(format!("{e:#}")))
}

/// Records `kind` with `detail` on node `name`.
fn audit(
    c: &Call,
    conn: &axe_core::Connection,
    kind: &str,
    name: &str,
    detail: Value,
) -> Result<(), ServiceError> {
    iam::record(
        conn,
        &c.caller.by,
        kind,
        &node_bind::of_dispatcher(name),
        &detail,
        None,
        axe_core::remote::epoch(),
    )?;
    Ok(())
}

fn set(c: &Call) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Set {
        model: Option<String>,
        // Every client's write names its writer; the audit row takes the
        // credential's (`Caller::by`).
        #[serde(default, rename = "actor")]
        _actor: Option<String>,
        #[serde(default, rename = "session")]
        _session: Option<String>,
    }
    let b: Set = c.req.json()?;
    let name = node(c)?;
    match &b.model {
        Some(m) => c.host.node_stt_supports(&name, m)?,
        None => {
            c.host.node_stt(&name)?;
        }
    }
    let from = {
        let mut conn = c.host.conn(false);
        let tx = conn.transaction().map_err(anyhow::Error::from)?;
        let from = node_bind::set_stt_model(&tx, &name, b.model.as_deref())
            .map_err(|e| ServiceError::new(409, format!("{e:#}")))?;
        if from != b.model {
            audit(
                c,
                &tx,
                "node_stt",
                &name,
                json!({"from_model": from, "to_model": b.model}),
            )?;
        }
        tx.commit().map_err(anyhow::Error::from)?;
        from
    };
    axe_core::info!(
        "axe server: node {name}: speech model {} -> {}",
        from.as_deref().unwrap_or("default"),
        b.model.as_deref().unwrap_or("default")
    );
    // Download on pick: now when the node is connected (best effort; its
    // next report brings the setting too, and it starts then).
    let mut install = Value::Null;
    if let Some(m) = &b.model {
        if c.host.node_connected(&name) {
            install = c
                .host
                .node_relay(&name, json!({"kind": "stt_install", "model": m}))
                .unwrap_or_else(|e| json!({"error": e.message}));
        }
    }
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Node]));
    Reply::ok(json!({"node": name, "stt": c.host.node_stt(&name)?, "install": install}))
}

/// `stt_install` or `stt_cancel` of the body's model on the node.
fn job(c: &Call, action: &str) -> Result<Reply, ServiceError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Pick {
        model: String,
        #[serde(default, rename = "actor")]
        _actor: Option<String>,
        #[serde(default, rename = "session")]
        _session: Option<String>,
    }
    let b: Pick = c.req.json()?;
    let name = node(c)?;
    c.host.node_stt_supports(&name, &b.model)?;
    let v = c.host.node_relay(
        &name,
        json!({"kind": format!("stt_{action}"), "model": b.model}),
    )?;
    audit(
        c,
        &c.host.conn(false),
        &format!("node_stt_{action}"),
        &name,
        json!({"model": b.model}),
    )?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Node]));
    Reply::ok(json!({"node": name, "result": v}))
}

fn install(c: &Call) -> Result<Reply, ServiceError> {
    job(c, "install")
}

fn cancel(c: &Call) -> Result<Reply, ServiceError> {
    job(c, "cancel")
}

fn rm(c: &Call) -> Result<Reply, ServiceError> {
    let name = node(c)?;
    let model = c.req.param("model");
    c.host.node_stt_supports(&name, model)?;
    let force = matches!(c.req.query("force"), Some("1" | "true" | "yes"));
    let v = c.host.node_relay(
        &name,
        json!({"kind": "stt_rm", "model": model, "force": force}),
    )?;
    audit(
        c,
        &c.host.conn(false),
        "node_stt_rm",
        &name,
        json!({"model": model, "force": force}),
    )?;
    c.host
        .changed_on(&axe_core::topic::Topics::of([axe_core::topic::Topic::Node]));
    Reply::ok(json!({"node": name, "result": v}))
}
