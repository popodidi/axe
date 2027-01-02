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
//! `GET /api/chat/ws` ([`serve`]) upgrades on the portal. Two kinds of
//! topic:
//!
//! - `?topic=changes`, with the same access as `GET /api/stream`:
//!   `{"seq":N,"topics":[...]}` on every committed change (the event stream's
//!   counter and changed topics), first the current cursor with `"topics":[]`.
//! - no topic, `?after=<msg_id>` optional (protocol 2, store doc
//!   harvis/docs/decisions/axe-desktop-app.md §3.2.1): one user-scoped
//!   stream of every chat the caller (the owner, or a bot) sees. First
//!   `{"type":"hello","protocol":N,"capabilities":[...],...}`, then
//!   `{"type":"message","chat_id":C,...}` for each visible message after
//!   `<msg_id>` (none: from now on), then `{"type":"ready","last":N}`, then
//!   live frames, each naming its `chat_id`: new messages, edits and
//!   deletes, read cursors, context states, chat changes (`chat_removed`
//!   when the caller stops seeing one) and new threads. Passing `?topics=1`
//!   (requiring the same `stats.read` access as `GET /api/stream`) also
//!   multiplexes `{"type":"topics_changed","seq":N,"topics":[...]}` frames
//!   onto the same socket without affecting clients that do not opt in. The owner's stream
//!   also carries its notifications (store doc
//!   harvis/docs/decisions/axe-desktop-notifications-design.md §4):
//!   `hello` names the log's cursor (`notifications`: `last`, `read_seq`,
//!   `unread`); `?after_notif=<id>` replays the unread ones after that id
//!   (`"replay":true`) after `ready`; then `{"type":"notification",...}`
//!   for each new one and `{"type":"notification_read","ids":[...],
//!   "read_seq":N}` when any is read on any surface. [`HubSink`]
//!   publishes each committed `messaging` event to one topic ([`CHATS`]);
//!   each session filters it for its caller and reads messages from the
//!   read-only connections after its cursor (`messaging::Feed`), so a
//!   client sees each message once, in id order, with no gaps. One that
//!   falls behind is closed with [`RESYNC`] and reconnects with `after=`
//!   its last id; one whose credential stops working (checked every
//!   [`PING`]) is closed with [`GONE`].
//!
//! A user stream opened with `?rc=1` by the owner's credential is also a
//! remote-control client (capability `rc`, [`super::rc_hub`]): after
//! `hello` it registers with `rc_hello`, the server sends it `rc_req`
//! frames and it answers each with `rc_res`. Its frames may be up to
//! [`RC_FRAME`]; it leaves the client list when the session ends.
//!
//! A session pings every [`PING`] and closes after [`IDLE`] without a frame
//! from the client; it runs as a task with no thread and a small read
//! buffer.
use axe_core::telemetry::names::StreamKind;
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
use crate::messaging;

use super::ingress::{buffered, request_of, stopped, Held};
use super::rc_hub::{self, RcHub};
use super::{access, chat_api, error, protocol_gate, reading, write_response, Request, State};

/// Deltas a client may fall behind its topic before it is closed with
/// [`RESYNC`].
pub(super) const QUEUE: usize = 256;
/// The close code of a client that fell behind: reload, then reconnect.
pub(super) const RESYNC: u16 = 4000;
/// The close code of a chat client whose credential no longer works.
pub(super) const GONE: u16 = 4004;
/// The topic of committed changes (`{"seq":N,"topics":[...]}`).
pub(super) const CHANGES: &str = "changes";
/// The topic of every chat event (`CoreEvent`), which each user stream
/// filters for its caller.
pub(super) const CHATS: &str = "chats";
/// The delta on [`CHATS`] that tells the owner's streams the notification
/// log moved (`Signal::nudge_notifications`): each looks for its frames.
pub(super) const NOTIFICATIONS: &str = "{\"type\":\"notifications\"}";

/// The [`messaging::EventSink`] of the server: each committed chat event
/// to [`CHATS`], as JSON (`CoreEvent`). Writers emit while they hold the
/// one write connection, so the topic gets events in commit order.
#[derive(Clone)]
pub(super) struct HubSink(pub(super) Arc<ChatHub>);

