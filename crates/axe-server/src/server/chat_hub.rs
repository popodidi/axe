//! The chat hub and its WebSocket endpoint on tokio (store doc
//! harvis/docs/decisions/axe-tokio-server.md §2.4, P6).
//!
//! [`ChatHub`] maps a topic to a `tokio::sync::broadcast` of deltas (one
//! JSON text frame each). The server publishes after a write commits; a
//! topic exists while it has subscribers and goes away with the last one.
//! The broadcast ring is each client's send queue: it holds the last
//! [`QUEUE`] deltas of the topic, shared by its clients, so a client that
//! falls further behind than that (a slow phone) is closed with
//! [`RESYNC`] and reloads over the API, and no client ever grows the
//! server's memory.
//!
//! `GET /api/chat/ws?topic=<topic>` ([`serve`]) upgrades on the portal
//! with the same access as `GET /api/stream`. The one topic today is
//! `changes`: `{"seq":N}` on every committed change (the event stream's
//! counter), first the current one. `axe_chat` adds its chat topics, with
//! their own membership checks and catch-up, on this hub. A session pings
//! every [`PING`] and closes after [`IDLE`] without a frame from the
//! client; it runs as a task with no thread and a small read buffer.
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use futures_util::{FutureExt, SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{broadcast, watch};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::{self, Message, Utf8Bytes};
use tokio_tungstenite::WebSocketStream;

use crate::hosts::HostKind;

use super::ingress::{buffered, request_of, stopped, Held};
use super::{access, error, protocol_gate, write_response, Request, State};

/// Deltas a client may fall behind its topic before it is closed with
/// [`RESYNC`].
pub(super) const QUEUE: usize = 256;
/// The close code of a client that fell behind: reload, then reconnect.
pub(super) const RESYNC: u16 = 4000;
/// The topic of committed changes (`{"seq":N}`).
pub(super) const CHANGES: &str = "changes";
/// A session pings this often.
const PING: Duration = Duration::from_secs(30);
/// A session closes after this long without a frame from its client.
const IDLE: Duration = Duration::from_secs(600);
/// How long a closing session waits for its close frame to leave.
const CLOSE_WAIT: Duration = Duration::from_secs(5);
/// How often a blocked send checks whether its client fell behind.
const LAG_CHECK: Duration = Duration::from_millis(100);

/// One delta: a JSON text frame, shared by every client of its topic.
pub(super) type Delta = Utf8Bytes;

/// Topics and their subscribers.
pub(super) struct ChatHub {
    topics: Mutex<HashMap<String, broadcast::Sender<Delta>>>,
    queue: usize,
    resyncs: AtomicU64,
}

impl Default for ChatHub {
    fn default() -> Self {
        ChatHub::new(QUEUE)
    }
}

impl ChatHub {
    pub(super) fn new(queue: usize) -> ChatHub {
        ChatHub {
            topics: Mutex::new(HashMap::new()),
            queue,
            resyncs: AtomicU64::new(0),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, broadcast::Sender<Delta>>> {
        self.topics.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Sends `delta` to `topic`'s subscribers; how many there were (0: no
    /// one listens, and the delta is dropped).
    pub(super) fn publish(&self, topic: &str, delta: Delta) -> usize {
        let Some(tx) = self.lock().get(topic).cloned() else {
            return 0;
        };
        tx.send(delta).unwrap_or(0)
    }

    /// A new subscriber of `topic`: it gets what is published from now on.
    pub(super) fn subscribe(self: &Arc<Self>, topic: &str) -> Subscription {
        let rx = self
            .lock()
            .entry(topic.to_string())
            .or_insert_with(|| broadcast::channel(self.queue).0)
            .subscribe();
        Subscription {
            hub: Arc::clone(self),
            topic: topic.to_string(),
            rx: Some(rx),
        }
    }

    /// Topics with subscribers.
    pub(super) fn topics(&self) -> usize {
        self.lock().len()
    }

    /// Subscribers of every topic.
    pub(super) fn clients(&self) -> usize {
        self.lock().values().map(|t| t.receiver_count()).sum()
    }

    /// `axe_chat_*` for `/metrics`.
    pub(super) fn render(&self) -> String {
        format!(
            "# HELP axe_chat_clients Open chat WebSocket subscriptions.\n# TYPE axe_chat_clients gauge\naxe_chat_clients {}\n# HELP axe_chat_topics Chat topics with subscribers.\n# TYPE axe_chat_topics gauge\naxe_chat_topics {}\n# HELP axe_chat_resyncs_total Chat clients closed for falling behind their topic (close code 4000).\n# TYPE axe_chat_resyncs_total counter\naxe_chat_resyncs_total {}\n",
            self.clients(),
            self.topics(),
            self.resyncs.load(Ordering::Relaxed)
        )
    }
}

/// What a subscriber gets next.
#[derive(Debug, PartialEq)]
pub(super) enum Next {
    Delta(Delta),
    /// It fell more than the queue behind: deltas were lost.
    Resync,
}

/// One client's place in a topic; dropping it unsubscribes, and the last
/// one out removes the topic.
pub(super) struct Subscription {
    hub: Arc<ChatHub>,
    topic: String,
    rx: Option<broadcast::Receiver<Delta>>,
}

impl Subscription {
    /// The next delta. A subscription never sees its topic close: the hub
    /// keeps the sender while anyone subscribes.
    pub(super) async fn next(&mut self) -> Next {
        let rx = self.rx.as_mut().expect("live subscription");
        match rx.recv().await {
            Ok(d) => Next::Delta(d),
            Err(_) => Next::Resync,
        }
    }

    /// Whether it has fallen more than the queue behind (checked while a
    /// send to the client is stuck).
    fn lagging(&self) -> bool {
        self.rx.as_ref().is_some_and(|rx| rx.len() > self.hub.queue)
    }

    /// Counts a resync close.
    fn resynced(&self) {
        self.hub.resyncs.fetch_add(1, Ordering::Relaxed);
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        // The receiver goes first, so the count below no longer has it;
        // subscribe() takes the same lock, so none joins in between.
        drop(self.rx.take());
        let mut topics = self.hub.lock();
        if topics
            .get(&self.topic)
            .is_some_and(|t| t.receiver_count() == 0)
        {
            topics.remove(&self.topic);
        }
    }
}

/// Whether `req` is for the chat endpoint: `GET /api/chat/ws` on the
/// portal (other hosts answer the path 404 in [`super::serve`]).
pub(super) fn is_chat(st: &State, req: &http::Request<Incoming>) -> bool {
    let kind = st.hosts.as_ref().map(|h| {
        h.classify(
            req.headers()
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok()),
        )
    });
    matches!(kind, None | Some(HostKind::Portal))
        && req.method() == http::Method::GET
        && req.uri().path() == "/api/chat/ws"
}

/// The session's socket settings: a small read buffer (clients send
/// little: pongs and the close), frames written as they come, and at most
/// one frame of backlog beyond what the socket took.
fn socket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .read_buffer_size(256)
        .write_buffer_size(0)
        .max_write_buffer_size(4 * 1024 * 1024)
        .max_message_size(Some(64 * 1024))
        .max_frame_size(Some(64 * 1024))
}

/// Checks the client (as `GET /api/stream`, plus `Origin` for a browser),
/// subscribes it to its topic, then answers `101` and runs the session on
/// the upgraded connection, which keeps its slot.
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
    // A token lookup reads the database: on the blocking pool.
    let gate = Arc::clone(&st);
    let checked = tokio::task::spawn_blocking(move || check(&gate, &r))
        .await
        .unwrap_or_else(|e| Err(error(500, &format!("the chat check failed: {e}"))));
    let (topic, accept) = match checked {
        Ok(v) => v,
        Err(resp) => {
            st.metrics.observe("GET", route, resp.status, start);
            return buffered(move |w| write_response(w, &resp, None)).await;
        }
    };
    // Subscribed before the 101, so nothing published after it is missed.
    let sub = st.changes.hub.subscribe(&topic);
    let first = Utf8Bytes::from(format!("{{\"seq\":{}}}", st.changes.current()));
    st.metrics.observe("GET", route, 101, start);
    let held = req.extensions().get::<Held>().cloned();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(up) = on.await else { return };
        let ws =
            WebSocketStream::from_raw_socket(TokioIo::new(up), Role::Server, Some(socket_config()))
                .await;
        session(ws, sub, Some(first), stop, Limits::default()).await;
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

/// The client's credential, protocol level, `Origin`, topic and handshake
/// headers, in that order: its topic and `Sec-WebSocket-Accept`.
fn check(st: &State, req: &Request) -> std::result::Result<(String, String), super::Response> {
    match super::gate(st, req) {
        access::Gate::Ok => {}
        access::Gate::Forbidden(d) => return Err(access::denied(st, req, &d)),
        access::Gate::Unauthorized => return Err(error(401, "unauthorized")),
    }
    if let Some(resp) = protocol_gate(st.min_protocol, req) {
        return Err(resp);
    }
    // A browser sends `Origin` on every WebSocket and no CORS applies to
    // one: a page of another site must not ride the session cookie.
    if let Some(origin) = req.headers.get("origin") {
        if !super::same_origin(st, req) && !st.cfg.server.cors_origins.contains(origin) {
            return Err(error(403, "cross-origin websocket refused"));
        }
    }
    let topic = req.query("topic").unwrap_or_default();
    if topic != CHANGES {
        return Err(error(404, &format!("unknown chat topic {topic:?}")));
    }
    let key = req.headers.get("sec-websocket-key");
    let upgrade = req
        .headers
        .get("upgrade")
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    match key {
        Some(key)
            if upgrade
                && req.headers.get("sec-websocket-version").map(String::as_str) == Some("13") =>
        {
            Ok((
                topic.to_string(),
                tungstenite::handshake::derive_accept_key(key.as_bytes()),
            ))
        }
        _ => Err(error(400, "invalid websocket upgrade")),
    }
}

/// A session's timers (shorter in tests).
#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub(super) ping: Duration,
    pub(super) idle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            ping: PING,
            idle: IDLE,
        }
    }
}

