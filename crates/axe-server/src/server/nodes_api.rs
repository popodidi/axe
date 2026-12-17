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
use super::{
    first_conflict, node_link, ok, owner_alert, relay_job, request_by, HttpError, Request,
    Response, State,
};
use crate::{iam, node_bind, node_identity, node_metrics, remote};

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
        v["host"] = r["host"].clone();
    } else {
        // Not registered since this server started: what it said last time.
        v["build"] = n.last_build.clone().unwrap_or_default();
        v["protocol"] = json!(n.last_protocol);
    }
    v["stt"] = stt_view(st, &n);
    v
}

/// What node `name` last reported of its speech-to-text models: on its
/// admission report, else its register (`stt.rs` in the node). `Null`
/// when it has not reported since the server started, or is too old to.
fn stt_report(st: &State, name: &str) -> serde_json::Value {
    let admission = st
        .admission
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(name)
        .map(|(a, _)| a["stt"].clone())
        .filter(serde_json::Value::is_object);
    admission
        .or_else(|| {
            st.node
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(name)
                .map(|r| r["stt"].clone())
                .filter(serde_json::Value::is_object)
        })
        .unwrap_or_default()
}

/// A node's `stt` (store doc harvis/docs/decisions/axe-stt-model-choice.md
/// §2.1): its setting (`configured`, `nodes.stt_model`), the model its
/// voice messages use (`active`: the setting, else the `default`), and the
/// models it reported (`models`, each with its install `status` and
/// download progress; empty until it reports).
fn stt_view(st: &State, n: &node_bind::Node) -> serde_json::Value {
    let report = stt_report(st, &n.name);
    let models = report["models"].as_array().cloned().unwrap_or_default();
    let supported = |id: &str| models.iter().any(|m| m["id"] == id);
    let active = match n.stt_model.as_deref() {
        Some(m) if models.is_empty() || supported(m) => m,
        _ => axe_core::transcribe::DEFAULT_MODEL,
    };
    json!({
        "configured": n.stt_model,
        "active": active,
        "default": axe_core::transcribe::DEFAULT_MODEL,
        "reported": report.is_object(),
        "models": models,
    })
}

/// Model `model`, checked against what node `n` supports: the models it
/// reported, else (not reported since the server started) the catalog for
/// the OS and architecture it last registered with. 400 otherwise.
fn stt_supported(st: &State, n: &node_bind::Node, model: &str) -> Result<()> {
    let catalog = axe_core::transcribe::model(model).ok_or_else(|| {
        let known: Vec<_> = axe_core::transcribe::MODELS.iter().map(|m| m.id).collect();
        HttpError(
            400,
            format!(
                "unknown speech model {model:?} (known: {})",
                known.join(", ")
            ),
        )
    })?;
    let report = stt_report(st, &n.name);
    let ok = match report["models"].as_array() {
        Some(models) => models.iter().any(|m| m["id"] == model),
        None => match (&n.os, &n.arch) {
            (Some(os), Some(arch)) => {
                let p = axe_core::transcribe::Platform {
                    os: os.clone(),
                    arch: arch.clone(),
                    macos: None,
                };
                axe_core::transcribe::supported(&p)
                    .iter()
                    .any(|m| m.id == catalog.id)
            }
            _ => false,
        },
    };
    if !ok {
        return Err(HttpError(
            400,
            format!(
                "node {} does not support speech model {model} ({}/{}); `axe stt list --node {}` lists its models",
                n.name,
                n.os.as_deref().unwrap_or("?"),
                n.arch.as_deref().unwrap_or("?"),
                n.name
            ),
        )
        .into());
    }
    Ok(())
}

