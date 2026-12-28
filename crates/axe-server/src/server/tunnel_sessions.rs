//! TCP and shell sessions (`GET /api/tunnels/dial`): the owner's client
//! opens a WebSocket here, the server asks a node for a reverse stream
//! ([`tunnel_proxy::ask`]) and joins the two, frame by frame, until an end
//! leaves, the session idles out, its node or its key is gone, or the
//! server stops.
//!
//! Binary frames are the session's bytes. Text frames are JSON control and
//! pass through unread: `resize`, `signal` and `eof` to the node; `ready`,
//! `exit` and `error` to the client. The server itself sends only `error`
//! (`{"type":"error","code":"idle","message":"..."}`) to the client, before
//! it ends a session, and `start` to a shell's node, first of all. Every
//! refusal comes before the `101`, as a JSON error.
//!
//! `?owner=1` gives a shell a token of the owner's ([`iam::SHELL`]), carried
//! only by `start`. It works while [`OwnerShells`] has it, which is until the
//! session ends, whatever ends it: a server that starts knows none.
//!
//! Each direction is one loop that reads a frame only once the last one is
//! written, so a slow reader slows its sender and the server holds a frame
//! or two ([`session::MAX_BUFFERED`] at most) per direction.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::{
    self,
    protocol::{frame::coding::CloseCode, CloseFrame, Role},
    Message,
};
use tokio_tungstenite::WebSocketStream;

use axe_core::tunnel_session::{self as session, End, Protocol};
use axe_core::{iam, node_bind};

use crate::hosts::HostKind;
use crate::tunnel;
use crate::tunnel_wire::Activity;

use super::ingress::{buffered, request_of, stopped, Held, Peer};
use super::tunnel_proxy::{self, Slot};
use super::{access, error, node_link, protocol_gate, reading, write_response, Request, State};

/// Sessions on one node, and on the server, at once.
const PER_NODE: u32 = 4;
const IN_ALL: u32 = 16;
/// Each side gets a ping this often, so proxies on the way keep the
/// connection.
const PING: Duration = Duration::from_secs(30);
/// A side of a shell that sends nothing for this long, not even a pong, is
/// lost, though its connection may not say so.
const LOST: Duration = Duration::from_secs(90);
/// A node may be off its control link this long (it reconnects) before its
/// sessions end.
const NODE_GRACE: Duration = Duration::from_secs(10);
/// The key is looked up again at least this often: it may expire.
const RECHECK: Duration = Duration::from_secs(30);
/// How long an ending session waits for each side to take its last frames:
/// when an end left by itself, and when the server ends it.
const DRAIN: Duration = Duration::from_secs(10);
const CLOSE_WAIT: Duration = Duration::from_secs(1);

type Error = tungstenite::Error;

/// Whether `req` opens a session, on the portal.
pub(super) fn is_dial(st: &State, req: &http::Request<Incoming>) -> bool {
    let kind = st.hosts.as_ref().map(|h| {
        h.classify(
            req.headers()
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok()),
        )
    });
    matches!(kind, None | Some(HostKind::Portal))
        && req.method() == http::Method::GET
        && req.uri().path() == "/api/tunnels/dial"
}

/// The live [`iam::SHELL`] tokens by id, each with the word that its session
/// ended.
#[derive(Default)]
pub(super) struct OwnerShells(Mutex<HashMap<i64, watch::Sender<bool>>>);

impl OwnerShells {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<i64, watch::Sender<bool>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn live(&self, token: i64) -> bool {
        self.lock().contains_key(&token)
    }

    /// Turns true once the session of `token` ends.
    pub fn ended(&self, token: i64) -> watch::Receiver<bool> {
        match self.lock().get(&token) {
            Some(tx) => tx.subscribe(),
            None => watch::channel(true).1,
        }
    }
}

/// The owner's token of one session: it works until this is dropped.
struct OwnerShell {
    st: Arc<State>,
    id: i64,
    secret: String,
}

impl OwnerShell {
    fn new(st: &Arc<State>, id: i64, secret: String) -> OwnerShell {
        st.owner_shells.lock().insert(id, watch::channel(false).0);
        OwnerShell {
            st: Arc::clone(st),
            id,
            secret,
        }
    }
}

impl Drop for OwnerShell {
    fn drop(&mut self) {
        if let Some(tx) = self.st.owner_shells.lock().remove(&self.id) {
            tx.send_replace(true);
        }
    }
}

/// A session's open row in the log.
struct Row {
    st: Arc<State>,
    id: String,
    end: End,
    bytes: Bytes,
}

