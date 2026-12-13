//! Node lifecycle (store doc harvis/docs/decisions/axe-principal-isolation.md
//! §3.6, rollout step 6): `/api/nodes` lists the enrolled nodes and, with
//! `node.manage` (the owner's, or a binding's: `access::route_perm`),
//! enrolls, drains, re-keys, reconciles and removes them. Storage and checks are
//! `node_bind.rs`; this module adds what only the server knows (which node
//! is connected, what it said at register) and ends a removed node's link.
//! `GET /api/node/identity` tells a node which node its key speaks for.
use anyhow::Result;
use serde::Deserialize;
use serde_json::json;

use super::access::Cred;
use super::{node_link, ok, owner_alert, request_by, HttpError, Request, Response, State};
use crate::{iam, node_bind, remote};

/// A node as the API returns it: its row ([`node_bind::Node`]) and what the
/// server holds in memory of it.
fn view(st: &State, n: node_bind::Node) -> serde_json::Value {
    let connected = node_link::is_connected(st, &n.name);
    let registered = st
        .node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&n.name)
        .cloned();
    let mut v = serde_json::to_value(&n).unwrap_or_default();
    v["connected"] = json!(connected);
    v["principal"] = json!(node_bind::of_dispatcher(&n.name));
    if let Some(r) = registered {
        v["build"] = r["build"].clone();
        v["protocol"] = r["protocol"].clone();
        v["registered_at"] = r["registered_at"].clone();
    }
    v
}

/// The bare node id a path or body names (`<id>` or `node:<id>`).
fn named(name: &str) -> Result<String> {
    node_bind::name(name).map_err(|e| HttpError(400, format!("{e:#}")).into())
}

pub(super) fn route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let now = remote::epoch();
    let r = match (req.method.as_str(), path) {
        ("GET", ["api", "node", "identity"]) => {
            let (principal, node) = match &req.auth(st).cred {
                Cred::Token { t, .. } => (
                    Some(t.principal.clone()),
                    super::reading(|| node_bind::key_node(&st.conn(), t.id))?,
                ),
                _ => (None, None),
            };
            ok(200, &json!({"principal": principal, "node": node}))
        }
        ("GET", ["api", "nodes"]) => {
            let list = super::reading(|| node_bind::list(&st.conn(), req.flag("all")))?;
            let views: Vec<_> = list.into_iter().map(|n| view(st, n)).collect();
            ok(200, &views)
        }
        ("GET", ["api", "nodes", name]) => {
            let n = super::reading(|| node_bind::get(&st.conn(), &named(name)?))?;
            ok(200, &view(st, n))
        }
        ("POST", ["api", "nodes"]) => {
            #[derive(Deserialize)]
            struct Add {
                name: String,
            }
            let b: Add = req.json()?;
            let name = named(&b.name)?;
            let by = request_by(st, req);
            let (token, secret) = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                node_bind::add(&tx, &name)?;
                let key = node_bind::mint_key(&tx, &name, &by, now)?;
                iam::record(
                    &tx,
                    &by,
                    "node_add",
                    &node_bind::of_dispatcher(&name),
                    &json!({"token": key.0}),
                    None,
                    now,
                )?;
                tx.commit()?;
                key
            };
            axe_core::info!("axe server: node {name} enrolled (key {token})");
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(
                201,
                &json!({"node": view(st, n), "token": token, "secret": secret,
                    "server": st.links().portal()}),
            )
        }
        ("POST", ["api", "nodes", name, action @ ("drain" | "undrain")]) => {
            let name = named(name)?;
            let to = if *action == "drain" {
                "draining"
            } else {
                "active"
            };
            let by = request_by(st, req);
            let from = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let from = node_bind::set_state(&tx, &name, to)?;
                if from != to {
                    iam::record(
                        &tx,
                        &by,
                        &format!("node_{action}"),
                        &node_bind::of_dispatcher(&name),
                        &json!({"from": from, "to": to}),
                        None,
                        now,
                    )?;
                }
                tx.commit()?;
                from
            };
            if from != to {
                axe_core::info!("axe server: node {name}: {from} -> {to}");
            }
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(200, &view(st, n))
        }
        ("POST", ["api", "nodes", name, "rotate-key"]) => {
            #[derive(Deserialize, Default)]
            struct Rotate {
                /// Seconds the old keys keep working; 0 revokes them now.
                grace_seconds: Option<i64>,
            }
            let b: Rotate = if req.body.is_empty() {
                Rotate::default()
            } else {
                req.json()?
            };
            let name = named(name)?;
            let grace = b.grace_seconds.unwrap_or(ROTATE_GRACE);
            if grace < 0 {
                return Err(HttpError(400, "grace_seconds must be 0 or more".into()).into());
            }
            let by = request_by(st, req);
            let (token, secret, old) = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let r = node_bind::rotate_key(&tx, &name, grace, &by, now)?;
                tx.commit()?;
                r
            };
            axe_core::info!(
                "axe server: node {name}: new key {token}, old {old:?} (grace {grace} s)"
            );
            ok(
                201,
                &json!({"node": name, "token": token, "secret": secret, "old_tokens": old,
                    "grace_seconds": grace, "server": st.links().portal()}),
            )
        }
        ("POST", ["api", "nodes", name, "reconcile"]) => {
            #[derive(Deserialize)]
            struct Note {
                note: String,
            }
            let b: Note = req.json()?;
            let name = named(name)?;
            let conn = st.conn();
            node_bind::get(&conn, &name)?;
            let live = remote::leases(&conn)?
                .into_iter()
                .any(|(id, expires)| id == name && expires > now);
            if live || node_link::is_connected(st, &name) {
                return Err(HttpError(
                    409,
                    format!(
                        "node {name} is live (its lease is held): stop it, or let it reconcile itself (`axe node --reconcile-note`)"
                    ),
                )
                .into());
            }
            remote::reconcile_node(&conn, &name, &b.note)?;
            iam::record(
                &conn,
                &request_by(st, req),
                "node_reconcile",
                &node_bind::of_dispatcher(&name),
                &json!({}),
                Some(&b.note),
                now,
            )?;
            drop(conn);
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(200, &view(st, n))
        }
        ("DELETE", ["api", "nodes", name]) => {
            #[derive(Deserialize, Default)]
            struct Rm {
                #[serde(default)]
                force: bool,
                note: Option<String>,
            }
            let b: Rm = if req.body.is_empty() {
                Rm::default()
            } else {
                serde_json::from_slice(&req.body).unwrap_or_default()
            };
            let name = named(name)?;
            let note = b
                .note
                .as_deref()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .unwrap_or("axe node rm")
                .to_string();
            let by = request_by(st, req);
            let removed = node_bind::remove(&mut st.conn(), &name, b.force, &note, &by)
                .map_err(|e| HttpError(409, format!("{e:#}")))?;
            iam::record(
                &st.conn(),
                &by,
                "node_rm",
                &node_bind::of_dispatcher(&name),
                &serde_json::to_value(&removed)?,
                Some(&note),
                now,
            )?;
            node_link::kick(st, &name);
            st.node
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&name);
            st.admission
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&name);
            st.changes.bump(&super::Topics::all());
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
                let told = owner_alert(st, "", &text);
                axe_core::info!("axe server: node {name} force-removed: {told}");
            } else {
                axe_core::info!("axe server: node {name} removed");
            }
            ok(200, &removed)
        }
        _ => return Ok(None),
    }?;
    Ok(Some(r))
}

/// How long a rotated-out node key keeps working by default: time to
/// restart the node with its new one.
const ROTATE_GRACE: i64 = 3600;
