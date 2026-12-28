//! Tunnels on tokio (store doc harvis/docs/decisions/axe-tokio-server.md,
//! §2.5, P3): the Axe tunnel service behind the Hyper ingress.
//!
//! [`ingress`](super::ingress) classifies every request by its `Host`
//! ([`route`]), so a kept-alive connection may carry portal and tunnel
//! requests in turn, each served by its own side. Here:
//!
//! - a request on a tunnel's host passes the tunnel's gate
//!   ([`super::tunnel_site`]: sign-in hand-off, cookie, 401) and is then
//!   forwarded to its app over a reverse stream from the node, its head
//!   rewritten by the shared rules ([`crate::tunnel_wire`]), its body
//!   streamed as Hyper reads it and re-framed for the app, and the app's
//!   response read, rewritten and streamed back to Hyper as it comes;
//! - after `101 Switching Protocols` the browser's connection
//!   ([`hyper::upgrade::on`]) and the reverse stream are spliced, a
//!   [`tokio::io::copy`] each way, until either side ends or the
//!   connection idles out ([`Activity`]);
//! - the node's dial-back (`GET /api/dispatcher/tunnel/<stream>`) is
//!   upgraded the same way and handed to the waiting request through a
//!   `oneshot` ([`Streams`]): a WebSocket, or from released nodes the raw
//!   stream (`Upgrade: axe-tunnel`, tunnels only). TCP and shell sessions
//!   use the same dial-back ([`super::tunnel_sessions`]).
//!
//! No tunnelled connection holds a thread: only the database calls (the
//! tunnel lookup, the access line) and the relay round trip to the node run
//! on the blocking pool, briefly.
//!
//! What Hyper does differently from the wire before it: header names reach
//! the app in title case (Hyper keeps no case), interim `1xx` answers other
//! than `101` are not passed on (Hyper sends its own `100 Continue`), and
//! response trailers reach only a browser that asked for them (`TE:
//! trailers`, with the app's `Trailer` header naming them).
use axe_core::telemetry::names::StreamKind;
use axe_core::tunnel_session::{self, Protocol};
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

use axum::body::Body;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body::Frame;
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::upgrade::{OnUpgrade, Upgraded};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::io::{
    AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadBuf,
    ReadHalf, WriteHalf,
};
use tokio::sync::{oneshot, watch};
use tokio_tungstenite::tungstenite::{handshake::derive_accept_key, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;

use crate::hosts::HostKind;
use crate::topic::{Topic, Topics};
use crate::tunnel;
use crate::tunnel_wire::{self as wire, Activity};

use super::ingress::{buffered, stopped, Held, Peer};
use super::{
    authorized, error, error_response, node_link, ok, parse_target, tunnel_client, tunnel_site,
    write_response, Request, State, TUNNEL_DIAL_BACK, TUNNEL_RELAY_WAIT,
};

type Response = axum::response::Response;

/// The node's reverse stream to a tunnel's app.
type Up = Box<dyn Duplex>;

trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}

/// A dial-back's WebSocket.
pub(super) type NodeSocket = WebSocketStream<TokioIo<Upgraded>>;

/// A node's dial-back, upgraded.
pub(super) enum Link {
    /// `Upgrade: axe-tunnel`, as nodes up to v0.17 dial: the bytes as they are.
    Raw(Upgraded),
    Ws(Box<NodeSocket>),
}

impl Link {
    fn into_stream(self) -> Up {
        match self {
            Link::Raw(up) => Box::new(TokioIo::new(up)),
            Link::Ws(ws) => {
                let (near, far) = tokio::io::duplex(4 * BUF);
                tokio::spawn(bridge(*ws, far));
                Box::new(near)
            }
        }
    }
}

