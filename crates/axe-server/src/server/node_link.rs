//! The node's control WebSocket (`GET /api/dispatcher/connect`) on tokio
//! (store doc harvis/docs/decisions/axe-tokio-server.md, P4): Hyper answers
//! the upgrade on any portal connection, and the link runs on
//! `tokio-tungstenite` as a task of the runtime, no thread of its own.
//!
//! The protocol is the one released nodes speak, unchanged: lockstep, one
//! text query in flight (a relayed job, else a heartbeat every
//! [`IDLE`]), each answered by one text reply within [`IDLE`]. The relay
//! holds up to 4 queued jobs ([`Relay`]); a full queue is "Node busy".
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

use crate::hosts::HostKind;
use crate::remote;

use super::ingress::{buffered, stopped, Held};
use super::{
    access, error, error_response, parse_target, write_response, Request, State, IO_TIMEOUT,
};

/// Connected node: (node id, connection id, job sender).
pub(super) type Relay = std::sync::Mutex<Option<(String, String, mpsc::Sender<remote::LogJob>)>>;

/// Jobs queued for the node beyond the one in flight.
const QUEUE: usize = 4;
/// A heartbeat goes out after this long without a job, and the node's
/// reply must come within it.
const IDLE: Duration = Duration::from_secs(10);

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
    let checked = tokio::task::spawn_blocking(move || check(&gate, &r))
        .await
        .unwrap_or_else(|e| Err(error(500, &format!("the link check failed: {e}"))));
    let link = match checked {
        Ok(v) => v,
        Err(resp) => {
            st.metrics.observe(&method, route, resp.status, start);
            if !matches!(resp.status, 401 | 403) {
                axe_core::warn!(
                    "axe server: dispatcher connection refused: {}",
                    String::from_utf8_lossy(&resp.body)
                );
            }
            return buffered(move |w| write_response(w, &resp, None)).await;
        }
    };
    st.metrics.observe(&method, route, 101, start);
    let held = req.extensions().get::<Held>().cloned();
    let accept = link.accept.clone();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(up) = on.await else { return };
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
    accept: String,
}

/// The node's credential, its registration (a heartbeat on its id and
/// generation) and the WebSocket handshake headers, in that order.
fn check(st: &State, req: &Request) -> std::result::Result<Link, super::Response> {
    match access::bearer_gate(st, req) {
        access::Gate::Ok => {}
        access::Gate::Forbidden(d) => return Err(access::denied(st, req, &d)),
        access::Gate::Unauthorized => return Err(error(401, "unauthorized")),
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
        id,
        generation,
        accept: tungstenite::handshake::derive_accept_key(key.as_bytes()),
    })
}

/// The link: takes the relay (registration already fenced ownership, so a
/// new connection replaces one whose peer died before its heartbeat
/// noticed), then sends each job or a heartbeat and waits for its reply,
/// until the server stops, a newer connection replaces this one, or the
/// node fails to answer.
async fn run<S>(
    st: &Arc<State>,
    mut ws: WebSocketStream<S>,
    link: &Link,
    mut stop: watch::Receiver<bool>,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (sender, mut receiver) = mpsc::channel::<remote::LogJob>(QUEUE);
    let connection = uuid::Uuid::new_v4().to_string();
    *st.relay.lock().unwrap_or_else(|e| e.into_inner()) =
        Some((link.id.clone(), connection.clone(), sender));
    let result = async {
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
                let _ = job.reply.try_send(response);
            }
        }
    }
    .await;
    let mut relay = st.relay.lock().unwrap_or_else(|e| e.into_inner());
    if relay
        .as_ref()
        .is_some_and(|(i, c, _)| i == &link.id && c == &connection)
    {
        *relay = None;
    }
    result
}

/// A database call of the link, on this task's worker with the runtime
/// told it blocks. Not on the blocking pool: callers waiting on the relay
/// (tunnel opens, form and log relays) hold pool threads, and a full pool
/// would stall the link they wait for.
fn db<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    tokio::task::block_in_place(f)
}