/// Relays speech job `job` to connected node `name` and returns its
/// answer; a node's refusal is 409, a node too old to know it 501.
fn stt_relay(st: &State, name: &str, job: serde_json::Value) -> Result<serde_json::Value> {
    if !node_link::is_connected(st, name) {
        return Err(HttpError(503, format!("node {name} is not connected")).into());
    }
    let v = relay_job(st, job, Some(name), super::FORM_RELAY_TIMEOUT)
        .map_err(|e| HttpError(503, format!("node {name}: {e}")))?;
    if let Some(e) = v["error"].as_str() {
        return Err(HttpError(409, format!("node {name}: {e}")).into());
    }
    if v.get("model").is_none() {
        return Err(HttpError(
            501,
            format!("node {name} is too old to install speech models; upgrade it"),
        )
        .into());
    }
    Ok(v)
}

/// The checks a node's register passes first, for a node that joined with
/// its own key ([`node_identity`]): its signed token's reconnect epoch is
/// the highest one held now, and it runs on the machine it joined from.
/// A changed machine is refused and told to the owner once.
pub(super) fn check_register(st: &State, req: &Request, b: &serde_json::Value) -> Result<()> {
    let Some(claims) = req.auth(st).signed.clone() else {
        return Ok(());
    };
    let id = remote::field(b, "id")?;
    if claims.node != id {
        return Err(HttpError(
            403,
            format!("this node's key speaks for {}, not {id}", claims.node),
        )
        .into());
    }
    let meta = super::reading(|| node_bind::meta(&st.conn(), id))?;
    let given = b["machine_id"].as_str().map(str::trim).unwrap_or_default();
    if let Some(pinned) = meta.machine_id.as_deref() {
        if !given.is_empty() && given != pinned {
            let key = format!("machine:{id}:{given}");
            if first_conflict(st, &key) {
                let text = format!(
                    "axe node {id} conflict: it connected from another machine (machine id \
                     {given}, joined from {pinned}): a cloned or moved disk. It was refused. \
                     If the move is yours, `axe node rm {id}` and join the new host again."
                );
                let told = owner_alert(st, "", &text);
                axe_core::warn!("axe server: node {id}: machine changed: {told}");
            }
            return Err(HttpError(
                409,
                format!("node {id} joined from another machine; join this host as a new node"),
            )
            .into());
        }
    }
    node_identity::advance_epoch(&st.conn(), id, claims.epoch)
        .map_err(|e| HttpError(409, format!("{e:#}")))?;
    Ok(())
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
        // A join code (decision C of store doc
        // harvis/docs/decisions/axe-multi-node-ux.md): `axe node join
        // <server> <code>` on the new host within 10 minutes.
        ("POST", ["api", "nodes", "join-codes"]) => {
            #[derive(Deserialize, Default)]
            struct Code {
                name: Option<String>,
            }
            let b: Code = if req.body.is_empty() {
                Code::default()
            } else {
                req.json()?
            };
            let by = request_by(st, req);
            let (code, expires) = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let r = node_identity::create_code(&tx, b.name.as_deref(), &by.actor, now)
                    .map_err(|e| HttpError(400, format!("{e:#}")))?;
                iam::record(
                    &tx,
                    &by,
                    "node_join_code",
                    "node:*",
                    &json!({"name": b.name, "expires_at": r.1}),
                    None,
                    now,
                )?;
                tx.commit()?;
                r
            };
            let server = st.links().portal();
            let command = format!(
                "axe node join {} {code}",
                server.as_deref().unwrap_or("<server>")
            );
            ok(
                201,
                &json!({"code": code, "expires_at": expires, "name": b.name,
                    "server": server, "command": command}),
            )
        }
        // No credential: the code is the credential (`server::gate`).
        ("POST", ["api", "nodes", "join"]) => {
            let b: node_identity::JoinRequest = req.json()?;
            let by = iam::By {
                token_id: None,
                actor: "node-join".into(),
            };
            let joined = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let j = node_identity::join(&tx, &b, &by, now)
                    .map_err(|e| HttpError(403, format!("{e:#}")))?;
                iam::record(
                    &tx,
                    &by,
                    "node_join",
                    &node_bind::of_dispatcher(&j.name),
                    &json!({"token": j.token, "machine_id": b.machine_id, "pubkey": b.pubkey}),
                    None,
                    now,
                )?;
                tx.commit()?;
                j
            };
            axe_core::info!(
                "axe server: node {} joined with its own key (key row {})",
                joined.name,
                joined.token
            );
            st.changes.bump(&super::Topics::all());
            ok(
                201,
                &json!({"name": joined.name, "principal": node_bind::of_dispatcher(&joined.name)}),
            )
        }
        // The node's own process log (`axe_core::log::recent`), relayed:
        // the last `lines` (default 200, at most 2000).
        ("GET", ["api", "nodes", name, "logs"]) => {
            let name = named(name)?;
            super::reading(|| node_bind::get(&st.conn(), &name))?;
            let lines = match req.query("lines") {
                Some(l) => l
                    .parse::<usize>()
                    .map_err(|_| HttpError(400, format!("invalid lines {l:?}")))?,
                None => 200,
            }
            .clamp(1, axe_core::log::RECENT_LINES);
            if !node_link::is_connected(st, &name) {
                return Err(HttpError(503, format!("node {name} is not connected")).into());
            }
            let v = relay_job(
                st,
                json!({"kind": "daemon_log", "lines": lines}),
                Some(&name),
                super::FORM_RELAY_TIMEOUT,
            )
            .map_err(|e| HttpError(503, format!("node {name}: {e}")))?;
            if v.get("ok").is_some() || !v["lines"].is_array() {
                return Err(HttpError(
                    501,
                    format!("node {name} is too old to relay its log; upgrade it"),
                )
                .into());
            }
            ok(200, &json!({"node": name, "lines": v["lines"]}))
        }
        // The node's speech-to-text model (store doc
        // harvis/docs/decisions/axe-stt-model-choice.md §2.2-2.3): `model`
        // one it supports, or null for the built-in default. Saved even
        // while the node is away; a connected node starts downloading a
        // model it has not installed (it also does on its next report).
        ("PATCH", ["api", "nodes", name, "stt"]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Set {
                model: Option<String>,
            }
            let b: Set = req.json()?;
            let name = named(name)?;
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            if let Some(m) = &b.model {
                stt_supported(st, &n, m)?;
            }
            let by = request_by(st, req);
            let from = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let from = node_bind::set_stt_model(&tx, &name, b.model.as_deref())
                    .map_err(|e| HttpError(409, format!("{e:#}")))?;
                if from != b.model {
                    iam::record(
                        &tx,
                        &by,
                        "node_stt",
                        &node_bind::of_dispatcher(&name),
                        &json!({"from_model": from, "to_model": b.model}),
                        None,
                        now,
                    )?;
                }
                tx.commit()?;
                from
            };
            axe_core::info!(
                "axe server: node {name}: speech model {} -> {}",
                from.as_deref().unwrap_or("default"),
                b.model.as_deref().unwrap_or("default")
            );
            // Download on pick: now when it is connected (best effort; its
            // next admission report brings the setting too).
            let mut install = serde_json::Value::Null;
            if let Some(m) = &b.model {
                if node_link::is_connected(st, &name) {
                    install = match stt_relay(st, &name, json!({"kind": "stt_install", "model": m}))
                    {
                        Ok(v) => v,
                        Err(e) => json!({"error": format!("{e:#}")}),
                    };
                }
            }
            st.changes.bump(&super::Topics::all());
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(
                200,
                &json!({"node": name, "stt": stt_view(st, &n), "install": install}),
            )
        }
        // Download a model without switching to it, or stop a download.
        ("POST", ["api", "nodes", name, "stt", action @ ("install" | "cancel")]) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Pick {
                model: String,
            }
            let b: Pick = req.json()?;
            let name = named(name)?;
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            stt_supported(st, &n, &b.model)?;
            let v = stt_relay(
                st,
                &name,
                json!({"kind": format!("stt_{action}"), "model": b.model}),
            )?;
            iam::record(
                &st.conn(),
                &request_by(st, req),
                &format!("node_stt_{action}"),
                &node_bind::of_dispatcher(&name),
                &json!({"model": b.model}),
                None,
                now,
            )?;
            st.changes.bump(&super::Topics::all());
            ok(200, &json!({"node": name, "result": v}))
        }
        // Remove a cached model (`?force=1`: even the active one).
        ("DELETE", ["api", "nodes", name, "stt", model]) => {
            let name = named(name)?;
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            stt_supported(st, &n, model)?;
            let force = req.flag("force");
            let v = stt_relay(
                st,
                &name,
                json!({"kind": "stt_rm", "model": model, "force": force}),
            )?;
            iam::record(
                &st.conn(),
                &request_by(st, req),
                "node_stt_rm",
                &node_bind::of_dispatcher(&name),
                &json!({"model": model, "force": force}),
                None,
                now,
            )?;
            st.changes.bump(&super::Topics::all());
            ok(200, &json!({"node": name, "result": v}))
        }
        ("POST", ["api", "nodes", name, action @ ("drain" | "undrain")]) => {
            #[derive(Deserialize, Default)]
            struct Drain {
                /// Stop its long-running services too (they start again
                /// when it is undrained).
                #[serde(default)]
                stop_services: bool,
            }
            let b: Drain = if req.body.is_empty() {
                Drain::default()
            } else {
                serde_json::from_slice(&req.body).unwrap_or_default()
            };
            let name = named(name)?;
            let to = if *action == "drain" {
                "draining"
            } else {
                "active"
            };
            let by = request_by(st, req);
            let (from, was_stopping) = {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let was = node_bind::meta(&tx, &name)
                    .map(|m| m.stop_services)
                    .unwrap_or(false);
                let from = node_bind::set_state(&tx, &name, to, b.stop_services)?;
                if from != to || was != (to == "draining" && b.stop_services) {
                    iam::record(
                        &tx,
                        &by,
                        &format!("node_{action}"),
                        &node_bind::of_dispatcher(&name),
                        &json!({"from": from, "to": to, "stop_services": b.stop_services}),
                        None,
                        now,
                    )?;
                }
                tx.commit()?;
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
            // Its bots hear of it now (they keep answering while it drains):
            // one keyed wake each per drain.
            if to == "draining" && (from != to || was_stopping != b.stop_services) {
                warn_bots(st, &name, b.stop_services, now);
            }
            // The node hears of it on its next control-socket query (at most
            // a heartbeat away); bots and the board see it now.
            st.changes.bump(&super::Topics::all());
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(200, &view(st, n))
        }
        // The owner's informational labels (`axe node set --label`).
        ("PATCH", ["api", "nodes", name]) => {
            #[derive(Deserialize)]
            struct Set {
                #[serde(default)]
                label: Vec<String>,
                #[serde(default)]
                unlabel: Vec<String>,
            }
            let b: Set = req.json()?;
            let name = named(name)?;
            let by = request_by(st, req);
            {
                let mut conn = st.conn();
                let tx =
                    conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                let before = node_bind::meta(&tx, &name).map(|m| m.labels).ok();
                let after = node_bind::set_labels(&tx, &name, &b.label, &b.unlabel)
                    .map_err(|e| HttpError(400, format!("{e:#}")))?;
                if before.as_ref() != Some(&after) {
                    iam::record(
                        &tx,
                        &by,
                        "node_set",
                        &node_bind::of_dispatcher(&name),
                        &json!({"labels": {"from": before, "to": after}}),
                        None,
                        now,
                    )?;
                }
                tx.commit()?;
            }
            st.changes.bump(&super::Topics::all());
            let n = super::reading(|| node_bind::get(&st.conn(), &name))?;
            ok(200, &view(st, n))
        }
        // Every bot of `name` to another node at once (`axe node migrate`,
        // decision F of store doc harvis/docs/decisions/axe-multi-node-ux.md),
        // after checking each one's runtimes on the target: one bot that
        // could not run there (or still runs, without `stop`) moves none.
        ("POST", ["api", "nodes", name, "migrate"]) => {
            let b: Migrate = req.json()?;
            let from = named(name)?;
            let to = named(&b.to)?;
            let why = b.why.trim().to_string();
            if why.is_empty() {
                return Err(HttpError(400, "why must not be empty".into()).into());
            }
            let actor = super::writer(st, req, b.who);
            let plan = migrate_plan(st, &from, &to, b.stop)?;
            let blocked = plan.iter().any(|p| p["ok"] != true);
            let mut out = json!({"from": from, "to": to, "dry_run": b.dry_run,
                "bots": plan, "moved": []});
            if b.dry_run {
                return Ok(Some(ok(200, &out)?));
            }
            if blocked {
                return Err(HttpError(
                    409,
                    format!(
                        "no bot moved: {}",
                        migrate_problems(&out["bots"]).join("; ")
                    ),
                )
                .into());
            }
            let mut moved = vec![];
            for p in out["bots"].as_array().cloned().unwrap_or_default() {
                let bot = p["bot"].as_str().unwrap_or_default().to_string();
                let e = crate::bot::Edit {
                    node: Some(to.clone()),
                    stop: b.stop,
                    ..Default::default()
                };
                let why = format!("axe node migrate {from} {to}: {why}");
                if let Err(err) = crate::core::Axe::bot_edit(st, &actor, &bot, &e, &why) {
                    let done = if moved.is_empty() {
                        "none moved".to_string()
                    } else {
                        format!("moved before it: {}", moved.join(", "))
                    };
                    return Err(HttpError(
                        409,
                        format!("bot {bot} did not move ({done}): {err:#}"),
                    )
                    .into());
                }
                moved.push(bot);
            }
            out["moved"] = json!(moved);
            iam::record(
                &st.conn(),
                &request_by(st, req),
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
            ok(200, &out)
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
            remote::reconcile_node_to(&conn, &name, &b.note, &st.chat_sink())?;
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
            st.upgrade
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&name);
            st.pause
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&name);
            // Its sealed forms can never be delivered now, and its samples
            // describe a machine that is gone.
            let forms = st.forms.invalidate_node(&name, now);
            if !forms.is_empty() {
                axe_core::info!(
                    "axe server: node {name} removed: {} open form(s) closed",
                    forms.len()
                );
            }
            if let Err(e) = node_metrics::forget(&st.conn(), &name) {
                axe_core::warn!("axe server: node {name} removed: its samples: {e:#}");
            }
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
            let mut v = serde_json::to_value(&removed)?;
            v["closed_forms"] = json!(forms);
            ok(200, &v)
        }
        _ => return Ok(None),
    }?;
    Ok(Some(r))
}