/// Carries the byte stream `far` as `ws`'s binary frames, until its other
/// end is dropped.
async fn bridge(ws: NodeSocket, far: tokio::io::DuplexStream) {
    let (mut tx, mut rx) = ws.split();
    let (mut far_r, mut far_w) = tokio::io::split(far);
    let to_node = async {
        let mut buf = vec![0; BUF];
        loop {
            match far_r.read(&mut buf).await {
                Ok(n) if n > 0 => {
                    let frame = Message::binary(buf[..n].to_vec());
                    if tx.send(frame).await.is_err() {
                        // The app may have answered before it closed.
                        std::future::pending::<()>().await;
                    }
                }
                _ => break,
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), tx.send(Message::Close(None))).await;
    };
    let to_server = async {
        while let Some(Ok(m)) = rx.next().await {
            match m {
                Message::Binary(b) => {
                    if far_w.write_all(&b).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = far_w.shutdown().await;
    };
    tokio::pin!(to_node, to_server);
    tokio::select! {
        _ = &mut to_node => return,
        _ = &mut to_server => {}
    }
    // The app is done: what is left is the exchange dropping its end.
    let _ = tokio::time::timeout(Duration::from_secs(5), to_node).await;
}

/// Bytes moved per read.
const BUF: usize = 16 * 1024;
/// The longest chunk-size or trailer line.
const MAX_LINE: usize = 8 * 1024;

/// What the tunnel service serves.
pub(super) enum Route {
    /// A request on tunnel `id`'s host.
    Site(String),
    /// The node dialling back for reverse stream `id`.
    DialBack(String),
}

/// Whether a request is the tunnel service's: on an open tunnel's host
/// (tunnels on), or on the portal (any host without `[server] domain`) the
/// node's dial-back. Decided per request, never per connection.
pub(super) fn route(st: &State, req: &http::Request<Incoming>) -> Option<Route> {
    let host = req
        .headers()
        .get(http::header::HOST)
        .map(|h| String::from_utf8_lossy(h.as_bytes()).trim().to_string());
    let kind = st.hosts.as_ref().map(|h| h.classify(host.as_deref()));
    if let Some(HostKind::Tunnel(id)) = &kind {
        return st.tunnels_on.then(|| Route::Site(id.clone()));
    }
    if !matches!(kind, None | Some(HostKind::Portal)) || req.method() == http::Method::OPTIONS {
        return None;
    }
    match parse_target(req.uri().path()).0.as_slice() {
        [a, d, t, id] if a == "api" && d == "dispatcher" && t == "tunnel" => {
            Some(Route::DialBack(id.clone()))
        }
        _ => None,
    }
}

pub(super) async fn serve(
    st: Arc<State>,
    req: http::Request<Incoming>,
    route: Route,
    stop: watch::Receiver<bool>,
) -> Response {
    match route {
        Route::Site(id) => site(st, req, id, stop).await,
        Route::DialBack(id) => dial_back(st, req, id).await,
    }
}

/// A response in the server's own format ([`write_response`]).
async fn answer(resp: super::Response) -> Response {
    buffered(move |w| write_response(w, &resp, None)).await
}

/// The [`Request`] of a tunnel request's head: header names in title case,
/// in Hyper's order (each name's values in the order sent). `None` when a
/// header value is not UTF-8.
fn request_of(parts: &http::request::Parts) -> Option<Request> {
    let target = parts.uri.to_string();
    let (path, query) = parse_target(&target);
    let mut headers = std::collections::HashMap::new();
    let mut raw_headers = Vec::with_capacity(parts.headers.len());
    for (name, value) in &parts.headers {
        let value = std::str::from_utf8(value.as_bytes())
            .ok()?
            .trim()
            .to_string();
        headers.insert(name.as_str().to_string(), value.clone());
        raw_headers.push((title_case(name.as_str()), value));
    }
    Some(Request {
        method: parts.method.as_str().to_string(),
        target,
        path,
        query,
        headers,
        raw_headers,
        body: Vec::new(),
        streamed: None,
        auth: Default::default(),
    })
}

/// `content-type` as `Content-Type`.
fn title_case(name: &str) -> String {
    let mut up = true;
    name.chars()
        .map(|c| {
            let out = if up { c.to_ascii_uppercase() } else { c };
            up = c == '-';
            out
        })
        .collect()
}

/// `t-<id>{sep}D`: the tunnel's gate on the blocking pool (it reads the
/// database), then, signed in, the app ([`forward`]).
async fn site(
    st: Arc<State>,
    req: http::Request<Incoming>,
    id: String,
    stop: watch::Receiver<bool>,
) -> Response {
    let start = Instant::now();
    let (parts, body) = req.into_parts();
    let observe = {
        let st = Arc::clone(&st);
        let method = parts.method.as_str().to_string();
        move |status: u16, cpu: f64| {
            st.metrics
                .observe(&method, crate::metrics::TUNNEL_ROUTE, status, start, cpu)
        }
    };
    let Some(r) = request_of(&parts) else {
        observe(400, 0.0);
        return answer(error(400, "malformed request head")).await;
    };
    let gate = {
        let (st, observe) = (Arc::clone(&st), observe.clone());
        tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            // The gate's CPU: this thread's since here. What `forward`
            // does after it runs across awaits on the runtime, uncounted.
            let cpu = crate::metrics::thread_cpu_seconds();
            let used = || (crate::metrics::thread_cpu_seconds() - cpu).max(0.0);
            // A lookup: on the read-only connections, beside the writer.
            let site = super::reading(|| {
                tunnel_site(&st, &mut out, &r, &id, &|status| observe(status, used()))
            });
            (r, site, out, used())
        })
    };
    match gate.await {
        Ok((r, Ok(Some(t)), _, cpu)) => {
            let observe = move |status| observe(status, cpu);
            forward(st, parts, body, r, t, stop, observe).await
        }
        Ok((_, Ok(None), out, _)) => buffered(move |w| w.write_all(&out)).await,
        Ok((_, Err(e), _, _)) => answer(error_response(&e)).await,
        Err(_) => answer(error(500, "the tunnel handler failed")).await,
    }
}

/// One access log line, queued once the exchange ends: before its last
/// bytes reach the browser when it ends normally ([`Access::finish`]), so
/// a client that read the whole response finds it (the log's readers
/// [`settle`] the queue first); when it is cut short, at once.
struct Access {
    st: Arc<State>,
    id: String,
    line: Option<tunnel::Request>,
    started: Instant,
    bytes_in: Arc<AtomicU64>,
    bytes_out: Arc<AtomicU64>,
}

impl Access {
    fn new(st: &Arc<State>, t: &tunnel::Tunnel, r: &Request, client: std::net::IpAddr) -> Access {
        // Who got in: the owner through the portal hand-off, or anyone on
        // a public tunnel.
        let who = if t.is_public() {
            tunnel::PUBLIC
        } else {
            "owner"
        };
        Access {
            st: Arc::clone(st),
            id: t.id.clone(),
            line: Some(tunnel::Request {
                at: tunnel::at(crate::remote::epoch()),
                method: r.method.clone(),
                path: r.target.split('?').next().unwrap_or("/").to_string(),
                status: 502,
                bytes_in: 0,
                bytes_out: 0,
                duration_ms: 0,
                who: who.into(),
                client_ip: client.to_string(),
                websocket: false,
            }),
            started: Instant::now(),
            bytes_in: Arc::new(AtomicU64::new(0)),
            bytes_out: Arc::new(AtomicU64::new(0)),
        }
    }

    fn set(&mut self, status: u16, websocket: bool) {
        if let Some(l) = self.line.as_mut() {
            l.status = status;
            l.websocket = websocket;
        }
    }

    /// The line to write, once.
    fn take(&mut self) -> Option<(Arc<State>, String, tunnel::Request)> {
        let mut line = self.line.take()?;
        line.bytes_in = self.bytes_in.load(Ordering::Relaxed) as i64;
        line.bytes_out = self.bytes_out.load(Ordering::Relaxed) as i64;
        line.duration_ms = self.started.elapsed().as_millis() as i64;
        self.st
            .metrics
            .tunnel_bytes(Protocol::Http, line.bytes_in as u64, line.bytes_out as u64);
        Some((Arc::clone(&self.st), self.id.clone(), line))
    }

    /// Queues `line` (so a read of the log after this finds it, see
    /// [`settle`]) and commits it on the blocking pool, not waited for:
    /// the response never waits on the database writer (a WAL checkpoint
    /// there held a burst of 200 GETs 300 ms, task 3263). One committer
    /// at a time is pending, and it commits every line queued by then (a
    /// group commit), so a stalled writer holds one pool thread, not one
    /// per request.
    fn write(st: Arc<State>, id: &str, line: &tunnel::Request) {
        if !st.tunnel_log.queue(id, line) {
            return;
        }
        let commit = move || {
            st.tunnel_log.commit(&st);
            AccessLog::announce(&st);
        };
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => drop(rt.spawn_blocking(commit)),
            Err(_) => commit(),
        }
    }

    fn finish(&mut self) {
        if let Some((st, id, line)) = self.take() {
            Access::write(st, &id, &line);
        }
    }
}