/// Why a session ended.
#[derive(Debug, PartialEq)]
pub(super) enum End {
    /// The client closed or the connection failed.
    Client,
    /// The client fell behind: closed with [`RESYNC`].
    Resync,
    /// No frame from the client for [`Limits::idle`].
    Idle,
    /// The server stops.
    Stopped,
}

/// One client: sends `first`, then every delta of its topic, and pings,
/// until the client closes, falls behind, goes idle or the server stops.
pub(super) async fn session<S>(
    mut ws: WebSocketStream<S>,
    mut sub: Subscription,
    first: Option<Delta>,
    mut stop: watch::Receiver<bool>,
    limits: Limits,
) -> End
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if let Some(first) = first {
        if !matches!(deliver(&mut ws, &sub, first).await, Sent::Ok) {
            return End::Client;
        }
    }
    let mut heard = tokio::time::Instant::now();
    let mut ping = tokio::time::interval_at(heard + limits.ping, limits.ping);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (end, code, reason) = loop {
        tokio::select! {
            _ = stopped(&mut stop) => break (End::Stopped, CloseCode::Away, "server stopping"),
            next = sub.next() => {
                let sent = match next {
                    Next::Delta(d) => deliver(&mut ws, &sub, d).await,
                    Next::Resync => Sent::Behind,
                };
                match sent {
                    Sent::Ok => {}
                    Sent::Failed => return End::Client,
                    Sent::Behind => {
                        sub.resynced();
                        break (End::Resync, CloseCode::Library(RESYNC), "resync");
                    }
                }
            }
            msg = ws.next() => match msg {
                // Pings are answered by the socket itself; anything else
                // the client sends only shows it is there.
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                    drop(sub);
                    // Answers a close (queued by the socket) before leaving.
                    let _ = tokio::time::timeout(CLOSE_WAIT, ws.flush()).await;
                    return End::Client;
                }
                Some(Ok(_)) => heard = tokio::time::Instant::now(),
            },
            _ = ping.tick() => {
                if heard.elapsed() >= limits.idle {
                    break (End::Idle, CloseCode::Away, "idle");
                }
                let sent = tokio::time::timeout(
                    CLOSE_WAIT,
                    ws.send(Message::Ping(Default::default())),
                ).await;
                if !matches!(sent, Ok(Ok(()))) {
                    return End::Client;
                }
            }
        }
    };
    // Out of the topic before the close frame waits on the client.
    drop(sub);
    let frame = CloseFrame {
        code,
        reason: reason.into(),
    };
    // After what is already queued, so a client that reads on gets it.
    let _ = tokio::time::timeout(CLOSE_WAIT, ws.close(Some(frame))).await;
    end
}