/// `POST /api/nodes/<from>/migrate`.
#[derive(Deserialize)]
struct Migrate {
    to: String,
    why: String,
    /// Check only: report what would move and what blocks it.
    #[serde(default)]
    dry_run: bool,
    /// Stop the bots' live runs to move them (else a live run blocks).
    #[serde(default)]
    stop: bool,
    #[serde(flatten)]
    who: super::Who,
}

/// What moving every bot of node `from` to node `to` meets, one entry per
/// bot (not archived: an archived bot stays, as `axe node rm` allows):
/// the runtimes its config names and those `to` lacks (the same check a
/// single move makes, `runtimes_on_node`), its live run, and `ok`.
fn migrate_plan(st: &State, from: &str, to: &str, stop: bool) -> Result<Vec<serde_json::Value>> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    if from == to {
        return Err(HttpError(400, format!("{from} is already where its bots live")).into());
    }
    let target = node_bind::of_dispatcher(to);
    // Read under the connection, checked after it is released (the
    // runtime checks read the node reports and config).
    let bots: Vec<(crate::bot::Bot, RuntimeConfig)> = {
        let conn = st.conn();
        node_bind::get(&conn, from).map_err(|e| HttpError(404, format!("{e:#}")))?;
        node_bind::check_target(&conn, &target).map_err(|e| HttpError(409, format!("{e:#}")))?;
        let principal = node_bind::of_dispatcher(from);
        let mut out = vec![];
        for b in crate::bot::list(&conn)? {
            if b.archived || b.node.as_deref() != Some(principal.as_str()) {
                continue;
            }
            let layers = Layers::of_bot(&conn, &b.name)?;
            out.push((
                b,
                RuntimeConfig::resolve(&layers, Limits::of(&st.cfg, &[], None)),
            ));
        }
        out
    };
    let mut plan = vec![];
    for (b, config) in bots {
        let on = super::runtimes_on_node(st, &target, &config);
        let wants: Vec<String> = config
            .runtime
            .iter()
            .chain(config.backup.iter())
            .cloned()
            .collect();
        let mut problems: Vec<String> = vec![];
        let mut missing: Vec<String> = vec![];
        if on["runtimes"].is_null() {
            problems.push(format!(
                "node {to} has not reported its runtimes since the server started: start it first"
            ));
        } else {
            // Its primary and backup as a single move checks them; with
            // neither, the rule `use` entries it routes by.
            for r in &wants {
                if let Err(e) = super::bot_runtime_ok(st, &target, r) {
                    missing.push(r.clone());
                    problems.push(format!("{e:#}"));
                }
            }
            if config.runtime.is_none() {
                for m in on["missing"].as_array().into_iter().flatten() {
                    let m = m.as_str().unwrap_or("?").to_string();
                    problems.push(format!(
                        "node {to} has no runtime for {m} (axe runtimes add HARNESS --node {to})"
                    ));
                    missing.push(m);
                }
            }
        }
        if let (Some(run), false) = (b.live_run, stop) {
            problems.push(format!("live run {run} (pass --stop to stop it and move)"));
        }
        plan.push(json!({
            "bot": b.name,
            "runtimes": wants,
            "missing": missing,
            "live_run": b.live_run,
            "ok": problems.is_empty(),
            "problems": problems,
        }));
    }
    Ok(plan)
}