impl Drop for Access {
    fn drop(&mut self) {
        self.finish();
    }
}

/// Commits every access line queued so far: the tunnel routes call it
/// before they read the log.
pub(super) fn settle(st: &State) {
    st.tunnel_log.commit(st);
}

/// A tunnelled connection in flight ([`Slots`]), given back when dropped.
pub(super) struct Slot {
    slots: Arc<Slots>,
    id: String,
    _open: axe_core::telemetry::Stream,
}

/// Traffic announces the `tunnels` topic at most this often: one page load
/// through a tunnel is many lines.
const TRAFFIC_EVERY: Duration = Duration::from_secs(5);

/// Access lines queued by [`Access::write`] and not committed yet, and
/// whether a committer is pending; when traffic was last announced (a time
/// ahead: an announcement is due then).
#[derive(Default)]
pub(super) struct AccessLog(
    Mutex<(Vec<(String, tunnel::Request)>, bool)>,
    Mutex<Option<Instant>>,
);

impl AccessLog {
    /// Queues a line; whether the caller must start a committer (none is
    /// pending).
    fn queue(&self, id: &str, line: &tunnel::Request) -> bool {
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        q.0.push((id.to_string(), line.clone()));
        !std::mem::replace(&mut q.1, true)
    }

    /// Commits every queued line in one transaction. The batch is taken
    /// while holding the writer, so a caller that returns has every line
    /// queued before it committed (by itself or by the holder before it);
    /// a line queued after the take starts the next committer.
    fn commit(&self, st: &State) {
        let (mut conn, waited) = st.db.write();
        st.metrics.db_lock_on("write", waited);
        let batch = {
            let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
            q.1 = false;
            std::mem::take(&mut q.0)
        };
        if batch.is_empty() {
            return;
        }
        let lines = batch.iter().map(|(i, l)| (i.as_str(), l));
        if let Err(e) = tunnel::log_requests(&mut conn, lines) {
            axe_core::warn!(
                "axe server: tunnel access log ({} lines): {e:#}",
                batch.len()
            );
        }
    }

    /// Announces new traffic: at once, or [`TRAFFIC_EVERY`] after the last
    /// announcement.
    fn announce(st: &Arc<State>) {
        let now = Instant::now();
        let due = {
            let mut last = st.tunnel_log.1.lock().unwrap_or_else(|e| e.into_inner());
            let due = match *last {
                // One is due already.
                Some(at) if at > now => return,
                Some(at) => now.max(at + TRAFFIC_EVERY),
                None => now,
            };
            *last = Some(due);
            due
        };
        let bump = |st: &State| st.changes.bump(&Topics::of([Topic::Tunnels]));
        match tokio::runtime::Handle::try_current() {
            Ok(rt) if due > now => {
                let st = Arc::clone(st);
                rt.spawn(async move {
                    tokio::time::sleep_until(due.into()).await;
                    bump(&st);
                });
            }
            _ => bump(st),
        }
    }
}

/// Connections in flight: in all, and per tunnel id (a session's: per node).
#[derive(Default)]
pub(super) struct Slots(Mutex<(usize, std::collections::HashMap<String, usize>)>);

impl Slots {
    pub(super) fn in_flight(&self) -> usize {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).0
    }
}

/// A slot for `id`, unless it already has `per` or all have `all`
/// connections in flight.
pub(super) fn take_slot(slots: &Arc<Slots>, id: &str, per: u32, all: u32) -> Option<Slot> {
    let mut g = slots.0.lock().unwrap_or_else(|e| e.into_inner());
    let mine = g.1.get(id).copied().unwrap_or(0);
    if mine >= per as usize || g.0 >= all as usize {
        return None;
    }
    g.0 += 1;
    g.1.insert(id.to_string(), mine + 1);
    Some(Slot {
        slots: Arc::clone(slots),
        id: id.to_string(),
        _open: axe_core::telemetry::stream(StreamKind::Tunnel),
    })
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut g = self.slots.0.lock().unwrap_or_else(|e| e.into_inner());
        g.0 = g.0.saturating_sub(1);
        if let Some(n) = g.1.get_mut(&self.id) {
            *n -= 1;
            if *n == 0 {
                g.1.remove(&self.id);
            }
        }
    }
}

/// A reverse stream asked of a node.
struct Asked {
    /// Its dispatcher id, when known.
    node: Option<String>,
    /// For a TCP or shell session, which is a WebSocket from end to end.
    session: bool,
    tx: oneshot::Sender<Reverse>,
}

/// Reverse streams asked of the node (`tunnel_open`) and not dialled back
/// yet, by stream id.
#[derive(Default)]
pub(super) struct Streams(Mutex<std::collections::HashMap<String, Asked>>);

impl Streams {
    fn insert(&self, stream: &str, asked: Asked) {
        let mut streams = self.0.lock().unwrap_or_else(|e| e.into_inner());
        streams.insert(stream.to_string(), asked);
    }

