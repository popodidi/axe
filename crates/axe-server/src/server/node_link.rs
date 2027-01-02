//! The node's control WebSocket (`GET /api/dispatcher/connect`) on tokio
//! (store doc harvis/docs/decisions/axe-tokio-server.md, P4): Hyper answers
//! the upgrade on any portal connection, and the link runs on
//! `tokio-tungstenite` as a task of the runtime, no thread of its own.
//!
//! Two ways to speak, chosen by what the node said at register
//! (`relay_ids`, store doc §2.5, P7):
//!
//! - **Lockstep**, what released nodes speak: one text query in flight (a
//!   relayed job, else a heartbeat every [`IDLE`]), each answered by one
//!   text reply within [`IDLE`]. The relay holds up to [`QUEUE`] queued
//!   jobs; a full queue is "Node busy".
//! - **Multiplexed**, for a node that registered with `relay_ids: true`:
//!   each query carries a request id `rid` the node echoes in its reply, so
//!   up to [`IN_FLIGHT`] queries are out at once and replies may come in
//!   any order. The relay holds [`MUX_QUEUE`] jobs.
use axe_core::telemetry::names::StreamKind;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use axum::body::Body;
use futures_util::{SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::{self, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;

use axe_core::topic::{Topic, Topics};

use crate::hosts::HostKind;
use crate::remote;

use super::ingress::{buffered, stopped, Held};
use super::{
    access, error, error_response, node_gate, parse_target, write_response, Request, State,
    IO_TIMEOUT,
};

/// Connected nodes by node id.
pub(super) type Relay = std::sync::Mutex<HashMap<String, Slot>>;

/// A node's live link.
pub(super) struct Slot {
    /// This connection's id: a link that ends frees the slot only if it
    /// still holds it.
    connection: String,
    /// The node process that dialled (`?instance=`, a random id per
    /// start); `None` for a node from before multi-node phase 1.
    instance: Option<String>,
    sender: mpsc::Sender<Job>,
}

/// A query relayed to the node and what to do with its reply.
pub(super) struct Job {
    pub query: serde_json::Value,
    pub reply: Box<dyn FnOnce(serde_json::Value) + Send>,
}

/// Why [`submit`] did not queue a job.
pub(super) enum Refused {
    /// No matching node is connected.
    Unavailable,
    /// Its queue is full ("Node busy").
    Busy,
}

/// The ids of the connected nodes, sorted.
pub(super) fn connected(st: &State) -> Vec<String> {
    let mut ids: Vec<String> = st
        .relay
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .cloned()
        .collect();
    ids.sort();
    ids
}

/// Whether node `id` is connected.
pub(super) fn is_connected(st: &State, id: &str) -> bool {
    st.relay
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(id)
}

thread_local! {
    /// The node a request names (`?node=`, `--node` on the CLI) for the
    /// node-wide jobs it relays ([`target`]); see [`with_target`].
    static TARGET: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f` with node-wide jobs (runtimes, admission) and reports going to
/// node `node` (`None`: the default, [`target`]).
pub(super) fn with_target<T>(node: Option<String>, f: impl FnOnce() -> T) -> T {
    let before = TARGET.with(|t| t.replace(node));
    let out = f();
    TARGET.with(|t| *t.borrow_mut() = before);
    out
}

/// The node a request named ([`with_target`]), as a dispatcher id.
pub(super) fn named() -> Option<String> {
    TARGET.with(|t| t.borrow().clone())
}

/// The node a node-wide job goes to: the one the request names, else the
/// only connected node, else the primary ([`primary`]).
pub(super) fn target(st: &State) -> Option<String> {
    if let Some(n) = named() {
        return Some(n);
    }
    let ids = connected(st);
    if ids.len() <= 1 {
        return ids.into_iter().next();
    }
    primary(st, &ids)
}

/// Of the node ids `among`, the one enrolled first and active (the
/// original node of a single-node install), else the first.
pub(super) fn primary(st: &State, among: &[String]) -> Option<String> {
    let enrolled =
        super::reading(|| axe_core::node_bind::list(&st.conn(), false)).unwrap_or_default();
    enrolled
        .iter()
        .filter(|n| n.state == "active")
        .map(|n| &n.name)
        .chain(enrolled.iter().map(|n| &n.name))
        .find(|n| among.contains(n))
        .cloned()
        .or_else(|| among.first().cloned())
}

/// The node work bound to `node` (`node:<id>`, or `node:default`) goes to:
/// that node, or for `node:default` the [`target`].
pub(super) fn for_work(st: &State, node: &str) -> Option<String> {
    match axe_core::node_bind::dispatcher_of(node) {
        Some(id) => Some(id.to_string()),
        None if node == axe_core::node_bind::UNBOUND => None,
        None => target(st),
    }
}

/// Queues `query` for connected node `node`; `reply` gets the node's
/// answer (never called when the link ends first).
pub(super) fn submit(
    st: &State,
    node: Option<&str>,
    query: serde_json::Value,
    reply: impl FnOnce(serde_json::Value) + Send + 'static,
) -> std::result::Result<(), Refused> {
    let node = node.ok_or(Refused::Unavailable)?;
    let sender = st
        .relay
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(node)
        .map(|s| s.sender.clone())
        .ok_or(Refused::Unavailable)?;
    sender
        .try_send(Job {
            query,
            reply: Box::new(reply),
        })
        .map_err(|_| Refused::Busy)
}

/// Queues `query` for node `node` if its link is still `connection`; the
/// reply says nothing.
pub(super) fn submit_on(
    st: &State,
    node: &str,
    connection: &str,
    query: serde_json::Value,
) -> std::result::Result<(), Refused> {
    let relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
    let slot = relay
        .get(node)
        .filter(|s| s.connection == connection)
        .ok_or(Refused::Unavailable)?;
    slot.sender
        .try_send(Job {
            query,
            reply: Box::new(|_| {}),
        })
        .map_err(|_| Refused::Busy)
}

/// Drops node `id`'s link (`node_gate.rs`): its relay ends at once.
pub(super) fn kick(st: &State, id: &str) {
    let mut relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(slot) = relay.remove(id) {
        st.live.link(id, false);
        drop(relay);
        st.push.disconnected(id, &slot.connection);
        st.changes.bump(&Topics::of([Topic::Node]));
    }
}

/// Node `id` was removed: nothing goes to it any more but the word that it has
/// no services left. Its link then only waits for its answer
/// ([`super::scheduler::Push::dismissed`]), which lets other nodes start them.
pub(super) fn dismiss(st: &State, id: &str) {
    let mut relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
    let Some(slot) = relay.remove(id) else { return };
    st.live.link(id, false);
    drop(relay);
    if relay_ids(st, id) {
        let (ttl, now) = (axe_core::lease::run_ttl(), remote::epoch());
        let (generation, query) = st.push.dismiss(id, &slot.connection);
        // Before it goes out: the node's self-fence counts from this word.
        match axe_core::lease::extend_left(&st.conn(), id, &generation, now + ttl) {
            Ok(_) => {
                let reply = Box::new(|_| {});
                if slot.sender.try_send(Job { query, reply }).is_err() {
                    st.push.parted(&slot.connection);
                }
            }
            Err(e) => {
                axe_core::warn!("axe server: node {id}: telling it to stop: {e:#}");
                st.push.parted(&slot.connection);
            }
        }
    }
    st.push.disconnected(id, &slot.connection);
    st.changes.bump(&Topics::of([Topic::Node]));
}

/// A heartbeat of the link's node. One that was removed has none, but its link
/// stays while the server waits for its last word ([`dismiss`]).
fn heartbeat(st: &State, link: &Link) -> Result<()> {
    remote::heartbeat(&st.conn(), &link.id, &link.generation).or_else(|e| {
        match st.push.dismissed(&link.connection) {
            true => Ok(()),
            false => Err(e),
        }
    })
}

/// Jobs queued for a lockstep node beyond the one in flight.
const QUEUE: usize = 4;
/// Jobs queued for a multiplexed node.
const MUX_QUEUE: usize = 1024;
/// Queries out at once on a multiplexed link.
const IN_FLIGHT: usize = 256;
/// A heartbeat goes out after this long without a job, and the node's
/// reply (to any query) must come within it.
const IDLE: Duration = Duration::from_secs(10);
/// A multiplexed link renews the node's leases and re-reads its pending
/// aborts at most this often (a lockstep link does both per query).
const REFRESH: Duration = Duration::from_millis(500);

/// Whether node `id` asked for multiplexed relay ids at its last register.
pub(super) fn relay_ids(st: &State, id: &str) -> bool {
    st.node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(id)
        .is_some_and(|n| n["relay_ids"] == true)
}

/// Whether `req` is the node's link: its path on the portal (other hosts
/// answer it 404 in [`super::serve`]).
pub(super) fn is_link(st: &State, req: &http::Request<Incoming>) -> bool {
    let kind = st.hosts.as_ref().map(|h| {
        h.classify(
            req.headers()
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok()),
        )
    });
    matches!(kind, None | Some(HostKind::Portal))
        && req.method() != http::Method::OPTIONS
        && req.uri().path() == "/api/dispatcher/connect"
}

/// Checks the node's credential and registration, then answers `101` and
/// runs the link on the upgraded connection, which keeps its slot.
pub(super) async fn serve(
    st: Arc<State>,
    mut req: http::Request<Incoming>,
    stop: watch::Receiver<bool>,
) -> axum::response::Response {
    let start = Instant::now();
    let target = req.uri().to_string();
    let (path, query) = parse_target(&target);
    let route = crate::metrics::route(&path);
    let method = req.method().as_str().to_string();
    let r = Request {
        method: method.clone(),
        target,
        path,
        query,
        headers: req
            .headers()
            .iter()
            .map(|(k, v)| {
                let v = String::from_utf8_lossy(v.as_bytes()).trim().to_string();
                (k.as_str().to_string(), v)
            })
            .collect(),
        raw_headers: Vec::new(),
        body: Vec::new(),
        streamed: None,
        auth: Default::default(),
    };
    // A token lookup and the heartbeat read and write the database: on the
    // blocking pool.
    let gate = Arc::clone(&st);
    let (checked, cpu) =
        tokio::task::spawn_blocking(move || crate::metrics::with_thread_cpu(|| check(&gate, &r)))
            .await
            .unwrap_or_else(|e| {
                let resp = error(500, &format!("the link check failed: {e}"));
                (Err(resp), 0.0)
            });
    let link = match checked {
        Ok(v) => v,
        Err(resp) => {
            st.metrics.observe(&method, route, resp.status, start, cpu);
            if !matches!(resp.status, 401 | 403) {
                axe_core::warn!(
                    "axe server: dispatcher connection refused: {}",
                    String::from_utf8_lossy(&resp.body)
                );
            }
            return buffered(move |w| write_response(w, &resp, None)).await;
        }
    };
    if let Some(resp) = duplicate(&st, &link).await {
        st.metrics.observe(&method, route, resp.status, start, cpu);
        return buffered(move |w| write_response(w, &resp, None)).await;
    }
    st.metrics.observe(&method, route, 101, start, cpu);
    let held = req.extensions().get::<Held>().cloned();
    let accept = link.accept.clone();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(up) = on.await else { return };
        let _open = axe_core::telemetry::stream(StreamKind::NodeLink);
        let ws = WebSocketStream::from_raw_socket(
            TokioIo::new(up),
            Role::Server,
            Some(remote::socket_config()),
        )
        .await;
        if let Err(e) = run(&st, ws, &link, stop).await {
            axe_core::warn!("axe server: dispatcher connection ended: {e:#}");
        }
        drop(held);
    });
    http::Response::builder()
        .status(101)
        .header(http::header::UPGRADE, "websocket")
        .header(http::header::CONNECTION, "Upgrade")
        .header(http::header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(Body::empty())
        .expect("static response")
}

/// A checked link request.
struct Link {
    id: String,
    generation: String,
    /// The dialling process (`?instance=`).
    instance: Option<String>,
    accept: String,
    /// Whose work its credential runs.
    scope: axe_core::node_bind::Scope,
    /// This connection's id ([`Slot::connection`]).
    connection: String,
}

/// How long a live link has to answer the probe a second connection for
/// its node sends: a lockstep link answers its query in flight first.
const PROBE: Duration = Duration::from_secs(12);

/// A second link for a node that already has one from another process
/// (store doc harvis/docs/decisions/axe-multi-node-ux.md: no silent kick):
/// the live link is probed with a heartbeat. If it answers, the new one is
/// refused (409) and the owner told once; if not, its peer is gone and the
/// new link takes the slot. `None`: go on.
async fn duplicate(st: &Arc<State>, link: &Link) -> Option<super::Response> {
    let (instance, sender) = {
        let relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
        let slot = relay.get(&link.id)?;
        (slot.instance.clone(), slot.sender.clone())
    };
    // The same process reconnecting (or a node that cannot say): replace.
    let (Some(live), Some(new)) = (instance, link.instance.clone()) else {
        return None;
    };
    if live == new {
        return None;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let job = Job {
        query: json!({"kind": "heartbeat"}),
        reply: Box::new(move |v| {
            let _ = tx.send(v);
        }),
    };
    let answered = match sender.try_send(job) {
        // A full queue is a busy link, not a dead one.
        Err(mpsc::error::TrySendError::Full(_)) => true,
        Err(mpsc::error::TrySendError::Closed(_)) => false,
        Ok(()) => matches!(tokio::time::timeout(PROBE, rx).await, Ok(Ok(_))),
    };
    if !answered {
        axe_core::info!(
            "axe server: node {}: its link (instance {live}) did not answer; instance {new} takes over",
            link.id
        );
        return None;
    }
    let id = link.id.clone();
    let key = format!("link:{id}:{new}");
    let gate = Arc::clone(st);
    let text = format!(
        "axe node {id} conflict: a second process (instance {new}) tried to connect while its \
         live link (instance {live}) answers. It was refused; the live one keeps running. If \
         you did not start a second node with this identity, it may be a clone: stop it, or \
         `axe node rm {id}` and join the real host again."
    );
    let told = tokio::task::spawn_blocking(move || {
        super::first_conflict(&gate, &key).then(|| super::owner_alert(&gate, "", &text))
    })
    .await
    .ok()
    .flatten();
    axe_core::warn!(
        "axe server: node {id}: refused a second link (instance {new}; live {live}){}",
        told.map(|t| format!(": {t}")).unwrap_or_default()
    );
    Some(error(
        409,
        &format!("node {id} is already connected from another process (instance {live}); refused"),
    ))
}

/// The node's credential (and that it speaks for the node it names), its
/// registration (a heartbeat on its id and generation) and the WebSocket
/// handshake headers, in that order.
fn check(st: &State, req: &Request) -> std::result::Result<Link, super::Response> {
    match access::bearer_gate(st, req) {
        access::Gate::Ok => {}
        access::Gate::Forbidden(d) => return Err(access::denied(st, req, &d)),
        access::Gate::Unauthorized => return Err(error(401, "unauthorized")),
    }
    if let Some(r) = access::node_gate(st, req) {
        return Err(r);
    }
    handshake(st, req).map_err(|e| error_response(&e))
}

fn handshake(st: &State, req: &Request) -> Result<Link> {
    let id = req
        .query("id")
        .context("missing dispatcher id")?
        .to_string();
    let generation = req
        .query("generation")
        .context("missing generation")?
        .to_string();
    remote::heartbeat(&st.conn(), &id, &generation)?;
    // Its answer is the first the node hears of the server: its self-fence
    // counts from it.
    renew(st, &id)?;
    let key = req
        .headers
        .get("sec-websocket-key")
        .context("missing websocket key")?;
    if req.method != "GET"
        || req.headers.get("sec-websocket-version").map(String::as_str) != Some("13")
        || !req
            .headers
            .get("upgrade")
            .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
    {
        bail!("invalid websocket upgrade");
    }
    Ok(Link {
        scope: access::node_scope(st, req, &id)?,
        id,
        generation,
        connection: uuid::Uuid::new_v4().to_string(),
        instance: req.query("instance").map(str::to_string),
        accept: tungstenite::handshake::derive_accept_key(key.as_bytes()),
    })
}

/// The link: takes its node's relay slot (registration already fenced
/// ownership and [`duplicate`] refused a second live process, so a new
/// connection replaces only one whose peer died before its heartbeat
/// noticed), then relays jobs and heartbeats, lockstep or multiplexed,
/// until the server stops, a newer connection replaces this one, or the
/// node fails to answer.
async fn run<S>(
    st: &Arc<State>,
    ws: WebSocketStream<S>,
    link: &Link,
    stop: watch::Receiver<bool>,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mux = relay_ids(st, &link.id);
    let (sender, receiver) = mpsc::channel::<Job>(if mux { MUX_QUEUE } else { QUEUE });
    {
        // Together: work the scheduler marks as sent on this link goes out
        // on it (`submit_on`).
        let mut relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
        relay.insert(
            link.id.clone(),
            Slot {
                connection: link.connection.clone(),
                instance: link.instance.clone(),
                sender,
            },
        );
        st.live.link(&link.id, true);
        // A push node gets work again once it tells its room (`scheduler.rs`).
        st.push.connected(
            &link.id,
            &link.connection,
            &link.generation,
            link.scope.clone(),
        );
    }
    st.changes.bump(&Topics::of([Topic::Node]));
    let result = if mux {
        multiplexed(st, ws, link, receiver, stop).await
    } else {
        lockstep(st, ws, link, receiver, stop).await
    };
    st.push.parted(&link.connection);
    let mut relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
    if relay
        .get(&link.id)
        .is_some_and(|s| s.connection == link.connection)
    {
        relay.remove(&link.id);
        st.live.link(&link.id, false);
        drop(relay);
        st.push.disconnected(&link.id, &link.connection);
        // Stored at once: this node's lease runs out from here.
        if let Err(e) = db(|| st.live.disconnected(&st.conn(), &link.id)) {
            axe_core::warn!("axe server: node {}: storing its lease: {e:#}", link.id);
        }
        st.changes.bump(&Topics::of([Topic::Node]));
    }
    result
}

/// One query at a time: send it, wait for its reply.
async fn lockstep<S>(
    st: &Arc<State>,
    mut ws: WebSocketStream<S>,
    link: &Link,
    mut receiver: mpsc::Receiver<Job>,
    mut stop: watch::Receiver<bool>,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        let job = tokio::select! {
            _ = stopped(&mut stop) => return Ok(()),
            next = tokio::time::timeout(IDLE, receiver.recv()) => match next {
                Ok(Some(job)) => Some(job),
                // A newer connection replaced this one.
                Ok(None) => return Ok(()),
                Err(_) => None,
            },
        };
        let mut query = job
            .as_ref()
            .map(|j| j.query.clone())
            .unwrap_or_else(|| json!({"kind":"heartbeat"}));
        let aborts = db(|| remote::pending_aborts(&st.conn(), &link.id, &link.generation))?;
        query["aborts"] = json!(aborts);
        query["drain"] = db(|| axe_core::node_bind::drain_of(&st.conn(), &link.id))?;
        query["dispatcher_generation"] = json!(link.generation);
        tokio::time::timeout(IO_TIMEOUT, ws.send(Message::text(query.to_string())))
            .await
            .context("sending to the node timed out")??;
        let message = tokio::time::timeout(IDLE, ws.next())
            .await
            .context("the node did not answer in time")?
            .context("the node closed the link")??;
        let response: serde_json::Value = serde_json::from_str(message.to_text()?)?;
        db(|| remote::heartbeat(&st.conn(), &link.id, &link.generation))?;
        if let Some(job) = job {
            (job.reply)(response);
        }
    }
}

/// Renews node `id`'s bot and service leases ([`axe_core::lease::renew`]).
fn renew(st: &State, id: &str) -> Result<()> {
    let ttl = axe_core::lease::run_ttl();
    axe_core::lease::renew(&st.conn(), id, remote::epoch(), ttl)?;
    Ok(())
}

/// Whether `query` is a pushed dispatch (`scheduler.rs`): the node answers
/// it once it claimed the work, which may take longer than a query, so its
/// reply does not count toward the link's liveness; it lapses after the
/// offer's lease ([`axe_core::lease::dispatch_ttl`]) instead.
fn patient(query: &serde_json::Value) -> bool {
    matches!(
        query["kind"].as_str(),
        Some("dispatch_task" | "dispatch_bot")
    )
}

/// A frame the node sends unasked (no `rid`, store doc §3.4):
/// `node_telemetry` (its room, at once on a change), `node_pass` (its room
/// for one pass), `service_status` (what its services do, on a change) and `reattach_runs` (its open runs after a
/// reconnect). Anything else is an error.
fn unasked(st: &Arc<State>, link: &Link, frame: &serde_json::Value) -> Result<()> {
    let kind = frame["kind"].as_str();
    // Of a removed node only what its services do counts.
    if kind != Some("service_status") && st.push.dismissed(&link.connection) {
        return Ok(());
    }
    match kind {
        Some("node_telemetry") => {
            st.push
                .telemetry(&link.id, &link.connection, &frame["telemetry"]);
            Ok(())
        }
        Some("service_status") => {
            let r = serde_json::from_value(frame.clone()).context("a service_status frame")?;
            db(|| super::scheduler::service_status(st, &link.id, &link.connection, r))
        }
        // `axe node --once`: its room, for what is ready now.
        Some("node_pass") => {
            st.push
                .pass_asked(&link.id, &link.connection, &frame["telemetry"]);
            Ok(())
        }
        Some("reattach_runs") => db(|| super::scheduler::reattach(st, &link.id, frame)),
        _ => bail!("a reply without its rid"),
    }
}

/// Up to [`IN_FLIGHT`] queries out at once, each with its `rid`; a reply
/// goes to the job its `rid` names. The oldest query unanswered for
/// [`IDLE`] ends the link, as a late lockstep reply does (a pushed
/// dispatch only lapses: [`patient`]).
async fn multiplexed<S>(
    st: &Arc<State>,
    ws: WebSocketStream<S>,
    link: &Link,
    mut receiver: mpsc::Receiver<Job>,
    mut stop: watch::Receiver<bool>,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, mut stream) = ws.split();
    // rid -> (sent at, the job; `None` for a heartbeat).
    let mut pending: HashMap<u64, (Instant, Option<Job>)> = HashMap::new();
    // Pushed dispatches out, by rid: when each lapses.
    let mut offers: HashMap<u64, Instant> = HashMap::new();
    let offer_ttl = Duration::from_secs(axe_core::lease::dispatch_ttl() as u64);
    let mut rid: u64 = 0;
    let mut sent = Instant::now();
    // The last heartbeat, lease renewal and aborts read; `None`: due now.
    let mut beat: Option<Instant> = None;
    let mut renewed: Option<Instant> = None;
    let mut read: Option<Instant> = None;
    // The node was removed: when nobody waits for its word any more.
    let mut until: Option<Instant> = None;
    loop {
        if until.is_some() && !st.push.dismissed(&link.connection) {
            return Ok(());
        }
        let oldest = pending
            .iter()
            .filter(|(rid, _)| !offers.contains_key(rid))
            .map(|(_, (at, _))| *at)
            .min();
        let lapse = offers.values().min().copied();
        let quiet = until.unwrap_or(sent + IDLE);
        let deadline = oldest
            .map_or(quiet, |o| o + IDLE)
            .min(lapse.unwrap_or(quiet));
        let job = tokio::select! {
            _ = stopped(&mut stop) => return Ok(()),
            next = receiver.recv(), if until.is_none() && pending.len() < IN_FLIGHT => match next {
                Some(job) => Some(job),
                None => {
                    // Nobody waits for its other answers, and it takes no work.
                    pending.retain(|rid, _| !offers.contains_key(rid));
                    pending.values_mut().for_each(|(_, job)| *job = None);
                    offers.clear();
                    let ttl = Duration::from_secs(axe_core::lease::run_ttl() as u64);
                    until = Some(Instant::now() + ttl);
                    continue;
                }
            },
            message = stream.next() => {
                let message = message.context("the node closed the link")??;
                if !message.is_text() {
                    continue;
                }
                let mut response: serde_json::Value = serde_json::from_str(message.to_text()?)?;
                let Some(id) = response
                    .as_object_mut()
                    .and_then(|o| o.remove("rid"))
                    .and_then(|r| r.as_u64())
                else {
                    unasked(st, link, &response)?;
                    continue;
                };
                offers.remove(&id);
                if let Some((_, job)) = pending.remove(&id) {
                    if beat.is_none_or(|t| t.elapsed() >= REFRESH) {
                        db(|| heartbeat(st, link))?;
                        // It reports its state only when that changes: its
                        // last report holds while it answers.
                        if node_gate::takes_work(st, &link.id) {
                            let mut a = st.admission.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some((_, at)) = a.get_mut(&link.id) {
                                *at = Instant::now();
                                st.heard(&link.id);
                            }
                        }
                        beat = Some(Instant::now());
                    }
                    if let Some(job) = job {
                        (job.reply)(response);
                    }
                }
                continue;
            },
            _ = tokio::time::sleep_until(deadline.into()) => {
                if oldest.is_some_and(|o| o + IDLE <= Instant::now()) {
                    bail!("the node did not answer in time");
                }
                // Dispatches the node never answered: refused by silence.
                let now = Instant::now();
                let lapsed: Vec<u64> =
                    offers.iter().filter(|(_, at)| **at <= now).map(|(r, _)| *r).collect();
                for r in &lapsed {
                    offers.remove(r);
                    if let Some((_, Some(job))) = pending.remove(r) {
                        (job.reply)(json!({"status": "timeout"}));
                    }
                }
                if !lapsed.is_empty() || oldest.is_some() {
                    continue;
                }
                if until.is_some() {
                    return Ok(());
                }
                None
            },
        };
        let mut query = job
            .as_ref()
            .map(|j| j.query.clone())
            .unwrap_or_else(|| json!({"kind":"heartbeat"}));
        // A query without `aborts` leaves the node's list as it is.
        if job.is_none() || read.is_none_or(|t| t.elapsed() >= REFRESH) {
            let aborts = db(|| remote::pending_aborts(&st.conn(), &link.id, &link.generation))?;
            query["aborts"] = json!(aborts);
            // The node's drain (`node_bind::drain_of`) rides along.
            query["drain"] = db(|| axe_core::node_bind::drain_of(&st.conn(), &link.id))?;
            read = Some(Instant::now());
        }
        query["dispatcher_generation"] = json!(link.generation);
        // The node's bot and service leases outlast what it hears of the
        // server (OD-5): renewed before each frame, not on its reply.
        if renewed.is_none_or(|t| t.elapsed() >= REFRESH) {
            db(|| renew(st, &link.id))?;
            renewed = Some(Instant::now());
        }
        rid += 1;
        query["rid"] = json!(rid);
        tokio::time::timeout(IO_TIMEOUT, sink.send(Message::text(query.to_string())))
            .await
            .context("sending to the node timed out")??;
        sent = Instant::now();
        if patient(&query) {
            offers.insert(rid, sent + offer_ttl);
        }
        pending.insert(rid, (sent, job));
    }
}

/// A database call of the link, on this task's worker with the runtime
/// told it blocks. Not on the blocking pool: callers waiting on the relay
/// (tunnel opens, form and log relays) hold pool threads, and a full pool
/// would stall the link they wait for.
fn db<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    tokio::task::block_in_place(f)
}

#[cfg(all(test, target_os = "linux"))]
#[path = "node_link/holder_link_mbt.rs"]
mod holder_link_mbt;

#[cfg(test)]
mod service_mbt;
/// The tasks alone, on the same rig.
#[cfg(all(test, target_os = "linux"))]
mod task_mbt;

/// Chat and Retry beside the server. A child of this module for the node it
/// connects.
#[cfg(all(test, target_os = "linux"))]
mod chat_retry_mbt;

/// The clock the suites move, and the server they share.
#[cfg(all(test, target_os = "linux"))]
mod server_beside;
#[cfg(all(test, target_os = "linux"))]
mod test_clock;

#[cfg(all(test, target_os = "linux"))]
mod real_node_mbt;