impl messaging::EventSink for HubSink {
    fn emit(&self, ev: messaging::CoreEvent) {
        if ev.chat().is_none() {
            return;
        }
        if let Ok(json) = serde_json::to_string(&ev) {
            self.0.publish(CHATS, json.into());
        }
    }
}
/// The largest frame a client sends (pongs, the close).
const FRAME: usize = 64 * 1024;
/// The largest frame of a remote-control client (`rc_res` bodies).
pub(super) const RC_FRAME: usize = 1024 * 1024;
/// The client kind an rc session registers as.
const RC_KIND: &str = "axe_desktop_app";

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
fn socket_config(rc: bool) -> WebSocketConfig {
    let max = if rc { RC_FRAME } else { FRAME };
    WebSocketConfig::default()
        .read_buffer_size(256)
        .write_buffer_size(0)
        .max_write_buffer_size(4 * 1024 * 1024)
        .max_message_size(Some(max))
        .max_frame_size(Some(max))
}

/// A session's remote-control side: its registration in the hub and the
/// requests to send it. Dropping it (the session ended) unregisters it.
pub(super) struct RcLink {
    hub: Arc<RcHub>,
    conn: u64,
    tx: tokio::sync::mpsc::Sender<Delta>,
    rx: tokio::sync::mpsc::Receiver<Delta>,
}

impl RcLink {
    pub(super) fn new(hub: Arc<RcHub>) -> RcLink {
        let (tx, rx) = tokio::sync::mpsc::channel(rc_hub::OUTBOUND_CAP);
        let conn = hub.connection();
        RcLink { hub, conn, tx, rx }
    }

    /// A frame from the client: `rc_hello` registers it, `rc_res` answers
    /// a request; anything else only shows it is there. A refused hello
    /// gets an `rc_error` frame back.
    fn on_frame(&self, text: &str) -> Option<Delta> {
        let v: serde_json::Value = serde_json::from_str(text).ok()?;
        match v["type"].as_str()? {
            "rc_hello" => match self.hub.register(self.conn, &v, RC_KIND, self.tx.clone()) {
                Ok(c) => {
                    axe_core::info!(
                        "axe server: rc client {} ({}) connected",
                        c.name,
                        c.client_id
                    );
                    None
                }
                Err(e) => Some(Utf8Bytes::from(
                    serde_json::json!({"type": "rc_error", "error": e}).to_string(),
                )),
            },
            "rc_res" => {
                self.hub.answer(self.conn, v);
                None
            }
            "rc_claim" => self
                .hub
                .claim(self.conn, &v)
                .map(|r| Utf8Bytes::from(r.to_string())),
            "rc_event" => {
                self.hub.emit(self.conn, v);
                None
            }
            _ => None,
        }
    }
}

impl Drop for RcLink {
    fn drop(&mut self) {
        self.hub.unregister(self.conn);
    }
}

/// The next request for an rc session's client; never for any other.
async fn next_rc(rc: &mut Option<RcLink>) -> Option<Delta> {
    match rc {
        Some(l) => l.rx.recv().await,
        None => std::future::pending().await,
    }
}

/// Optional multiplexed topic-change feed (`?topics=1`) on a user chat
/// WebSocket: awaits the server's `watch` counter and emits coalesced
/// `{"type":"topics_changed","seq":N,"topics":[...]}` frames without adding
/// a second `ChatHub` subscription or disconnecting slow readers.
pub(super) struct TopicsFeed {
    st: Arc<State>,
    rx: watch::Receiver<u64>,
    seen: u64,
    /// `?node_samples=1`: the client knows the `node_samples` topic. For one
    /// that does not, a sample is a `node` change, as it was before.
    node_samples: bool,
}

impl TopicsFeed {
    /// Subscribes to the change signal and captures the initial `(seq, topic_seqs)`
    /// snapshot atomically after subscribing so no topic change between `hello`
    /// and the first live `topics_changed` frame can be missed.
    fn new(
        st: Arc<State>,
        node_samples: bool,
    ) -> (TopicsFeed, u64, std::collections::BTreeMap<String, u64>) {
        let mut rx = st.changes.subscribe();
        let _ = *rx.borrow_and_update();
        let (seq, map) = st.changes.snapshot(node_samples);
        (
            TopicsFeed {
                st,
                rx,
                seen: seq,
                node_samples,
            },
            seq,
            map,
        )
    }