    /// Who waits for the stream, taken.
    fn remove(&self, stream: &str) -> Option<Asked> {
        let mut streams = self.0.lock().unwrap_or_else(|e| e.into_inner());
        streams.remove(stream)
    }
}

/// What the node's dial back to `/api/dispatcher/tunnel/<stream>` brings.
enum Reverse {
    /// The node reached the target: this stream is spliced to it. Once
    /// upgraded it leaves the connection cap, as before tokio: a tunnelled
    /// connection counts once, by its browser's connection.
    Ready(Link),
    /// It did not: refused by its policy (`denied`) or unreachable.
    Failed { denied: bool, error: String },
}

/// `GET /api/dispatcher/tunnel/<stream>` with the node's token: the node
/// dialling back for a `tunnel_open`. A `101` hands the upgraded connection
/// to the browser's request waiting on the stream; `?error=` (and
/// `denied=1`) reports why the node did not reach the target.
async fn dial_back(st: Arc<State>, mut req: http::Request<Incoming>, id: String) -> Response {
    let start = Instant::now();
    let (path, query) = parse_target(&req.uri().to_string());
    let observe = |status, cpu| {
        st.metrics.observe(
            req.method().as_str(),
            crate::metrics::route(&path),
            status,
            start,
            cpu,
        )
    };
    // The node's credential (a node key or another token whose role may
    // claim), checked as for any API call: a token lookup reads the
    // database, so on the blocking pool.
    let r = Request {
        method: req.method().as_str().to_string(),
        target: req.uri().to_string(),
        path: path.clone(),
        query: query.clone(),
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
    let gate = Arc::clone(&st);
    let ((allowed, dialer), cpu) = tokio::task::spawn_blocking(move || {
        crate::metrics::with_thread_cpu(|| {
            let ok = authorized(&gate, &r);
            (
                ok,
                ok.then(|| super::access::bound_node(&gate, &r)).flatten(),
            )
        })
    })
    .await
    .unwrap_or(((false, None), 0.0));
    if !allowed {
        observe(401, cpu);
        return answer(error(401, "unauthorized")).await;
    }
    let pending = st.tunnel_streams.remove(&id);
    // Only the node asked dials back (store doc T4): a key bound to
    // another node never takes the browser's stream.
    let asked = pending.as_ref().and_then(|p| p.node.as_ref());
    if let (Some(asked), Some(d)) = (asked, &dialer) {
        if *d != axe_core::node_bind::of_dispatcher(asked) {
            axe_core::warn!(
                "axe server: tunnel stream {id} asked of node {asked} dialled back by {d}: refused"
            );
            if let Some(p) = pending {
                let _ = p.tx.send(Reverse::Failed {
                    denied: false,
                    error: "the tunnel stream was dialled back by another node".into(),
                });
            }
            observe(403, cpu);
            return answer(error(403, "this tunnel stream was asked of another node")).await;
        }
    }
    let Some(Asked { session, tx, .. }) = pending.filter(|_| req.method() == http::Method::GET)
    else {
        observe(404, cpu);
        return answer(error(
            404,
            "no such tunnel stream: it was answered or timed out",
        ))
        .await;
    };
    if let Some(e) = query.get("error").filter(|e| !e.is_empty()) {
        let denied = query
            .get("denied")
            .is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes"));
        let _ = tx.send(Reverse::Failed {
            denied,
            error: e.to_string(),
        });
        observe(200, cpu);
        return match ok(200, &json!({"ok":true})) {
            Ok(r) => answer(r).await,
            Err(e) => answer(error_response(&e)).await,
        };
    }
    let header = |name| req.headers().get(name).and_then(|v| v.to_str().ok());
    let accept = header(http::header::SEC_WEBSOCKET_KEY)
        .filter(|_| header(http::header::UPGRADE).is_some_and(|u| u == "websocket"))
        .map(|key| derive_accept_key(key.as_bytes()));
    if session && accept.is_none() {
        observe(400, cpu);
        return answer(error(400, "a session's stream is a WebSocket")).await;
    }
    observe(101, cpu);
    if session {
        if let Some(p) = req.extensions().get::<Peer>() {
            p.long_lived();
        }
    }
    let ws = accept.is_some();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(up) = on.await else { return };
        let link = if ws {
            let config = tunnel_session::socket_config();
            let io = TokioIo::new(up);
            let ws = WebSocketStream::from_raw_socket(io, Role::Server, Some(config)).await;
            Link::Ws(Box::new(ws))
        } else {
            Link::Raw(up)
        };
        let _ = tx.send(Reverse::Ready(link));
    });
    let mut resp = http::Response::builder()
        .status(101)
        .header(http::header::CONNECTION, "Upgrade");
    resp = match accept {
        Some(accept) => resp
            .header(http::header::UPGRADE, "websocket")
            .header(http::header::SEC_WEBSOCKET_ACCEPT, accept),
        None => resp.header(http::header::UPGRADE, "axe-tunnel"),
    };
    resp.body(Body::empty()).expect("static response")
}

/// Forgets a reverse stream nobody waits for any more.
struct Forget<'a> {
    st: &'a State,
    stream: String,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        self.st.tunnel_streams.remove(&self.stream);
    }
}

/// The tunnel's reverse stream from its node ([`ask`]).
async fn tunnel_open(st: &Arc<State>, t: &tunnel::Tunnel) -> Result<Up, (u16, String)> {
    let node = t.node.clone().or_else(|| node_link::target(st));
    let query = json!({
        // A released node ignores it and dials back raw.
        "protocol": Protocol::Http.as_str(),
        "tunnel": {"id": t.id, "target": t.target},
    });
    let link = ask(st, node.as_deref(), query, false).await?;
    Ok(link.into_stream())
}