impl Row {
    fn finish(&mut self) {
        let id = std::mem::take(&mut self.id);
        let moved = |n: &AtomicU64| n.load(Ordering::Relaxed);
        let (moved_in, moved_out) = (moved(&self.bytes.to_node), moved(&self.bytes.to_client));
        let now = crate::remote::epoch();
        if let Err(e) = session::finish(&self.st.conn(), &id, self.end, moved_in, moved_out, now) {
            axe_core::warn!("axe server: tunnel session {id}: {e:#}");
        }
    }
}

/// A client that left while its session was opening.
impl Drop for Row {
    fn drop(&mut self) {
        if !self.id.is_empty() {
            let mut row = Row {
                st: Arc::clone(&self.st),
                id: std::mem::take(&mut self.id),
                end: self.end,
                bytes: std::mem::take(&mut self.bytes),
            };
            tokio::task::spawn_blocking(move || row.finish());
        }
    }
}

/// A checked request for a session.
struct Dial {
    protocol: Protocol,
    /// The node's dispatcher id.
    node: String,
    /// `http://<host>:<port>` ([`tunnel::parse_target`]) of a TCP session.
    target: Option<String>,
    /// A shell's first size.
    size: (u16, u16),
    /// A shell gets a token of the owner's.
    owner: bool,
    /// The API key that opens it, or the token of the owner's shell it is
    /// opened in, and the word that that shell ended.
    token: i64,
    outer: Option<watch::Receiver<bool>>,
    accept: String,
}

type Refusal = (u16, String);

/// Checks the caller, what it asks for and the node it names.
fn check(st: &State, req: &Request) -> Result<Dial, super::Response> {
    if let Some(r) = protocol_gate(st.min_protocol, req) {
        return Err(r);
    }
    checked(st, req).map_err(|(status, why)| error(status, &why))
}

fn checked(st: &State, req: &Request) -> Result<Dial, Refusal> {
    let bad = |e: anyhow::Error| (400, format!("{e:#}"));
    let (protocol, perm) = match req.query("protocol") {
        Some("tcp") => (Protocol::Tcp, iam::TUNNEL_TCP),
        Some("shell") => (Protocol::Shell, iam::TUNNEL_SHELL),
        _ => return Err((400, "want ?protocol=tcp or ?protocol=shell".into())),
    };
    let owner = matches!(req.query("owner"), Some("1" | "true"));
    if owner && protocol != Protocol::Shell {
        return Err((400, "?owner=1 is for protocol=shell".into()));
    }
    // An owner API key only, on an open server too: a run token, a browser
    // session or no credential never opens one. The token of an owner's shell
    // opens what ends with that shell, and no other token.
    let (token, outer) = match &req.auth(st).cred {
        access::Cred::Token { t, .. } => {
            let kind = t.kind == iam::API_KEY || t.kind == iam::SHELL;
            let may = t.principal == iam::OWNER
                && kind
                && reading(|| iam::check(&st.conn(), &t.ctx(), perm, "*"))
                    .map_err(|e| (500, format!("checking access: {e:#}")))?;
            if !may {
                return Err((
                    403,
                    format!("{perm} needs an API key of the owner with no narrower role"),
                ));
            }
            if owner && t.kind != iam::API_KEY {
                return Err((
                    403,
                    "an --owner shell opens no other --owner shell: use an API key".into(),
                ));
            }
            let outer = (t.kind == iam::SHELL).then(|| st.owner_shells.ended(t.id));
            (t.id, outer)
        }
        access::Cred::Ops => return Err((403, format!("{perm} needs an API key of the owner"))),
        access::Cred::Open | access::Cred::None => {
            return Err((
                401,
                "a session on a node needs an API key of the owner (axe token create)".into(),
            ))
        }
    };
    let header = |name: &str| req.headers.get(name).map(String::as_str);
    let key = header("sec-websocket-key").filter(|_| {
        header("sec-websocket-version") == Some("13")
            && header("upgrade").is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
    });
    let Some(key) = key else {
        return Err((400, "want a WebSocket upgrade".into()));
    };
    let target = match (protocol, req.query("target")) {
        (Protocol::Tcp, Some(t)) => Some(tunnel::parse_target(t).map_err(bad)?),
        (Protocol::Tcp, None) => {
            return Err((
                400,
                "a tcp session needs ?target=<port> or <host>:<port>".into(),
            ))
        }
        _ => None,
    };
    let side = |name: &str, default: u16| match req.query(name) {
        None => Ok(default),
        Some(v) => v
            .parse::<u16>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| (400, format!("{name} is a number from 1 to 65535"))),
    };
    let size = (side("cols", 80)?, side("rows", 24)?);
    let node = pick(st, req.query("node"))?;
    // What the node said of itself when it registered.
    let known = st
        .node
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&node)
        .is_some_and(|n| n["tunnels"].is_object());
    if !known {
        return Err((
            501,
            format!("node {node} is too old for tcp and shell sessions: upgrade it"),
        ));
    }
    Ok(Dial {
        protocol,
        node,
        target,
        size,
        owner,
        token,
        outer,
        accept: tungstenite::handshake::derive_accept_key(key.as_bytes()),
    })
}