    async fn next(&mut self) -> Option<Delta> {
        loop {
            self.rx.changed().await.ok()?;
            let seq = *self.rx.borrow_and_update();
            if seq == self.seen {
                continue;
            }
            let mut topics = self.st.changes.topics_since(self.seen);
            if !self.node_samples {
                topics = topics.samples_as_node();
            }
            let wire = topics.wire_names();
            self.seen = seq;
            let frame = serde_json::json!({
                "type": "topics_changed",
                "seq": seq,
                "topics": wire,
            })
            .to_string();
            return Some(Utf8Bytes::from(frame));
        }
    }
}

/// The next `topics_changed` frame for a `?topics=1` user stream; never for
/// any other.
async fn next_topics(feed: &mut Option<TopicsFeed>) -> Option<Delta> {
    match feed {
        Some(f) => f.next().await,
        None => std::future::pending().await,
    }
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
    let (checked, mut cpu) = tokio::task::spawn_blocking(move || {
        crate::metrics::with_thread_cpu(|| {
            check(&gate, &r).map(|v| (v, access::stream_stop(&gate, &r, stop)))
        })
    })
    .await
    .unwrap_or_else(|e| {
        let resp = error(500, &format!("the chat check failed: {e}"));
        (Err(resp), 0.0)
    });
    let ((topic, accept), stop) = match checked {
        Ok(v) => v,
        Err(resp) => {
            st.metrics.observe("GET", route, resp.status, start, cpu);
            return buffered(move |w| write_response(w, &resp, None)).await;
        }
    };
    let rc = matches!(topic, Topic::User { rc: true, .. });
    // Subscribed before the 101 (and before a chat's catch-up read), so
    // nothing published after it is missed.
    let (sub, first, follow, topics_feed) = match topic {
        Topic::Changes => (
            st.changes.hub.subscribe(CHANGES),
            Some(Utf8Bytes::from(format!(
                "{{\"seq\":{},\"topics\":[]}}",
                st.changes.current()
            ))),
            None,
            None,
        ),
        Topic::User {
            who,
            after,
            max_missed,
            after_notif,
            gate,
            topics,
            node_samples,
            ..
        } => {
            let sub = st.changes.hub.subscribe(CHATS);
            let (topics_feed, topic_snapshot) = if topics {
                let (feed, seq, map) = TopicsFeed::new(Arc::clone(&st), node_samples);
                (Some(feed), Some((seq, map)))
            } else {
                (None, None)
            };
            let reader = Arc::clone(&st);
            let started = tokio::task::spawn_blocking(move || {
                crate::metrics::with_thread_cpu(|| {
                    reading(|| {
                        let conn = reader.conn();
                        let f = messaging::Feed::start_bounded(&conn, &who, after, max_missed)?;
                        let n = Notifs::start(&conn, &who, after_notif)?;
                        Ok::<_, anyhow::Error>((f, n))
                    })
                })
            })
            .await;
            let started = started.map(|(f, used)| {
                cpu += used;
                f
            });
            match started {
                Ok(Ok((f, n))) => {
                    let hello = hello(&st, &f, n.as_ref(), topic_snapshot.as_ref());
                    (
                        sub,
                        Some(hello),
                        Some(Follower::new(Arc::clone(&st), f, n, *gate, topics)),
                        topics_feed,
                    )
                }
                Ok(Err(e)) => {
                    let resp = super::error_response(&e);
                    st.metrics.observe("GET", route, resp.status, start, cpu);
                    return buffered(move |w| write_response(w, &resp, None)).await;
                }
                Err(e) => {
                    let resp = error(500, &format!("the chat stream failed: {e}"));
                    st.metrics.observe("GET", route, resp.status, start, cpu);
                    return buffered(move |w| write_response(w, &resp, None)).await;
                }
            }
        }
    };
    st.metrics.observe("GET", route, 101, start, cpu);
    let rc = rc.then(|| RcLink::new(Arc::clone(&st.rc)));
    let held = req.extensions().get::<Held>().cloned();
    let on = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(up) = on.await else { return };
        let _open = axe_core::telemetry::stream(StreamKind::Chat);
        let config = socket_config(rc.is_some());
        let ws =
            WebSocketStream::from_raw_socket(TokioIo::new(up), Role::Server, Some(config)).await;
        session(
            ws,
            sub,
            first,
            follow,
            rc,
            topics_feed,
            stop,
            Limits::default(),
        )
        .await;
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

/// What a client subscribes to.
enum Topic {
    Changes,
    /// Every chat `who` sees, after message `after`; `gate` re-checks the
    /// credential while the session lasts.
    User {
        who: String,
        after: Option<i64>,
        /// Optional cap on missed messages to replay (`?max_missed=500`).
        max_missed: Option<i64>,
        /// Replay the owner's unread notifications after this id.
        after_notif: Option<i64>,
        gate: Box<Request>,
        /// `?rc=1`: a remote-control client too (the owner's only).
        rc: bool,
        /// `?topics=1`: multiplex `topics_changed` frames onto the user stream
        /// (requires `stats.read`, same as `GET /api/stream`).
        topics: bool,
        /// `?node_samples=1`: name samples `node_samples` in those frames.
        node_samples: bool,
    },
}

/// The first frame of a user stream: the protocol, capabilities and build
/// this server speaks, the caller, and where its cursor starts.
fn hello(
    st: &State,
    f: &messaging::Feed,
    n: Option<&Notifs>,
    topic_snapshot: Option<&(u64, std::collections::BTreeMap<String, u64>)>,
) -> Delta {
    let v = crate::version::server_version(st.min_protocol, st.blobs.max_bytes);
    let mut hello = serde_json::json!({
        "type": "hello",
        "protocol": v.protocol,
        "min_protocol": v.min_protocol,
        "capabilities": v.capabilities,
        "server_version": v.version,
        "principal": f.who(),
        "last": f.last(),
        "boot_id": st.boot_id,
    });
    if f.missed_overflow() {
        hello["missed_overflow"] = serde_json::json!(true);
    }
    if let Some((seq, topic_seqs)) = topic_snapshot {
        hello["seq"] = serde_json::json!(seq);
        hello["topic_seqs"] = serde_json::json!(topic_seqs);
    }
    if let Some(n) = n {
        hello["notifications"] = serde_json::json!(n.start);
    }
    Utf8Bytes::from(hello.to_string())
}

/// The owner's place in its notification log: the newest id and read sent,
/// and the replay `after_notif` asked for, sent after `ready`.
pub(super) struct Notifs {
    start: crate::notification::Cursor,
    after: i64,
    read_seq: i64,
    replay: Vec<Delta>,
}

/// A notification as a stream frame.
fn notification_frame(n: &crate::notification::Notification, replay: bool) -> Delta {
    let mut v = serde_json::to_value(n).unwrap_or_default();
    v["type"] = "notification".into();
    if replay {
        v["replay"] = true.into();
    }
    Utf8Bytes::from(v.to_string())
}

impl Notifs {
    /// The owner's log (no other principal has one in v1) as it stands,
    /// with the unread notifications after `after` to replay.
    fn start(
        conn: &rusqlite::Connection,
        who: &str,
        after: Option<i64>,
    ) -> anyhow::Result<Option<Notifs>> {
        use crate::notification as n;
        if who != n::OWNER {
            return Ok(None);
        }
        let start = n::cursor(conn, who)?;
        let replay = match after {
            Some(a) => n::list(
                conn,
                who,
                &n::Query {
                    unread: true,
                    after: Some(a),
                    limit: None,
                },
            )?
            .iter()
            .map(|x| notification_frame(x, true))
            .collect(),
            None => Vec::new(),
        };
        Ok(Some(Notifs {
            start,
            after: start.last,
            read_seq: start.read_seq,
            replay,
        }))
    }

    /// The frames since the last look: new notifications, then reads.
    fn pull(&mut self, conn: &rusqlite::Connection, who: &str) -> anyhow::Result<Vec<Delta>> {
        use crate::notification as n;
        let mut out = Vec::new();
        let new = n::list(
            conn,
            who,
            &n::Query {
                unread: false,
                after: Some(self.after),
                limit: None,
            },
        )?;
        for x in &new {
            self.after = self.after.max(x.id);
            out.push(notification_frame(x, false));
        }
        let reads = n::reads_after(conn, who, self.read_seq)?;
        if let Some(last) = reads.last() {
            self.read_seq = last.read_seq;
            let ids: Vec<i64> = reads.iter().map(|r| r.id).collect();
            let frame = serde_json::json!({"type": "notification_read", "ids": ids,
                "read_seq": self.read_seq});
            out.push(Utf8Bytes::from(frame.to_string()));
        }
        Ok(out)
    }
}

/// Leaves out which run wrote a message (`flags.run`) when the credential
/// of the stream's request `req` may not read bot runs.
fn hide_runs(st: &State, req: &Request, frames: &mut [serde_json::Value]) -> anyhow::Result<()> {
    const RUN: &str = "/message/flags/run";
    if frames.iter().all(|f| f.pointer(RUN).is_none())
        || access::caller_of(st, req).reads_bot_runs(&st.conn())?
    {
        return Ok(());
    }
    for f in frames {
        if let Some(flags) = f
            .pointer_mut("/message/flags")
            .and_then(|v| v.as_object_mut())
        {
            flags.remove("run");
        }
    }
    Ok(())
}

/// `req` as a request for `path` (`/api/chats`): how a user stream is
/// gated, at its start and again while it lasts.
fn as_path(req: &Request, path: &[&str]) -> Request {
    Request {
        path: path.iter().map(|p| p.to_string()).collect(),
        method: req.method.clone(),
        target: req.target.clone(),
        query: req.query.clone(),
        headers: req.headers.clone(),
        raw_headers: Vec::new(),
        body: Vec::new(),
        streamed: None,
        auth: Default::default(),
    }
}

/// The client's credential, protocol level, `Origin`, topic and handshake
/// headers, in that order: its topic and `Sec-WebSocket-Accept`. A user
/// stream is gated as `GET /api/chats` (`chat.member`) and needs a chat
/// principal (the owner, or a bot); what it sees is checked per chat.
fn check(st: &State, req: &Request) -> std::result::Result<(Topic, String), super::Response> {
    if req.query("chat").is_some() {
        return Err(error(
            400,
            "per-chat sockets are gone (protocol 2): open GET /api/chat/ws, one stream \
             of every chat you see, each frame naming its chat_id",
        ));
    }
    let user = req.query("topic").is_none();
    let gated;
    let req = if user {
        gated = as_path(req, &["api", "chats"]);
        &gated
    } else {
        req
    };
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
    let topic = match user {
        true => {
            let after = match req.query("after") {
                None | Some("") => None,
                Some(a) => match a.trim_start_matches('#').parse::<i64>() {
                    Ok(a) => Some(a),
                    Err(_) => return Err(error(400, &format!("invalid after {a:?}"))),
                },
            };
            let max_missed = match req.query("max_missed") {
                None | Some("") => None,
                Some(m) => match m.parse::<i64>() {
                    Ok(n) if n >= 0 => Some(n.min(5000)),
                    _ => return Err(error(400, &format!("invalid max_missed {m:?}"))),
                },
            };
            let who = chat_api::principal(st, req, None).map_err(|e| super::error_response(&e))?;
            let after_notif = match req.query("after_notif") {
                None | Some("") => None,
                Some(a) => match a.parse::<i64>() {
                    Ok(a) => Some(a),
                    Err(_) => return Err(error(400, &format!("invalid after_notif {a:?}"))),
                },
            };
            let rc = req.query("rc") == Some("1");
            if rc && who != crate::iam::OWNER {
                return Err(error(
                    403,
                    "only the owner's credential may connect a remote-control client (rc=1)",
                ));
            }
            let topics = match req.query("topics") {
                None | Some("") | Some("0") => false,
                Some("1") => true,
                Some(v) => return Err(error(400, &format!("invalid topics {v:?}"))),
            };
            if topics {
                let stream_req = as_path(req, &["api", "stream"]);
                match super::gate(st, &stream_req) {
                    access::Gate::Ok => {}
                    access::Gate::Forbidden(d) => return Err(access::denied(st, &stream_req, &d)),
                    access::Gate::Unauthorized => return Err(error(401, "unauthorized")),
                }
            }
            let node_samples = match req.query("node_samples") {
                None | Some("") | Some("0") => false,
                Some("1") if topics => true,
                Some("1") => return Err(error(400, "node_samples=1 needs topics=1")),
                Some(v) => return Err(error(400, &format!("invalid node_samples {v:?}"))),
            };
            Topic::User {
                who,
                after,
                max_missed,
                after_notif,
                gate: Box::new(as_path(req, &["api", "chats"])),
                rc,
                topics,
                node_samples,
            }
        }
        false => {
            let topic = req.query("topic").unwrap_or_default();
            if req.query("rc").is_some() {
                return Err(error(400, "rc=1 is for the user stream, not a topic"));
            }
            if req.query("topics").is_some() {
                return Err(error(400, "topics=1 is for the user stream, not a topic"));
            }
            if req.query("node_samples").is_some() {
                return Err(error(
                    400,
                    "node_samples=1 is for the user stream, not a topic",
                ));
            }
            if topic != CHANGES {
                return Err(error(404, &format!("unknown chat topic {topic:?}")));
            }
            Topic::Changes
        }
    };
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
                topic,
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

/// A user stream's reader: turns the chat events into the caller's
/// frames, reading messages after its cursor on the read-only connections.
pub(super) struct Follower {
    st: Arc<State>,
    f: Option<messaging::Feed>,
    /// The owner's notification log, if this is the owner's stream.
    n: Option<Notifs>,
    /// The stream's request, gated again while it lasts.
    gate: Request,
    /// Whether `?topics=1` was requested (re-checks `GET /api/stream` access).
    topics: bool,
    /// When the credential was last checked.
    checked: Instant,
}

/// How often a busy stream checks its credential again (an idle one: every
/// [`PING`]).
const RECHECK: Duration = Duration::from_secs(1);

/// The stream ends for the client: its credential no longer works, or a
/// read failed.
struct Gone;

impl Follower {
    fn new(
        st: Arc<State>,
        f: messaging::Feed,
        n: Option<Notifs>,
        gate: Request,
        topics: bool,
    ) -> Follower {
        Follower {
            st,
            f: Some(f),
            n,
            gate,
            topics,
            checked: Instant::now(),
        }
    }

    /// Whether the stream's credential still passes its gate (a revoked
    /// token, an expired session, a removed bot: [`GONE`]).
    async fn still_allowed(&self) -> bool {
        let st = Arc::clone(&self.st);
        let req = as_path(&self.gate, &["api", "chats"]);
        let check_topics = self.topics;
        let stream_req = check_topics.then(|| as_path(&self.gate, &["api", "stream"]));
        tokio::task::spawn_blocking(move || {
            matches!(super::gate(&st, &req), access::Gate::Ok)
                && chat_api::principal(&st, &req, None).is_ok()
                && stream_req
                    .as_ref()
                    .is_none_or(|sr| matches!(super::gate(&st, sr), access::Gate::Ok))
        })
        .await
        .unwrap_or(false)
    }

    /// Re-checks the credential if [`RECHECK`] has elapsed since the last check.
    async fn recheck_if_due(&mut self) -> Result<(), Gone> {
        if self.checked.elapsed() >= RECHECK {
            self.checked = Instant::now();
            if !self.still_allowed().await {
                return Err(Gone);
            }
        }
        Ok(())
    }

    /// Runs `work` on the reader's cursor on a blocking thread.
    async fn blocking<T: Send + 'static>(
        &mut self,
        work: impl FnOnce(&State, &mut messaging::Feed) -> anyhow::Result<T> + Send + 'static,
    ) -> Result<T, Gone> {
        let st = Arc::clone(&self.st);
        let mut f = self.f.take().ok_or(Gone)?;
        let (f, r) = tokio::task::spawn_blocking(move || {
            let r = reading(|| work(&st, &mut f));
            (f, r)
        })
        .await
        .map_err(|_| Gone)?;
        self.f = Some(f);
        r.map_err(|_| Gone)
    }

    /// One page of messages after the cursor, as frames, and whether more
    /// may follow.
    async fn page(&mut self) -> Result<(Vec<Delta>, bool), Gone> {
        let req = as_path(&self.gate, &["api", "chats"]);
        let page = self
            .blocking(move |st, f| {
                let mut page = f.pull(&st.conn())?;
                hide_runs(st, &req, &mut page)?;
                Ok(page)
            })
            .await?;
        let more = page.len() as i64 >= messaging::READ_CAP;
        let frames = page
            .iter()
            .map(|v| Utf8Bytes::from(v.to_string()))
            .collect();
        Ok((frames, more))
    }

    /// The frames of event `d` (a `CoreEvent`); `pull` when it asks for
    /// the messages after the cursor (the caller pages them).
    async fn on(&mut self, d: Delta) -> Result<(Vec<Delta>, bool), Gone> {
        self.recheck_if_due().await?;
        if d.as_str() == NOTIFICATIONS {
            return Ok((self.notifications().await?, false));
        }
        let Ok(ev) = serde_json::from_str::<messaging::CoreEvent>(d.as_str()) else {
            return Ok((Vec::new(), false));
        };
        if self.f.as_ref().is_some_and(|f| f.wants_pull(&ev)) {
            return Ok((Vec::new(), true));
        }
        let req = as_path(&self.gate, &["api", "chats"]);
        let frames = self
            .blocking(move |st, f| {
                let mut frames = f.on(&st.conn(), &ev)?;
                hide_runs(st, &req, &mut frames)?;
                Ok(frames)
            })
            .await?;
        Ok((
            frames
                .into_iter()
                .map(|v| Utf8Bytes::from(v.to_string()))
                .collect(),
            false,
        ))
    }

    fn last(&self) -> i64 {
        self.f.as_ref().map_or(0, messaging::Feed::last)
    }

    /// The owner's notification frames since the last look (none for
    /// anyone else).
    async fn notifications(&mut self) -> Result<Vec<Delta>, Gone> {
        let Some(mut n) = self.n.take() else {
            return Ok(Vec::new());
        };
        let st = Arc::clone(&self.st);
        let who = self
            .f
            .as_ref()
            .map(|f| f.who().to_string())
            .unwrap_or_default();
        let (n, r) = tokio::task::spawn_blocking(move || {
            let r = reading(|| n.pull(&st.conn(), &who));
            (n, r)
        })
        .await
        .map_err(|_| Gone)?;
        self.n = Some(n);
        r.map_err(|_| Gone)
    }

    /// The replay `after_notif` asked for, once.
    fn take_replay(&mut self) -> Vec<Delta> {
        self.n
            .as_mut()
            .map(|n| std::mem::take(&mut n.replay))
            .unwrap_or_default()
    }
}

/// Why a session ended.
#[derive(Debug, PartialEq)]
pub(super) enum End {
    /// The client closed or the connection failed.
    Client,
    /// The client fell behind: closed with [`RESYNC`].
    Resync,
    /// A user stream's credential no longer works: closed with [`GONE`].
    Gone,
    /// No frame from the client for [`Limits::idle`].
    Idle,
    /// The server stops.
    Stopped,
}

/// Sends `frames` in order; the first that does not go out ends it.
async fn deliver_all<S>(ws: &mut WebSocketStream<S>, sub: &Subscription, frames: Vec<Delta>) -> Sent
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    for f in frames {
        match deliver(ws, sub, f).await {
            Sent::Ok => {}
            other => return other,
        }
    }
    Sent::Ok
}