/// Asks `node` to open a reverse stream (`tunnel_open` with `query`) and
/// waits for it to dial back. Errors carry the status the client gets.
pub(super) async fn ask(
    st: &Arc<State>,
    node: Option<&str>,
    mut query: serde_json::Value,
    session: bool,
) -> Result<Link, (u16, String)> {
    let stream = uuid::Uuid::new_v4().simple().to_string();
    let (tx, rx) = oneshot::channel();
    let asked = Asked {
        node: node.map(String::from),
        session,
        tx,
    };
    st.tunnel_streams.insert(&stream, asked);
    let _forget = Forget {
        st,
        stream: stream.clone(),
    };
    query["kind"] = json!("tunnel_open");
    query["stream"] = json!(stream);
    // A lockstep node's queue fills under a burst ("Node busy"): retry
    // until [`TUNNEL_RELAY_WAIT`]. A multiplexed one takes the burst.
    let waited = Instant::now();
    let answer = loop {
        let (tx, rx) = oneshot::channel();
        let queued = node_link::submit(st, node, query.clone(), {
            move |v| {
                let _ = tx.send(v);
            }
        });
        match queued {
            Ok(()) => {
                break tokio::time::timeout(TUNNEL_RELAY_WAIT, rx)
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_else(|| json!({"unavailable": "Node unavailable"}))
            }
            Err(node_link::Refused::Busy) if waited.elapsed() < TUNNEL_RELAY_WAIT => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            Err(node_link::Refused::Busy) => break json!({"unavailable": "Node busy"}),
            Err(node_link::Refused::Unavailable) => {
                break json!({"unavailable": "Node unavailable"})
            }
        }
    };
    if answer["ok"] != true {
        let why = answer["error"]
            .as_str()
            .or(answer["unavailable"].as_str())
            .unwrap_or("no answer");
        let status = if answer["denied"] == true { 403 } else { 502 };
        return Err((status, format!("the tunnel's node did not open it: {why}")));
    }
    match tokio::time::timeout(TUNNEL_DIAL_BACK, rx).await {
        Ok(Ok(Reverse::Ready(up))) => {
            st.metrics.tunnel_open(waited.elapsed());
            Ok(up)
        }
        Ok(Ok(Reverse::Failed { denied, error })) => Err((if denied { 403 } else { 502 }, error)),
        _ => Err((504, "the tunnel's node did not connect back in time".into())),
    }
}

/// The idle timeout's error.
fn timed_out() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "tunnel idle timeout")
}

fn invalid(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

/// Runs one I/O step, failing once the whole exchange moved no byte either
/// way for its idle time ([`Activity`]); a step that completes is activity.
async fn within<T>(act: &Activity, step: impl Future<Output = io::Result<T>>) -> io::Result<T> {
    tokio::pin!(step);
    loop {
        match tokio::time::timeout(act.tick(), &mut step).await {
            Ok(r) => {
                act.touch();
                return r;
            }
            Err(_) if act.expired() => return Err(timed_out()),
            Err(_) => {}
        }
    }
}

/// One line with its `\n` (at most `max` bytes); empty at the end of the
/// stream before any byte.
async fn read_line<R: tokio::io::AsyncBufRead + Unpin>(
    r: &mut R,
    act: &Activity,
    max: usize,
) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let buf = within(act, r.fill_buf()).await?;
        if buf.is_empty() {
            if out.is_empty() {
                return Ok(out);
            }
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let (n, done) = match buf.iter().position(|b| *b == b'\n') {
            Some(i) => (i + 1, true),
            None => (buf.len(), false),
        };
        out.extend_from_slice(&buf[..n]);
        r.consume(n);
        if out.len() > max {
            return Err(invalid("line too long"));
        }
        if done {
            return Ok(out);
        }
    }
}

