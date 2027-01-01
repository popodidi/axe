//! Node lifecycle (store doc harvis/docs/decisions/axe-principal-isolation.md
//! §3.6, rollout step 6): `/api/nodes` lists the enrolled nodes and, with
//! `node.manage` (the owner's, or a binding's: `access::route_perm`),
//! enrolls, drains, re-keys, reconciles and removes them. Storage and checks are
//! `node_bind.rs`; this module adds what only the server knows (which node
//! is connected, what it said at register) and ends a removed node's link.
//! `GET /api/node/identity` tells a node which node its key speaks for.
use anyhow::Result;
use serde_json::json;

use super::{
    first_conflict, node_gate, node_link, ok, owner_alert, relay_job, HttpError, Request, Response,
    State,
};
use crate::{iam, node_bind, node_identity, node_metrics, remote, service};

/// A node as the API returns it: its row ([`node_bind::Node`]) and what the
/// server holds in memory of it.
pub(super) fn view(st: &State, mut n: node_bind::Node) -> serde_json::Value {
    let registered = st
        .node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&n.name)
        .cloned();
    // A node with a key of the server's has no machine id on its row.
    if let (None, Some(r)) = (&n.machine_id, &registered) {
        n.machine_id = r["machine_id"].as_str().map(String::from);
    }
    let said = |k: &str| registered.as_ref().map(|r| r[k].clone());
    let v = node_bind::View {
        connected: node_link::is_connected(st, &n.name),
        principal: node_bind::of_dispatcher(&n.name),
        // Not registered since this server started: what it said last time.
        build: said("build").unwrap_or_else(|| n.last_build.clone().unwrap_or_default()),
        protocol: said("protocol").unwrap_or_else(|| json!(n.last_protocol)),
        registered_at: said("registered_at"),
        host: said("host"),
        min_protocol: registered.is_some().then(|| node_gate::min_level(st)),
        // Null too from one not registered since this server started.
        sessions: said("tunnels").unwrap_or_default(),
        stt: stt_view(st, &n),
        node: n,
    };
    serde_json::to_value(&v).unwrap_or_default()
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
                "node {} does not support speech model {model} ({}/{})",
                n.name,
                n.os.as_deref().unwrap_or("?"),
                n.arch.as_deref().unwrap_or("?"),
            ),
        )
        .into());
    }
    Ok(())
}

/// Node `name`'s speech-to-text view ([`stt_view`]); 404 for an unknown node.
pub(super) fn node_stt(st: &State, name: &str) -> Result<serde_json::Value> {
    let n = super::reading(|| node_bind::get(&st.conn(), &named(name)?))?;
    Ok(stt_view(st, &n))
}

/// [`stt_supported`] for node `name`.
pub(super) fn node_stt_supports(st: &State, name: &str, model: &str) -> Result<()> {
    let n = super::reading(|| node_bind::get(&st.conn(), &named(name)?))?;
    stt_supported(st, &n, model)
}