/// The node a session opens on: the one named, else the only one connected.
/// With several, never a guess.
fn pick(st: &State, named: Option<&str>) -> Result<String, Refusal> {
    if let Some(n) = named {
        let id = node_bind::parse(n).map_err(|e| (400, format!("{e:#}")))?;
        let id = node_bind::dispatcher_of(&id)
            .ok_or_else(|| (400, format!("{n} names no node: see axe node list")))?;
        if !node_link::is_connected(st, id) {
            let state = node_bind::state(&st.conn(), id)
                .map_err(|e| (500, format!("reading the node: {e:#}")))?;
            if state.is_none_or(|s| s == "removed") {
                return Err((400, format!("no node is called {id}: see axe node list")));
            }
            return Err((503, format!("node {id} is offline")));
        }
        return Ok(id.to_string());
    }
    let mut ids = node_link::connected(st);
    match ids.len() {
        0 => Err((503, "no node is connected".into())),
        1 => Ok(ids.remove(0)),
        _ => Err((
            400,
            format!("several nodes are connected, name one: {}", ids.join(", ")),
        )),
    }
}

/// Answers a dial: every check, a slot, the node's reverse stream and the
/// log's row, then `101` and the session as a task of its own.
pub(super) async fn serve(
    st: Arc<State>,
    req: http::Request<Incoming>,
    stop: watch::Receiver<bool>,
) -> axum::response::Response {
    let start = Instant::now();
    let (parts, body) = req.into_parts();
    let r = request_of(&parts);
    let mut req = http::Request::from_parts(parts, body);
    let route = crate::metrics::route(&r.path);
    // Before the key is looked up, so that no revocation is missed.
    let changes = Changes::new(&st);
    let gate = Arc::clone(&st);
    let (checked, cpu) =
        tokio::task::spawn_blocking(move || crate::metrics::with_thread_cpu(|| check(&gate, &r)))
            .await
            .unwrap_or_else(|_| (Err(error(500, "the session check failed")), 0.0));
    let opened = match checked {
        Ok(dial) => open(&st, dial)
            .await
            .map_err(|(status, why)| error(status, &why)),
        Err(resp) => Err(resp),
    };
    let (dial, node, slot, mut row, shell) = match opened {
        Ok(v) => v,
        Err(resp) => {
            st.metrics.observe("GET", route, resp.status, start, cpu);
            return buffered(move |w| write_response(w, &resp, None)).await;
        }
    };
    st.metrics.observe("GET", route, 101, start, cpu);
    if let Some(p) = req.extensions().get::<Peer>() {
        p.long_lived();
    }
    let held = req.extensions().get::<Held>().cloned();
    let accept = dial.accept.clone();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        row.end = match on.await {
            Ok(up) => {
                let client = WebSocketStream::from_raw_socket(
                    TokioIo::new(up),
                    Role::Server,
                    Some(session::socket_config()),
                )
                .await;
                run(&st, &dial, client, node, shell, &row.bytes, changes, stop).await
            }
            Err(_) => End::Closed,
        };
        let _ = tokio::task::spawn_blocking(move || row.finish()).await;
        drop((slot, held));
    });
    http::Response::builder()
        .status(101)
        .header(http::header::UPGRADE, "websocket")
        .header(http::header::CONNECTION, "Upgrade")
        .header(http::header::SEC_WEBSOCKET_ACCEPT, accept)
        .body(Body::empty())
        .expect("static response")
}

type Opened = (
    Dial,
    tunnel_proxy::NodeSocket,
    Slot,
    Row,
    Option<OwnerShell>,
);