/// Reads one head (up to [`wire::MAX_HEAD`] bytes), then parses it with the
/// shared rules ([`wire::read_head`]); `None` when the stream ends before a
/// byte of it.
async fn read_head<R: tokio::io::AsyncBufRead + Unpin>(
    r: &mut R,
    act: &Activity,
) -> io::Result<Option<wire::Head>> {
    let mut raw = Vec::new();
    loop {
        let line = read_line(r, act, wire::MAX_HEAD - raw.len()).await?;
        if line.is_empty() {
            if raw.is_empty() {
                return Ok(None);
            }
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let end = !raw.is_empty() && (line == b"\r\n" || line == b"\n");
        raw.extend_from_slice(&line);
        if end {
            break;
        }
    }
    wire::read_head(&mut io::Cursor::new(raw), act)
}

/// The app's response head: interim `1xx` heads other than `101` are read
/// past (Hyper cannot send them; it sends its own `100 Continue`), and a
/// `101` is refused unless the request asked for an upgrade.
async fn response_head<R: tokio::io::AsyncBufRead + Unpin>(
    r: &mut R,
    act: &Activity,
    upgrade: bool,
) -> io::Result<wire::Head> {
    loop {
        let head = read_head(r, act)
            .await?
            .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
        let status = head.status().ok_or_else(|| invalid("bad status line"))?;
        if status == 101 && !upgrade {
            return Err(invalid("101 to a request that asked for no upgrade"));
        }
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        return Ok(head);
    }
}

/// A task aborted when dropped: the request body's sender, cut short once
/// the response is done, as before tokio.
struct Abort(tokio::task::JoinHandle<io::Result<()>>);

impl Drop for Abort {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Streams the browser's request body to the app as Hyper reads it:
/// exactly its length, or re-chunked (one chunk per frame, its trailers
/// after the last) under `cap` data bytes.
async fn send_body(
    mut body: Incoming,
    mut w: WriteHalf<Up>,
    chunked: bool,
    cap: u64,
    act: Arc<Activity>,
    count: Arc<AtomicU64>,
) -> io::Result<()> {
    let mut data = 0u64;
    let mut trailers = None;
    loop {
        let frame = within(&act, async {
            body.frame().await.transpose().map_err(io::Error::other)
        })
        .await?;
        let Some(frame) = frame else { break };
        let bytes = match frame.into_data() {
            Ok(bytes) => bytes,
            Err(frame) => {
                trailers = frame.into_trailers().ok();
                continue;
            }
        };
        if bytes.is_empty() {
            continue;
        }
        if chunked {
            data += bytes.len() as u64;
            if data > cap {
                return Err(invalid(wire::TOO_LARGE));
            }
            let size = format!("{:x}\r\n", bytes.len());
            within(&act, w.write_all(size.as_bytes())).await?;
            within(&act, w.write_all(&bytes)).await?;
            within(&act, w.write_all(b"\r\n")).await?;
            count.fetch_add((size.len() + bytes.len() + 2) as u64, Ordering::Relaxed);
        } else {
            within(&act, w.write_all(&bytes)).await?;
            count.fetch_add(bytes.len() as u64, Ordering::Relaxed);
        }
    }
    if chunked {
        let mut end = String::from("0\r\n");
        for (k, v) in trailers.iter().flatten() {
            if let Ok(v) = v.to_str() {
                end.push_str(&format!("{}: {v}\r\n", title_case(k.as_str())));
            }
        }
        end.push_str("\r\n");
        within(&act, w.write_all(end.as_bytes())).await?;
        count.fetch_add(end.len() as u64, Ordering::Relaxed);
    }
    within(&act, w.flush()).await
}

/// Everything an exchange holds until it ends.
struct Exchange {
    st: Arc<State>,
    act: Arc<Activity>,
    access: Access,
    slot: Slot,
    /// The browser connection's slot, for an upgrade that outlives Hyper's
    /// hold on it.
    held: Option<Held>,
}

/// Forwards one signed-in request on a tunnel's host to its app: checks,
/// a slot, a reverse stream from the node, the rewritten head and the body,
/// then the app's rewritten response streamed back, or after `101` the
/// splice. One access log line in all.
async fn forward(
    st: Arc<State>,
    mut parts: http::request::Parts,
    body: Incoming,
    r: Request,
    t: tunnel::Tunnel,
    stop: watch::Receiver<bool>,
    observe: impl Fn(u16),
) -> Response {
    let cfg = &st.cfg.tunnels;
    let peer = parts
        .extensions
        .get::<Peer>()
        .and_then(|p| p.0.peer_addr().ok());
    let client = tunnel_client(peer, &r.raw_headers);
    let mut access = Access::new(&st, &t, &r, client);
    macro_rules! fail {
        ($status:expr, $msg:expr) => {{
            let status: u16 = $status;
            observe(status);
            let resp = error(status, &$msg);
            access
                .bytes_out
                .fetch_add(resp.body.len() as u64, Ordering::Relaxed);
            access.set(status, false);
            access.finish();
            return answer(resp).await;
        }};
    }
    let framing = match wire::request_body(&r.raw_headers) {
        Ok(b) => b,
        Err((status, msg)) => fail!(status, msg),
    };
    if !r.target.starts_with('/') {
        fail!(400, "a tunnel takes origin-form request targets (/path)");
    }
    if !wire::token_ok(&r.method)
        || r.target.bytes().any(|b| b.is_ascii_control())
        || !r.raw_headers.iter().all(|(k, v)| wire::header_ok(k, v))
    {
        fail!(400, "malformed request head");
    }
    if r.raw_headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("host"))
        .count()
        != 1
    {
        fail!(400, "one Host header");
    }
    if matches!(framing, wire::Body::Length(n) if n > cfg.max_body_bytes) {
        fail!(
            413,
            "request body over the tunnel's cap ([tunnels] max_body_bytes)"
        );
    }
    let upgrade = wire::upgrade(&r.raw_headers).is_some();
    if upgrade && framing != wire::Body::None {
        fail!(400, "an upgrade request carries no body");
    }
    let Some(slot) = take_slot(
        &st.tunnel_slots,
        &t.id,
        cfg.max_connections_per_tunnel,
        cfg.max_connections,
    ) else {
        fail!(
            503,
            "tunnel busy: too many connections in flight ([tunnels] max_connections_per_tunnel, max_connections)"
        );
    };
    let up = match tunnel_open(&st, &t).await {
        Ok(up) => up,
        Err((status, msg)) => fail!(status, msg),
    };
    let act = Arc::new(Activity::new(Duration::from_secs(cfg.http_idle_seconds)));
    let to_host = t.target.strip_prefix("http://").unwrap_or(&t.target);
    let head = wire::request_head(&wire::Forward {
        method: &r.method,
        target: &r.target,
        headers: &r.raw_headers,
        to_host,
        preserve_host: t.host_header == "preserve",
        proto: st.hosts.as_ref().map_or("http", |h| h.scheme()),
        client,
        token: st.ops_token.as_deref(),
    });
    let (up_r, mut up_w) = tokio::io::split(up);
    if within(&act, up_w.write_all(head.as_bytes())).await.is_err() {
        fail!(502, "the tunnel's app closed the connection");
    }
    access
        .bytes_in
        .fetch_add(head.len() as u64, Ordering::Relaxed);
    let mut up_r = BufReader::with_capacity(BUF, up_r);
    let (mut sender, mut writer) = match framing {
        wire::Body::Length(_) | wire::Body::Chunked => {
            let task = tokio::spawn(send_body(
                body,
                up_w,
                framing == wire::Body::Chunked,
                cfg.max_body_bytes,
                Arc::clone(&act),
                Arc::clone(&access.bytes_in),
            ));
            (Some(Abort(task)), None)
        }
        wire::Body::None | wire::Body::UntilClose => (None, Some(up_w)),
    };
    // The app's head, while the body still streams to it; a body that
    // fails first (over its cap, the browser gone) ends the exchange.
    let answered = {
        let read = response_head(&mut up_r, &act, upgrade);
        tokio::pin!(read);
        let mut sending = sender.is_some();
        loop {
            tokio::select! {
                head = &mut read => break head.map_err(|_| {
                    if act.expired() {
                        (504, "the tunnel's app did not answer in time")
                    } else {
                        (502, "the tunnel's app sent no valid response")
                    }
                }),
                sent = async { (&mut sender.as_mut().expect("sending").0).await }, if sending => {
                    sending = false;
                    match sent {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) if e.to_string() == wire::TOO_LARGE => break Err((
                            413,
                            "request body over the tunnel's cap ([tunnels] max_body_bytes)",
                        )),
                        _ if act.expired() => break Err((504, "the tunnel's app did not answer in time")),
                        _ => break Err((502, "the tunnel's app sent no valid response")),
                    }
                }
            }
        }
    };
    let head = match answered {
        Ok(head) => head,
        Err((status, msg)) => fail!(status, msg),
    };
    let status = head.status().unwrap_or(502);
    observe(status);
    let out = wire::response_head(&head);
    access
        .bytes_out
        .fetch_add(out.len() as u64, Ordering::Relaxed);
    let framing = if status == 101 {
        wire::Body::None
    } else {
        wire::response_body(&r.method, &head)
    };
    let Some(resp) = response_of(&out, status, framing) else {
        fail!(502, "the tunnel's app sent no valid response");
    };
    let held = parts.extensions.get::<Held>().cloned();
    let x = Exchange {
        st: Arc::clone(&st),
        act,
        access,
        slot,
        held,
    };
    if status == 101 {
        let on = parts.extensions.remove::<OnUpgrade>();
        let (Some(on), Some(w)) = (on, writer.take()) else {
            let mut x = x;
            x.access.set(502, false);
            x.access.finish();
            return answer(error(502, "the tunnel's app sent no valid response")).await;
        };
        let leftover = Bytes::copy_from_slice(up_r.buffer());
        let up = up_r.into_inner().unsplit(w);
        tokio::spawn(splice(x, on, up, leftover, stop));
        return resp.map(|()| Body::empty());
    }
    let mut x = x;
    x.access.set(status, false);
    let mut down = Down {
        up: up_r,
        framing: match framing {
            wire::Body::None => Framing::Done,
            wire::Body::Length(n) => Framing::Length(n),
            wire::Body::Chunked => Framing::Chunk(0),
            wire::Body::UntilClose => Framing::Close,
        },
        x,
        _sender: sender,
        _writer: writer,
    };
    if matches!(down.framing, Framing::Done) {
        down.x.access.finish();
        return resp.map(|()| Body::empty());
    }
    let frames = futures_util::stream::unfold(down, |mut d| async move {
        let frame = d.next().await?;
        Some((frame, d))
    });
    resp.map(|()| Body::new(http_body_util::StreamBody::new(frames)))
}