enum Sent {
    Ok,
    Failed,
    /// The client fell behind while the send waited on it.
    Behind,
}

/// Sends one delta. A client that stops reading leaves the send waiting on
/// the socket; once it is more than the queue behind, the wait ends.
async fn deliver<S>(ws: &mut WebSocketStream<S>, sub: &Subscription, d: Delta) -> Sent
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let send = ws.send(Message::Text(d));
    tokio::pin!(send);
    // Usually the socket takes it at once: no timer then.
    if let Some(sent) = (&mut send).now_or_never() {
        return if sent.is_ok() { Sent::Ok } else { Sent::Failed };
    }
    let mut check = tokio::time::interval(LAG_CHECK);
    loop {
        tokio::select! {
            sent = &mut send => return if sent.is_ok() { Sent::Ok } else { Sent::Failed },
            _ = check.tick() => if sub.lagging() {
                return Sent::Behind;
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(s: &str) -> Delta {
        Utf8Bytes::from(s.to_string())
    }

    #[tokio::test]
    async fn a_delta_reaches_every_subscriber_of_its_topic_only() {
        let hub = Arc::new(ChatHub::new(8));
        let mut a = hub.subscribe("t1");
        let mut b = hub.subscribe("t1");
        let other = hub.subscribe("t2");
        assert_eq!(hub.publish("t1", delta("x")), 2);
        assert_eq!(hub.publish("none", delta("y")), 0);
        assert_eq!(a.next().await, Next::Delta(delta("x")));
        assert_eq!(b.next().await, Next::Delta(delta("x")));
        assert!(other.rx.as_ref().unwrap().is_empty());
        assert_eq!((hub.topics(), hub.clients()), (2, 3));
    }

    #[tokio::test]
    async fn the_last_subscriber_out_removes_the_topic() {
        let hub = Arc::new(ChatHub::new(8));
        let a = hub.subscribe("t");
        let b = hub.subscribe("t");
        drop(a);
        assert_eq!((hub.topics(), hub.clients()), (1, 1));
        drop(b);
        assert_eq!((hub.topics(), hub.clients()), (0, 0));
        assert_eq!(hub.publish("t", delta("x")), 0);
    }

    #[tokio::test]
    async fn a_subscriber_more_than_the_queue_behind_must_resync() {
        let hub = Arc::new(ChatHub::new(4));
        let mut slow = hub.subscribe("t");
        for i in 0..4 {
            hub.publish("t", delta(&i.to_string()));
        }
        assert!(!slow.lagging());
        hub.publish("t", delta("4"));
        assert!(slow.lagging());
        assert_eq!(slow.next().await, Next::Resync);
    }

    /// A server session over an in-memory pipe, and its client.
    async fn pair(
        hub: &Arc<ChatHub>,
        pipe: usize,
        limits: Limits,
    ) -> (
        tokio::task::JoinHandle<End>,
        WebSocketStream<tokio::io::DuplexStream>,
        watch::Sender<bool>,
    ) {
        let (server, client) = tokio::io::duplex(pipe);
        let sub = hub.subscribe("t");
        let (stop_tx, stop) = watch::channel(false);
        let ws =
            WebSocketStream::from_raw_socket(server, Role::Server, Some(socket_config())).await;
        let task = tokio::spawn(session(ws, sub, Some(delta("first")), stop, limits));
        let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        (task, client, stop_tx)
    }

    async fn text(c: &mut WebSocketStream<tokio::io::DuplexStream>) -> String {
        loop {
            match c.next().await.unwrap().unwrap() {
                Message::Text(t) => return t.to_string(),
                Message::Ping(_) | Message::Pong(_) => {}
                m => panic!("unexpected {m:?}"),
            }
        }
    }

    #[tokio::test]
    async fn a_session_sends_the_first_frame_then_each_delta_and_cleans_up_on_close() {
        let hub = Arc::new(ChatHub::new(QUEUE));
        let (task, mut c, _stop) = pair(&hub, 64 * 1024, Limits::default()).await;
        assert_eq!(text(&mut c).await, "first");
        hub.publish("t", delta("one"));
        hub.publish("t", delta("two"));
        assert_eq!(text(&mut c).await, "one");
        assert_eq!(text(&mut c).await, "two");
        c.close(None).await.unwrap();
        assert_eq!(task.await.unwrap(), End::Client);
        assert_eq!((hub.topics(), hub.clients()), (0, 0));
    }

    #[tokio::test]
    async fn a_client_that_stops_reading_is_closed_with_resync_and_holds_nothing() {
        let hub = Arc::new(ChatHub::new(QUEUE));
        // A 4 KiB pipe: the client's "socket" fills after a few frames.
        let (task, mut c, _stop) = pair(&hub, 4 * 1024, Limits::default()).await;
        let mut fast = hub.subscribe("t");
        let big = "x".repeat(1024);
        for _ in 0..QUEUE * 4 {
            hub.publish("t", delta(&big));
            // The fast subscriber keeps up.
            assert!(matches!(fast.next().await, Next::Delta(_)));
        }
        // Out of the topic (only the fast subscriber is left) while its
        // client still reads nothing.
        let t = std::time::Instant::now();
        while hub.clients() != 1 {
            assert!(
                t.elapsed() < Duration::from_secs(5),
                "the slow client stays subscribed"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(hub.resyncs.load(Ordering::Relaxed), 1);
        // The client reads what was queued, then the resync close.
        let code = loop {
            match c.next().await {
                Some(Ok(Message::Close(f))) => break f.map(|f| u16::from(f.code)),
                Some(Ok(_)) => {}
                other => panic!("no close frame: {other:?}"),
            }
        };
        assert_eq!(code, Some(RESYNC));
        assert_eq!(task.await.unwrap(), End::Resync);
    }

    #[tokio::test]
    async fn a_silent_client_is_pinged_then_closed_when_idle() {
        let hub = Arc::new(ChatHub::new(QUEUE));
        let limits = Limits {
            ping: Duration::from_millis(50),
            idle: Duration::from_millis(300),
        };
        let (server, client) = tokio::io::duplex(64 * 1024);
        let sub = hub.subscribe("t");
        let (_stop_tx, stop) = watch::channel(false);
        let ws =
            WebSocketStream::from_raw_socket(server, Role::Server, Some(socket_config())).await;
        let task = tokio::spawn(session(ws, sub, None, stop, limits));
        // A raw reader: sees frames without answering pings.
        let mut raw = client;
        let mut seen = Vec::new();
        let end = tokio::time::timeout(Duration::from_secs(5), async {
            let mut buf = [0u8; 256];
            loop {
                let n = tokio::io::AsyncReadExt::read(&mut raw, &mut buf)
                    .await
                    .unwrap();
                if n == 0 {
                    break;
                }
                seen.extend_from_slice(&buf[..n]);
                if task.is_finished() {
                    break;
                }
            }
            task.await.unwrap()
        })
        .await
        .unwrap();
        assert_eq!(end, End::Idle);
        // A ping frame (opcode 0x9) went out before the close (0x8).
        assert!(seen.contains(&0x89), "{seen:?}");
        assert!(seen.contains(&0x88), "{seen:?}");
        assert_eq!(hub.clients(), 0);
    }

    #[tokio::test]
    async fn a_client_that_answers_pings_stays_past_the_idle_time() {
        let hub = Arc::new(ChatHub::new(QUEUE));
        let limits = Limits {
            ping: Duration::from_millis(50),
            idle: Duration::from_millis(200),
        };
        let (task, mut c, stop) = pair(&hub, 64 * 1024, limits).await;
        assert_eq!(text(&mut c).await, "first");
        // Reading lets the client answer each ping with a pong.
        let deadline = tokio::time::Instant::now() + Duration::from_millis(600);
        while tokio::time::Instant::now() < deadline {
            let _ = tokio::time::timeout(Duration::from_millis(50), c.next()).await;
        }
        assert!(!task.is_finished(), "closed while the client answered");
        stop.send(true).unwrap();
        assert_eq!(task.await.unwrap(), End::Stopped);
    }
}