/// A slot, the node's end and the session's row, in that order.
async fn open(st: &Arc<State>, dial: Dial) -> Result<Opened, Refusal> {
    let slot = tunnel_proxy::take_slot(&st.session_slots, &dial.node, PER_NODE, IN_ALL)
        .ok_or_else(|| {
            (
                503,
                format!("too many sessions: {PER_NODE} per node and {IN_ALL} in all"),
            )
        })?;
    let query = json!({"protocol": dial.protocol.as_str(), "target": dial.target});
    let node = match tunnel_proxy::ask(st, Some(&dial.node), query, true).await? {
        tunnel_proxy::Link::Ws(ws) => *ws,
        // `dial_back` refuses it for a session.
        tunnel_proxy::Link::Raw(_) => return Err((502, "the node opened no WebSocket".into())),
    };
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (protocol, token, owner) = (dial.protocol, dial.token, dial.owner);
    let on = node_bind::of_dispatcher(&dial.node);
    let log = Arc::clone(st);
    let (row, shell) = tokio::task::spawn_blocking(move || {
        let by = iam::By {
            token_id: Some(token),
            actor: iam::OWNER.into(),
        };
        let now = crate::remote::epoch();
        let minted = session::begin(&log.conn(), &id, protocol, &on, &by, owner, now)?;
        let row = Row {
            st: Arc::clone(&log),
            id,
            end: End::Closed,
            bytes: Bytes::default(),
        };
        let shell = minted.map(|(token, secret)| OwnerShell::new(&log, token, secret));
        anyhow::Ok((row, shell))
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    .map_err(|e| (500, format!("the session could not be logged: {e:#}")))?;
    Ok((dial, node, slot, row, shell))
}

/// The bytes a session moved each way.
#[derive(Default)]
struct Bytes {
    to_node: AtomicU64,
    to_client: AtomicU64,
}

/// Joins the two sockets until the session ends, then tells the client why
/// (unless an end just left) and closes both. `shell`'s token is refused from
/// the end on, before anyone is told.
#[allow(clippy::too_many_arguments)]
async fn run<C, N>(
    st: &Arc<State>,
    dial: &Dial,
    client: WebSocketStream<C>,
    node: WebSocketStream<N>,
    shell: Option<OwnerShell>,
    bytes: &Bytes,
    changes: Changes,
    mut stop: watch::Receiver<bool>,
) -> End
where
    C: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    N: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let idle = match dial.protocol {
        Protocol::Shell => st.cfg.tunnels.shell_idle_seconds,
        _ => st.cfg.tunnels.tcp_idle_seconds,
    };
    let act = Activity::new(Duration::from_secs(idle));
    let (mut client_tx, mut client_rx) = client.split();
    let (mut node_tx, mut node_rx) = node.split();
    let (from_client, from_node) = (Activity::new(LOST), Activity::new(LOST));
    let start = (dial.protocol == Protocol::Shell).then(|| {
        let (cols, rows) = dial.size;
        let token = shell.as_ref().map(|s| s.secret.as_str());
        json!({"type": "start", "cols": cols, "rows": rows, "token": token}).to_string()
    });
    let mut outer = dial.outer.clone();
    let end = {
        let moved = |n: u64, to_node: bool| {
            let (count, i, o) = if to_node {
                (&bytes.to_node, n, 0)
            } else {
                (&bytes.to_client, 0, n)
            };
            count.fetch_add(n, Ordering::Relaxed);
            st.metrics.tunnel_bytes(dial.protocol, i, o);
        };
        let up = async {
            if let Some(start) = start {
                if node_tx.send(Message::text(start)).await.is_err() {
                    return Left::To;
                }
            }
            pump(&mut client_rx, &mut node_tx, &act, &from_client, |n| {
                moved(n, true)
            })
            .await
        };
        let down = pump(&mut node_rx, &mut client_tx, &act, &from_node, |n| {
            moved(n, false)
        });
        let lost = async {
            loop {
                tokio::time::sleep(from_client.tick()).await;
                if from_client.expired() {
                    return End::Closed;
                }
                if from_node.expired() {
                    return End::NodeLost;
                }
            }
        };
        tokio::select! {
            left = up => match left {
                Left::From | Left::Lost => End::Closed,
                Left::To => End::NodeLost,
            },
            left = down => match left {
                Left::From => End::Finished,
                Left::Lost => End::NodeLost,
                Left::To => End::Closed,
            },
            end = watch(st, dial, &act, changes) => end,
            // A port's client may hold its connection for as long as it likes.
            end = lost, if dial.protocol == Protocol::Shell => end,
            _ = async {
                match &mut outer {
                    Some(ended) => stopped(ended).await,
                    None => std::future::pending().await,
                }
            } => End::KeyRevoked,
            _ = stopped(&mut stop) => End::ServerStopped,
        }
    };
    drop(shell);
    let goodbye = end
        .message()
        .map(|m| json!({"type": "error", "code": end.as_str(), "message": m}).to_string());
    tokio::join!(
        close(&mut client_tx, &mut client_rx, goodbye, end),
        close(&mut node_tx, &mut node_rx, None, end),
    );
    end
}

/// Which side ended a [`pump`].
enum Left {
    /// The sender closed.
    From,
    /// The sender's connection broke.
    Lost,
    /// The receiver is gone.
    To,
}

/// Passes `from`'s frames on to `to`, one at a time, and pings `to`. `heard`
/// says when `from` last sent anything.
async fn pump(
    from: &mut (impl Stream<Item = Result<Message, Error>> + Unpin),
    to: &mut (impl Sink<Message, Error = Error> + Unpin),
    act: &Activity,
    heard: &Activity,
    moved: impl Fn(u64),
) -> Left {
    let mut ping = tokio::time::Instant::now() + PING;
    loop {
        // A side that never pauses would else hold the pings back.
        let next = match tokio::time::Instant::now() < ping {
            true => tokio::time::timeout_at(ping, from.next()).await.ok(),
            false => None,
        };
        let message = match next {
            Some(Some(Ok(m))) => {
                heard.touch();
                m
            }
            Some(Some(Err(_)) | None) => return Left::Lost,
            None => {
                ping = tokio::time::Instant::now() + PING;
                Message::Ping(Default::default())
            }
        };
        let bytes = match &message {
            Message::Binary(b) => b.len() as u64,
            Message::Close(_) => return Left::From,
            Message::Text(_) | Message::Ping(_) => 0,
            _ => continue,
        };
        let pinging = matches!(message, Message::Ping(_));
        if to.send(message).await.is_err() {
            return Left::To;
        }
        if !pinging {
            act.touch();
            moved(bytes);
        }
    }
}

/// Sends the last frames and waits, briefly, for the other side's close: a
/// socket dropped with unread bytes would be reset, and the frames lost.
async fn close(
    tx: &mut (impl Sink<Message, Error = Error> + Unpin),
    rx: &mut (impl Stream<Item = Result<Message, Error>> + Unpin),
    goodbye: Option<String>,
    end: End,
) {
    let (code, wait) = match end {
        End::Closed | End::Finished => (CloseCode::Normal, DRAIN),
        End::KeyRevoked => (CloseCode::Policy, CLOSE_WAIT),
        _ => (CloseCode::Away, CLOSE_WAIT),
    };
    let _ = tokio::time::timeout(wait, async {
        if let Some(text) = goodbye {
            tx.send(Message::text(text)).await?;
        }
        let frame = CloseFrame {
            code,
            reason: end.as_str().into(),
        };
        tx.send(Message::Close(Some(frame))).await?;
        while let Some(Ok(_)) = rx.next().await {}
        Ok::<_, Error>(())
    })
    .await;
}

/// The committed changes that may end a session: an unclassified write (a
/// revoked key) or the node list's.
struct Changes {
    rx: watch::Receiver<u64>,
    seen: u64,
}

impl Changes {
    fn new(st: &State) -> Changes {
        let mut rx = st.changes.subscribe();
        let seen = *rx.borrow_and_update();
        Changes { rx, seen }
    }

    async fn next(&mut self, st: &State) {
        while self.rx.changed().await.is_ok() {
            let now = *self.rx.borrow_and_update();
            let topics = st.changes.topics_since(self.seen).wire_names();
            self.seen = now;
            if topics.iter().any(|t| t == "*" || t == "node") {
                return;
            }
        }
        // The server is stopping: `run` sees that itself.
        std::future::pending().await
    }
}

/// Returns once the session idled out, its node is gone or its key is.
async fn watch(st: &Arc<State>, dial: &Dial, act: &Activity, mut changes: Changes) -> End {
    let mut gone: Option<Instant> = None;
    // Due at once: the key may have gone while the node dialled back.
    let mut due = Instant::now();
    loop {
        if act.expired() {
            return End::Idle;
        }
        if node_link::is_connected(st, &dial.node) {
            gone = None;
        } else if gone.get_or_insert_with(Instant::now).elapsed() >= NODE_GRACE {
            return End::NodeLost;
        }
        if due <= Instant::now() {
            due = Instant::now() + RECHECK;
            let (gate, token, node) = (Arc::clone(st), dial.token, dial.node.clone());
            let refused = tokio::task::spawn_blocking(move || {
                let now = crate::remote::epoch();
                reading(|| session::refused(&gate.conn(), token, &node, now))
            })
            .await;
            match refused {
                Ok(Ok(None)) => {}
                Ok(Ok(Some(end))) => return end,
                // It cannot say: asked again soon.
                _ => due = Instant::now() + Duration::from_secs(1),
            }
        }
        tokio::select! {
            _ = changes.next(st) => due = Instant::now(),
            _ = tokio::time::sleep(act.tick().min(Duration::from_secs(1))) => {}
        }
    }
}