/// The browser's response from the rewritten head ([`wire::response_head`]):
/// its status, reason and headers; `Connection` is Hyper's (kept on a
/// `101`), framing headers as the body is sent: by its length, chunked, or
/// (no length) as an `HTTP/1.0` response that ends when the connection
/// closes, as the app sent it.
fn response_of(out: &str, status: u16, framing: wire::Body) -> Option<http::Response<()>> {
    let mut lines = [httparse::EMPTY_HEADER; 256];
    let mut parsed = httparse::Response::new(&mut lines);
    if !matches!(
        parsed.parse(out.as_bytes()),
        Ok(httparse::Status::Complete(_))
    ) {
        return None;
    }
    let mut resp = http::Response::builder().status(status);
    let code = http::StatusCode::from_u16(status).ok()?;
    if let Some(reason) = parsed
        .reason
        .filter(|r| Some(*r) != code.canonical_reason())
    {
        if let Ok(reason) = hyper::ext::ReasonPhrase::try_from(reason.as_bytes().to_vec()) {
            resp = resp.extension(reason);
        }
    }
    if framing == wire::Body::UntilClose {
        resp = resp.version(http::Version::HTTP_10);
    }
    for h in parsed.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        let skip = match name.as_str() {
            "connection" => status != 101,
            "content-length" => matches!(framing, wire::Body::Chunked | wire::Body::UntilClose),
            "transfer-encoding" => framing == wire::Body::UntilClose,
            _ => false,
        };
        if !skip {
            resp = resp.header(h.name, h.value);
        }
    }
    if framing == wire::Body::UntilClose {
        resp = resp.header(http::header::CONNECTION, "close");
    }
    resp.body(()).ok()
}

/// Where a response body stands.
enum Framing {
    /// Bytes left of its length.
    Length(u64),
    /// Bytes left of the current chunk; 0: its size line comes next.
    Chunk(u64),
    /// Until the app closes.
    Close,
    Done,
}

/// The app's response body, read as Hyper asks for it (so a browser that
/// reads slowly slows the app), framed as the app sent it.
struct Down {
    up: BufReader<ReadHalf<Up>>,
    framing: Framing,
    x: Exchange,
    _sender: Option<Abort>,
    _writer: Option<WriteHalf<Up>>,
}

impl Down {
    async fn next(&mut self) -> Option<io::Result<Frame<Bytes>>> {
        match self.step().await {
            Ok(Some(frame)) => Some(Ok(frame)),
            Ok(None) => {
                self.framing = Framing::Done;
                None
            }
            Err(e) => {
                self.framing = Framing::Done;
                Some(Err(e))
            }
        }
    }