/// Relays speech job `job` to connected node `name` and returns its
/// answer; a node's refusal is 409, a node too old to know it 501.
pub(super) fn stt_relay(
    st: &State,
    name: &str,
    job: serde_json::Value,
) -> Result<serde_json::Value> {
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
        if node_identity::moves_to_hardware_id(pinned, given) {
            // A Mac pinned by its host name (which macOS changes with the
            // network) now says its hardware id: pinned to that from now on
            // (task 4237). Its key and reconnect epoch still prove it.
            node_identity::repin_machine(&st.conn(), id, given)?;
            axe_core::info!("axe server: node {id}: machine id {pinned} -> {given} (hardware id)");
        } else if !given.is_empty() && given != pinned {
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

/// Unauthenticated node join (`POST /api/nodes/join`): the join code is its
/// own credential (`server::gate`). All authenticated `/api/nodes` and
/// `/api/node/*` operations live in `axe_service`.
pub(super) fn route(st: &State, req: &Request, path: &[&str]) -> Result<Option<Response>> {
    let now = remote::epoch();
    let r = match (req.method.as_str(), path) {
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
            st.changes.bump(&super::Topics::of([super::Topic::Node]));
            ok(
                201,
                &json!({"name": joined.name, "principal": node_bind::of_dispatcher(&joined.name)}),
            )
        }
        _ => return Ok(None),
    }?;
    Ok(Some(r))
}

/// Relays a daemon log fetch to connected node `name`.
pub(super) fn node_logs(st: &State, name: &str, lines: usize) -> Result<serde_json::Value> {
    if !node_link::is_connected(st, name) {
        return Err(HttpError(503, format!("node {name} is not connected")).into());
    }
    let v = relay_job(
        st,
        json!({"kind": "daemon_log", "lines": lines}),
        Some(name),
        super::FORM_RELAY_TIMEOUT,
    )
    .map_err(|e| HttpError(503, format!("node {name}: {e}")))?;
    let lines = v["lines"].as_array().filter(|_| v.get("ok").is_none());
    let Some(lines) = lines else {
        return Err(HttpError(
            501,
            format!("node {name} is too old to relay its log; upgrade it"),
        )
        .into());
    };
    let lines = lines.iter().filter_map(|l| l.as_str().map(String::from));
    Ok(serde_json::to_value(node_bind::Logs {
        node: name.into(),
        lines: lines.collect(),
    })?)
}

/// Cleans up in-memory state, forms, metrics and control link after node `name`
/// is removed; returns the ids of any open forms closed.
pub(super) fn node_removed(st: &State, name: &str, now: i64) -> Vec<String> {
    node_link::dismiss(st, name);
    st.node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(name);
    st.admission
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(name);
    st.heard
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(name);
    st.upgrade
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(name);
    st.pause
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(name);
    let forms = st.forms.invalidate_node(name, now);
    if !forms.is_empty() {
        axe_core::info!(
            "axe server: node {name} removed: {} open form(s) closed",
            forms.len()
        );
    }
    if let Err(e) = node_metrics::forget(&st.conn(), name) {
        axe_core::warn!("axe server: node {name} removed: its samples: {e:#}");
    }
    st.changes.bump(&super::Topics::of([
        super::Topic::Node,
        super::Topic::Bots,
        super::Topic::Forms,
    ]));
    forms
}

/// What moving every bot of node `from` to node `to` meets, one entry per
/// bot (not archived: an archived bot stays, as `axe node rm` allows):
/// the runtimes its config names and those `to` lacks (the same check a
/// single move makes, `runtimes_on_node`), its live run, and `ok`.
pub(super) fn migrate_plan(
    st: &State,
    from: &str,
    to: &str,
    stop: bool,
    old_node_stopped: bool,
) -> Result<Vec<node_bind::BotMove>> {
    use crate::runtime_config::{Layers, Limits, RuntimeConfig};
    if from == to {
        return Err(HttpError(400, format!("{from} is already where its bots live")).into());
    }
    let target = node_bind::of_dispatcher(to);
    // Read under the connection, checked after it is released (the
    // runtime checks read the node reports and config).
    type Planned = (crate::bot::Bot, RuntimeConfig, Option<service::MayStillRun>);
    let bots: Vec<Planned> = {
        let conn = st.conn();
        node_bind::get(&conn, from).map_err(|e| HttpError(404, format!("{e:#}")))?;
        node_bind::check_target(&conn, &target).map_err(|e| HttpError(409, format!("{e:#}")))?;
        let principal = node_bind::of_dispatcher(from);
        let mut out = vec![];
        for b in crate::bot::list(&conn)? {
            if b.archived || b.node.as_deref() != Some(principal.as_str()) {
                continue;
            }
            let layers = Layers::of_bot(&conn, &b.name, None)?;
            let mut config = RuntimeConfig::resolve(&layers, Limits::of(&st.cfg, &[], None));
            // What its own `channel=` rules name moves with it too.
            for r in crate::rule::channel_rules(&conn, &b.name)? {
                for u in r.uses {
                    if r.matcher.bot.is_some() && !config.uses.contains(&u) {
                        config.uses.push(u);
                    }
                }
            }
            // Of a bot with more nodes they stay where they are, and stop.
            let held = match b.allowed_nodes().len() {
                1 => service::held_back(&conn, &b.name, &node_bind::of_dispatcher(from))?,
                _ => None,
            };
            out.push((b, config, held));
        }
        out
    };
    let mut plan = vec![];
    for (b, config, held) in bots {
        let on = super::runtimes_on_node(st, &target, &config);
        // The runtimes its tuples name (the harness entries are checked as
        // `missing` below).
        let mut wants: Vec<String> = vec![];
        for u in config.uses.iter().filter(|u| u.names_runtime()) {
            if !wants.contains(&u.harness) {
                wants.push(u.harness.clone());
            }
        }
        let mut problems: Vec<String> = vec![];
        let mut missing: Vec<String> = vec![];
        if on["runtimes"].is_null() {
            problems.push(format!(
                "node {to} has not reported its runtimes since the server started: start it first"
            ));
        } else {
            // Every runtime its tuples name, plus the harness entries.
            for r in &wants {
                if let Err(e) = super::bot_runtime_ok(st, &target, r) {
                    missing.push(r.clone());
                    problems.push(format!("{e:#}"));
                }
            }
            for m in on["missing"].as_array().into_iter().flatten() {
                let m = m.as_str().unwrap_or("?").to_string();
                if missing.contains(&m) {
                    continue;
                }
                problems.push(format!(
                    "node {to} has no runtime for {m} (axe runtimes add HARNESS --node {to})"
                ));
                missing.push(m);
            }
        }
        if let (Some(run), false) = (b.live_run, stop) {
            problems.push(format!("live run {run} (pass --stop to stop it and move)"));
        }
        if let (Some(h), false) = (&held, old_node_stopped) {
            problems.push(h.to_string());
        }
        plan.push(node_bind::BotMove {
            bot: b.name,
            runtimes: wants,
            missing,
            live_run: b.live_run,
            may_still_run: held.map(|h| h.services).unwrap_or_default(),
            ok: problems.is_empty(),
            problems,
        });
    }
    Ok(plan)
}

/// Wakes every bot allowed on node `name` (not archived) once: the owner
/// drained it (`stop_services`: its services stop too).
pub(super) fn warn_bots(st: &State, name: &str, stop_services: bool, now: i64) {
    let principal = node_bind::of_dispatcher(name);
    let bots: Vec<String> = match super::reading(|| crate::bot::list(&st.conn())) {
        Ok(list) => list
            .into_iter()
            .filter(|b| !b.archived && b.allows(&principal))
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
