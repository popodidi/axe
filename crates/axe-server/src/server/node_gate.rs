//! Which nodes the server gives work to. It only pushes work
//! (`scheduler.rs`); a node that would ask for it instead is outdated: it
//! gets HTTP 426 `upgrade_required` for anything but what lets it finish the
//! runs it has (`remote::liveness`), learns from its next `register` that it
//! is below the server's minimum, and pauses until it runs a newer build.
//!
//! A node of level [`MIN_NODE_PROTOCOL`] or above is served. One of
//! [`FIRST_PUSHED`] cannot say at register which kind it is, so it shows: it
//! is given work once it reports its services on its link
//! ([`super::scheduler::Push::reports`]), and is outdated from the first
//! request for something this server does not have. A lower one is outdated
//! from its register on.
use serde_json::{json, Value};

use super::{node_link, upgrade_required, Request, Response, State};
use crate::remote;
use crate::version::{self, UpgradeRequired, FIRST_PUSHED, MIN_NODE_PROTOCOL, PROTOCOL_HEADER};

/// The oldest level of a node served: [`MIN_NODE_PROTOCOL`], or
/// `$AXE_MIN_PROTOCOL` when that is higher.
pub(super) fn min_level(st: &State) -> u32 {
    st.min_protocol.max(MIN_NODE_PROTOCOL)
}

/// Whether a node of level `protocol` may turn out to be served.
fn may_be_served(st: &State, protocol: u64) -> bool {
    protocol >= min_level(st).into()
        || (protocol == u64::from(FIRST_PUSHED) && min_level(st) == MIN_NODE_PROTOCOL)
}

fn node(st: &State, id: &str) -> Value {
    let said = st.node.lock().unwrap_or_else(|e| e.into_inner());
    said.get(id).cloned().unwrap_or_default()
}

/// Since when (epoch seconds) node `id` is outdated; `None`: it is not, or
/// has not shown it.
pub(super) fn outdated(st: &State, id: &str) -> Option<i64> {
    node(st, id)["outdated"].as_i64()
}

/// [`outdated`] of a node that registers with `body` at level `protocol`.
/// What it showed before holds for as long as it runs the same build.
pub(super) fn at_register(st: &State, id: &str, body: &Value, protocol: u64) -> Option<i64> {
    let before = node(st, id);
    let same = before["build"] == body["build"] && before["protocol"] == json!(protocol);
    let since = before["outdated"].as_i64().filter(|_| same);
    if protocol >= min_level(st).into() {
        return None;
    }
    if may_be_served(st, protocol) && body["relay_ids"] == true && body["push_dispatch"] == true {
        return since;
    }
    since.or_else(|| Some(remote::epoch()))
}

/// Whether node `id` takes the work the server pushes.
pub(super) fn takes_work(st: &State, id: &str) -> bool {
    let n = node(st, id);
    n["relay_ids"] == true
        && n["outdated"].is_null()
        && (n["protocol"].as_u64() >= Some(min_level(st).into()) || st.push.reports(id))
}

/// The oldest level node `id` is told the server serves: the nodes' minimum,
/// but for one that has not shown yet whether it is outdated.
pub(super) fn min_for(st: &State, id: &str) -> u32 {
    let n = node(st, id);
    let undecided = n["outdated"].is_null()
        && n["protocol"]
            .as_u64()
            .is_none_or(|p| p < min_level(st).into());
    match undecided {
        true => st.min_protocol,
        false => min_level(st),
    }
}

/// The node a `/api/dispatcher/` request is from.
fn sender(req: &Request) -> Option<String> {
    if req.path.len() < 3 || req.path[0] != "api" || req.path[1] != "dispatcher" {
        return None;
    }
    let body = req.json::<Value>().unwrap_or_default();
    body["dispatcher"]
        .as_str()
        .or_else(|| body["id"].as_str())
        .map(String::from)
}

fn level(req: &Request) -> u32 {
    version::client_protocol(req.headers.get(PROTOCOL_HEADER).map(String::as_str)).unwrap_or(0)
}

fn refusal(st: &State, client: u32) -> Response {
    upgrade_required(&UpgradeRequired {
        client,
        min_protocol: min_level(st),
    })
}

/// The 426 for a gated request ([`super::protocol_gated`]) of an outdated
/// node.
pub(super) fn refuse(st: &State, req: &Request) -> Option<Response> {
    let id = sender(req)?;
    outdated(st, &id)?;
    Some(refusal(st, level(req)))
}

/// Whether operation `v` claims work the server did not offer.
pub(super) fn unoffered(v: &Value) -> bool {
    matches!(v["op"].as_str(), Some("claim" | "bot_claim")) && v["body"]["fence"].is_null()
}

/// `req` asks for something this server does not have. From a node below the
/// minimum: it is outdated from here on. Its link is dropped, so that it
/// registers again and learns so, and it gets the 426.
pub(super) fn unknown(st: &State, req: &Request) -> Option<Response> {
    let id = sender(req)?;
    let level = level(req);
    {
        let mut said = st.node.lock().unwrap_or_else(|e| e.into_inner());
        // Not registered since this server started: by the request's level.
        let mut unregistered = json!({"protocol": level});
        let n = said.get_mut(&id).unwrap_or(&mut unregistered);
        if n["protocol"].as_u64() >= Some(min_level(st).into()) {
            return None;
        }
        if n["outdated"].is_null() {
            n["outdated"] = json!(remote::epoch());
            let asked = req.json::<Value>().unwrap_or_default();
            axe_core::warn!(
                "axe server: node {id} is outdated (protocol {}, needs {}; it asked for {}): it finishes its runs and gets no new work until it is upgraded",
                n["protocol"],
                min_level(st),
                asked["op"].as_str().unwrap_or(&req.path[2])
            );
        }
    }
    node_link::kick(st, &id);
    st.push.notify();
    Some(refusal(st, level))
}

/// The minimum `GET /api/version` answers an outdated node with: its paused
/// process asks there whether it may go on. It is known by its key's node,
/// else by its level and `axe`'s HTTP client: a CLI of that level does not
/// read the minimum, but Axe Desktop, whose chat is of a level old nodes
/// have too, refuses a server whose minimum is above its own.
pub(super) fn version_min(st: &State, req: &Request) -> Option<u32> {
    let level = u64::from(level(req));
    if level == 0 || level >= min_level(st).into() {
        return None;
    }
    let paused = match super::access::bound_node(st, req) {
        Some(n) => {
            let id = axe_core::node_bind::dispatcher_of(&n)?.to_string();
            outdated(st, &id).is_some()
        }
        None => {
            let agent = req.headers.get("user-agent");
            if !agent.is_some_and(|a| a.starts_with("ureq/")) {
                return None;
            }
            let said = st.node.lock().unwrap_or_else(|e| e.into_inner());
            said.values()
                .any(|n| !n["outdated"].is_null() && n["protocol"].as_u64() == Some(level))
        }
    };
    paused.then(|| min_level(st))
}