    async fn step(&mut self) -> io::Result<Option<Frame<Bytes>>> {
        loop {
            match self.framing {
                Framing::Done => return Ok(None),
                Framing::Length(left) => {
                    let data = self.read(left).await?;
                    if data.is_empty() {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                    let left = left - data.len() as u64;
                    self.framing = Framing::Length(left);
                    if left == 0 {
                        // Hyper may stop asking once it has the length.
                        self.x.access.finish();
                        self.framing = Framing::Done;
                    }
                    return Ok(Some(Frame::data(data)));
                }
                Framing::Close => {
                    let data = self.read(u64::MAX).await?;
                    if data.is_empty() {
                        self.x.access.finish();
                        return Ok(None);
                    }
                    return Ok(Some(Frame::data(data)));
                }
                Framing::Chunk(0) => {
                    let size = self.chunk_size().await?;
                    if size == 0 {
                        let trailers = self.trailers().await?;
                        self.x.access.finish();
                        self.framing = Framing::Done;
                        return Ok(trailers.map(Frame::trailers));
                    }
                    self.framing = Framing::Chunk(size);
                }
                Framing::Chunk(left) => {
                    let data = self.read(left).await?;
                    if data.is_empty() {
                        return Err(io::ErrorKind::UnexpectedEof.into());
                    }
                    let left = left - data.len() as u64;
                    if left == 0 {
                        let end = read_line(&mut self.up, &self.x.act, 2).await?;
                        if end != b"\r\n" && end != b"\n" {
                            return Err(invalid("bad chunk end"));
                        }
                    }
                    self.framing = Framing::Chunk(left);
                    return Ok(Some(Frame::data(data)));
                }
            }
        }
    }

    /// Up to `max` (and [`BUF`]) bytes as they come; empty at the end.
    async fn read(&mut self, max: u64) -> io::Result<Bytes> {
        let buf = within(&self.x.act, self.up.fill_buf()).await?;
        let n = buf
            .len()
            .min(usize::try_from(max).unwrap_or(usize::MAX))
            .min(BUF);
        let data = Bytes::copy_from_slice(&buf[..n]);
        self.up.consume(n);
        self.x
            .access
            .bytes_out
            .fetch_add(n as u64, Ordering::Relaxed);
        Ok(data)
    }

    async fn chunk_size(&mut self) -> io::Result<u64> {
        let line = read_line(&mut self.up, &self.x.act, MAX_LINE).await?;
        if line.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let text = std::str::from_utf8(&line).map_err(|_| invalid("bad chunk size"))?;
        let size = text.split(';').next().unwrap_or("").trim();
        if size.is_empty() || size.len() > 15 || !size.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("bad chunk size"));
        }
        u64::from_str_radix(size, 16).map_err(|_| invalid("bad chunk size"))
    }

    /// The trailers after the last chunk, up to the empty line.
    async fn trailers(&mut self) -> io::Result<Option<http::HeaderMap>> {
        let mut map = http::HeaderMap::new();
        let mut total = 0;
        loop {
            let line = read_line(&mut self.up, &self.x.act, MAX_LINE).await?;
            if line.is_empty() {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            total += line.len();
            if total > wire::MAX_HEAD {
                return Err(invalid("trailers too large"));
            }
            if line == b"\r\n" || line == b"\n" {
                return Ok((!map.is_empty()).then_some(map));
            }
            let text = String::from_utf8_lossy(&line);
            let Some((k, v)) = text.trim_end_matches(['\r', '\n']).split_once(':') else {
                continue;
            };
            let v = v.trim();
            if !wire::header_ok(k, v) {
                continue;
            }
            if let (Ok(k), Ok(v)) = (
                http::HeaderName::from_bytes(k.as_bytes()),
                http::HeaderValue::from_str(v),
            ) {
                map.append(k, v);
            }
        }
    }
}

/// A side of a splice: each read counted and each move of a byte activity.
struct Counted<T> {
    io: T,
    act: Arc<Activity>,
    read: Arc<AtomicU64>,
}

impl<T: AsyncRead + Unpin> AsyncRead for Counted<T> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.io).poll_read(cx, buf);
        let n = buf.filled().len() - before;
        if n > 0 {
            self.read.fetch_add(n as u64, Ordering::Relaxed);
            self.act.touch();
        }
        r
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Counted<T> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let r = Pin::new(&mut self.io).poll_write(cx, buf);
        if matches!(r, Poll::Ready(Ok(n)) if n > 0) {
            self.act.touch();
        }
        r
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// After `101`: the browser's upgraded connection and the reverse stream,
/// both ways until either side ends, the WebSocket idles out or the server
/// stops. Then one access line for its whole life.
async fn splice(
    mut x: Exchange,
    on: OnUpgrade,
    up: Up,
    leftover: Bytes,
    mut stop: watch::Receiver<bool>,
) {
    let cfg = &x.st.cfg.tunnels;
    x.act
        .set_idle(Duration::from_secs(cfg.websocket_idle_seconds));
    x.access.set(101, true);
    let Ok(browser) = on.await else {
        x.access.finish();
        return;
    };
    let mut browser = Counted {
        io: TokioIo::new(browser),
        act: Arc::clone(&x.act),
        read: Arc::clone(&x.access.bytes_in),
    };
    let mut up = Counted {
        io: up,
        act: Arc::clone(&x.act),
        read: Arc::clone(&x.access.bytes_out),
    };
    // What the app sent right after its 101 (a first frame) goes first.
    let first = if leftover.is_empty() {
        Ok(())
    } else {
        x.access
            .bytes_out
            .fetch_add(leftover.len() as u64, Ordering::Relaxed);
        within(&x.act, browser.write_all(&leftover)).await
    };
    if first.is_ok() {
        // Each way on its own, and both end when either does (as the node
        // splices): `copy_bidirectional` would wait, after one side's end,
        // for the other side to end too, holding the slot of a WebSocket
        // whose app has closed for as long as its browser keeps the socket.
        let (mut b_r, mut b_w) = tokio::io::split(&mut browser);
        let (mut u_r, mut u_w) = tokio::io::split(&mut up);
        let to_app = tokio::io::copy(&mut b_r, &mut u_w);
        let to_browser = tokio::io::copy(&mut u_r, &mut b_w);
        tokio::pin!(to_app, to_browser);
        loop {
            tokio::select! {
                _ = &mut to_app => break,
                _ = &mut to_browser => break,
                _ = tokio::time::sleep(x.act.tick()) => if x.act.expired() { break },
                _ = stopped(&mut stop) => break,
            }
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(1), browser.shutdown()).await;
    let _ = tokio::time::timeout(Duration::from_secs(1), up.shutdown()).await;
    drop((browser, up));
    x.access.finish();
    drop(x.slot);
    drop(x.held);
}