/// Pages a chat client through the messages after its cursor.
async fn catch_up<S>(
    ws: &mut WebSocketStream<S>,
    sub: &Subscription,
    follow: &mut Follower,
) -> Result<Sent, Gone>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    loop {
        let (frames, more) = follow.page().await?;
        match deliver_all(ws, sub, frames).await {
            Sent::Ok if more => {}
            sent => return Ok(sent),
        }
    }
}

/// One client: sends `first` (a chat client: the messages after its
/// cursor, then `ready`), then every delta of its topic (a chat client:
/// as its [`Follower`] frames it), and pings, until the client closes,
/// falls behind, goes idle, loses its chat or the server stops.
#[allow(clippy::too_many_arguments)]
pub(super) async fn session<S>(
    mut ws: WebSocketStream<S>,
    mut sub: Subscription,
    first: Option<Delta>,
    mut follow: Option<Follower>,
    mut rc: Option<RcLink>,
    mut topics: Option<TopicsFeed>,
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
    if let Some(f) = follow.as_mut() {
        let sent = match catch_up(&mut ws, &sub, f).await {
            Ok(Sent::Ok) => {
                let ready = format!("{{\"type\":\"ready\",\"last\":{}}}", f.last());
                match deliver(&mut ws, &sub, ready.into()).await {
                    Sent::Ok => deliver_all(&mut ws, &sub, f.take_replay()).await,
                    other => other,
                }
            }
            Ok(sent) => sent,
            Err(Gone) => {
                drop(sub);
                return close(ws, End::Gone, CloseCode::Library(GONE), "gone").await;
            }
        };
        match sent {
            Sent::Ok => {}
            Sent::Failed => return End::Client,
            Sent::Behind => {
                sub.resynced();
                drop(sub);
                return close(ws, End::Resync, CloseCode::Library(RESYNC), "resync").await;
            }
        }
    }
    let mut heard = tokio::time::Instant::now();
    let mut ping = tokio::time::interval_at(heard + limits.ping, limits.ping);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (end, code, reason) = loop {
        tokio::select! {
            _ = stopped(&mut stop) => break (End::Stopped, CloseCode::Away, "server stopping"),
            next = sub.next() => {
                let sent = match (next, follow.as_mut()) {
                    (Next::Delta(d), None) => deliver(&mut ws, &sub, d).await,
                    (Next::Delta(d), Some(f)) => {
                        let framed = match f.on(d).await {
                            Ok((frames, false)) => Ok(deliver_all(&mut ws, &sub, frames).await),
                            Ok((_, true)) => catch_up(&mut ws, &sub, f).await,
                            Err(g) => Err(g),
                        };
                        match framed {
                            Ok(sent) => sent,
                            Err(Gone) => break (End::Gone, CloseCode::Library(GONE), "gone"),
                        }
                    }
                    (Next::Resync, _) => Sent::Behind,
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
            Some(req) = next_rc(&mut rc) => {
                match deliver(&mut ws, &sub, req).await {
                    Sent::Ok => {}
                    Sent::Failed => return End::Client,
                    Sent::Behind => {
                        sub.resynced();
                        break (End::Resync, CloseCode::Library(RESYNC), "resync");
                    }
                }
            }
            Some(frame) = next_topics(&mut topics) => {
                if let Some(f) = follow.as_mut() {
                    if f.recheck_if_due().await.is_err() {
                        break (End::Gone, CloseCode::Library(GONE), "gone");
                    }
                }
                match deliver(&mut ws, &sub, frame).await {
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
                // the client sends only shows it is there, except an rc
                // client's own frames.
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                    drop(sub);
                    // Answers a close (queued by the socket) before leaving.
                    let _ = tokio::time::timeout(CLOSE_WAIT, ws.flush()).await;
                    return End::Client;
                }
                Some(Ok(m)) => {
                    heard = tokio::time::Instant::now();
                    let reply = match (&rc, &m) {
                        (Some(l), Message::Text(t)) => l.on_frame(t.as_str()),
                        _ => None,
                    };
                    if let Some(r) = reply {
                        if !matches!(deliver(&mut ws, &sub, r).await, Sent::Ok) {
                            return End::Client;
                        }
                    }
                }
            },
            _ = ping.tick() => {
                if heard.elapsed() >= limits.idle {
                    break (End::Idle, CloseCode::Away, "idle");
                }
                if let Some(f) = follow.as_ref() {
                    if !f.still_allowed().await {
                        break (End::Gone, CloseCode::Library(GONE), "revoked");
                    }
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
    close(ws, end, code, reason).await
}

/// Closes with `code` (after what is already queued, so a client that
/// reads on gets it); returns `end`.
async fn close<S>(mut ws: WebSocketStream<S>, end: End, code: CloseCode, reason: &str) -> End
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let frame = CloseFrame {
        code,
        reason: reason.to_string().into(),
    };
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
        let ws = WebSocketStream::from_raw_socket(server, Role::Server, Some(socket_config(false)))
            .await;
        let task = tokio::spawn(session(
            ws,
            sub,
            Some(delta("first")),
            None,
            None,
            None,
            stop,
            limits,
        ));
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
        let ws = WebSocketStream::from_raw_socket(server, Role::Server, Some(socket_config(false)))
            .await;
        let task = tokio::spawn(session(ws, sub, None, None, None, None, stop, limits));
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