/// Each blocked bot of a [`migrate_plan`] with its problems.
fn migrate_problems(plan: &serde_json::Value) -> Vec<String> {
    plan.as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["ok"] != true)
        .map(|p| {
            let why: Vec<&str> = p["problems"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|x| x.as_str())
                .collect();
            format!("{}: {}", p["bot"].as_str().unwrap_or("?"), why.join(", "))
        })
        .collect()
}

/// Wakes every bot that lives on node `name` (not archived) once: the
/// owner drained it (`stop_services`: its services stop too).
fn warn_bots(st: &State, name: &str, stop_services: bool, now: i64) {
    let principal = node_bind::of_dispatcher(name);
    let bots: Vec<String> = match super::reading(|| crate::bot::list(&st.conn())) {
        Ok(list) => list
            .into_iter()
            .filter(|b| !b.archived && b.node.as_deref() == Some(principal.as_str()))
            .map(|b| b.name)
            .collect(),
        Err(e) => {
            axe_core::warn!("axe server: node {name} drained: its bots: {e:#}");
            return;
        }
    };
    let services = if stop_services {
        "its services stop after a short warning and its tunnels with them"
    } else {
        "your long-running services and tunnels keep running"
    };
    let note = format!(
        "Node {name}, where you live, is draining (axe node drain): no new task starts on it and \
         scheduled service runs are paused; {services}. You keep answering. Work that must run \
         now needs another node (the owner moves bots with `axe bot set <bot> --node <id>`)."
    );
    let key = format!("node-drain:{name}:{now}:{stop_services}");
    let actor = crate::db::Actor::new("server");
    for bot in bots {
        let r = crate::bot::add_wake(&mut st.conn(), &actor, &bot, now, &note, Some(&key), now);
        if let Err(e) = r {
            axe_core::warn!("axe server: node {name} drained: wake {bot}: {e:#}");
        }
    }
}

/// How long a rotated-out node key keeps working by default: time to
/// restart the node with its new one.
const ROTATE_GRACE: i64 = 3600;
