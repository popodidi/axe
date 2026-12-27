//! Remote-control clients: the in-memory list of clients that opened the
//! chat WebSocket with `?rc=1`, and the requests in flight to each.
//!
//! A client registers with `rc_hello {client_id, name, profile?, rc: 1,
//! app_version}` after the server's `hello`; the server sends it
//! `rc_req {rid, actor, verb, path?, body}` and it answers `rc_res {rid,
//! ok, body | error}`. A request waits on a channel of its own; a client
//! that goes away drops its waiters, which then answer `rc_offline`.
//! Before the client runs the steps of an `ask` button it sends `rc_claim`,
//! so a press and the move to the chat never both count.
//! Nothing here is written to the database: the list is who is connected
//! now, and a restart forgets it.
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axe_service::ops::rc::{rc_error, ONLY};
use axe_service::ServiceError;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Utf8Bytes;

/// Requests in flight to one client at once (`rc_busy` beyond).
pub(super) const IN_FLIGHT: usize = 16;
/// Watch streams open to one client at once (`rc_busy` beyond).
pub(super) const WATCH_MAX: usize = 32;
/// Events buffered for one watch subscriber before it is dropped as slow.
pub(super) const WATCH_BUFFER: usize = 64;
/// Outbound WebSocket queue capacity for one client (`rc_req`, `rc_cancel`,
/// `rc_run_ended`, `rc_watch`, `rc_unwatch`).
pub(super) const OUTBOUND_CAP: usize = IN_FLIGHT * 2 + WATCH_MAX * 2 + 32;
/// Verbs a client must say it answers: an app without them drops the frame
/// unanswered, so they are refused here at once.
const FEATURES: [&str; 3] = ["run", "ask", "brief"];
/// How long a bot's claim waits, over all clients, for the windows' summaries.
const BRIEF_TIMEOUT: Duration = Duration::from_millis(300);
/// The longest window summary a bot's prompt takes, as JSON.
const MAX_WINDOW: usize = 4096;
/// The longest client id and name a client may register.
const MAX_ID: usize = 64;
const MAX_NAME: usize = 128;

/// One connected client, as `rc.list` shows it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub(super) struct ClientInfo {
    pub client_id: String,
    /// The client application (`axe_desktop_app`).
    pub kind: String,
    /// What the user calls it (the machine's name).
    pub name: String,
    /// The client's profile on that machine, if it has several.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub app_version: String,
    /// The `rc` envelope level it speaks.
    pub rc: u64,
    /// Whether this client self-reports Remote control enabled for bots.
    /// Defaults to `false` (fail closed for older clients that omit it).
    #[serde(default)]
    pub enabled: bool,
    /// The verbs it answers beyond `show`, `set`, `do` and `end`
    /// ([`FEATURES`]); none: an app from before them.
    pub features: Vec<String>,
    pub connected_at: String,
    /// The last request it was sent, else when it connected.
    pub active_at: String,
}

struct Watch {
    tx: mpsc::Sender<Value>,
    lagged: Arc<AtomicBool>,
}

/// A request in flight: where its answer goes, and the answer of the owner
/// the client counted before it acts on it ([`RcHub::claim`]).
struct Waiter {
    tx: oneshot::Sender<Value>,
    claim: Arc<Mutex<Option<Value>>>,
}

struct Client {
    info: ClientInfo,
    /// The connection that registered it: a session that ends removes only
    /// its own registration.
    conn: u64,
    tx: mpsc::Sender<Utf8Bytes>,
    pending: HashMap<u64, Waiter>,
    watches: HashMap<u64, Watch>,
    /// Bot run IDs that have interacted with this client connection, for
    /// in-memory `rc_run_ended` cleanup on `bot_finish` (R7 = B).
    active_runs: HashSet<i64>,
}

#[derive(Default)]
struct Inner {
    clients: HashMap<String, Client>,
    next_conn: u64,
    next_rid: u64,
    next_sid: u64,
}

/// An in-flight unary request to one client connection. Dropping it before
/// [`Self::finish`] removes it from the hub and sends `rc_cancel { rid }` to
/// the client so any waiting consent prompt is dismissed immediately.
pub(super) struct RcPending {
    hub: Arc<RcHub>,
    conn: u64,
    rid: u64,
    rx: oneshot::Receiver<Value>,
    claim: Arc<Mutex<Option<Value>>>,
    active: bool,
}

impl RcPending {
    pub(super) async fn recv(&mut self) -> Option<Value> {
        (&mut self.rx).await.ok()
    }

    /// Marks the request completed so dropping it will not send `rc_cancel`.
    pub(super) fn finish(&mut self) {
        self.active = false;
    }

    /// Ends a request that got no answer, because its client went away or its
    /// time is up. No claim counts from here on; one that counted before is
    /// the answer, with what came of it unknown.
    pub(super) fn give_up(&mut self) -> Option<Value> {
        if self.active {
            self.active = false;
            self.hub.cancel_pending(self.conn, self.rid);
        }
        let claim = self.claim.lock().unwrap_or_else(|e| e.into_inner()).take();
        claim.map(|answer| json!({"answer": answer, "steps_unknown": true}))
    }
}

impl Drop for RcPending {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.hub.cancel_pending(self.conn, self.rid);
        }
    }
}

/// An open watch stream on one client connection. Dropping it removes the
/// stream from the hub and sends `rc_unwatch` to the client.
pub(super) struct RcWatch {
    hub: Arc<RcHub>,
    conn: u64,
    sid: u64,
    rx: mpsc::Receiver<Value>,
    lagged: Arc<AtomicBool>,
    active: bool,
}

impl RcWatch {
    pub(super) async fn recv(&mut self) -> Option<Value> {
        self.rx.recv().await
    }

    pub(super) fn was_lagged(&self) -> bool {
        self.lagged.load(Ordering::Acquire)
    }

    /// Removes the watch from the hub without sending `rc_unwatch` (e.g.
    /// when the client already ended the stream with an error).
    pub(super) fn finish(&mut self) {
        if self.active {
            self.active = false;
            self.hub.remove_watch(self.conn, self.sid, false);
        }
    }
}

impl Drop for RcWatch {
    fn drop(&mut self) {
        if self.active {
            self.active = false;
            self.hub.remove_watch(self.conn, self.sid, true);
        }
    }
}

/// The connected clients.
#[derive(Default)]
pub(super) struct RcHub {
    inner: Mutex<Inner>,
}

impl RcHub {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A new connection's id (a session calls it once).
    pub(super) fn connection(&self) -> u64 {
        let mut g = self.lock();
        g.next_conn += 1;
        g.next_conn
    }

    /// Registers connection `conn`'s client from its `rc_hello`; frames to
    /// it go to `tx`. A second connection with the same `client_id` (a
    /// reconnect race) replaces the first. A malformed hello is refused.
    pub(super) fn register(
        &self,
        conn: u64,
        hello: &Value,
        kind: &str,
        tx: mpsc::Sender<Utf8Bytes>,
    ) -> Result<ClientInfo, String> {
        let text = |k: &str, max: usize| -> Result<String, String> {
            match hello[k].as_str().map(str::trim) {
                Some(v) if !v.is_empty() && v.len() <= max && !v.chars().any(char::is_control) => {
                    Ok(v.to_string())
                }
                _ => Err(format!("rc_hello: `{k}` is a string of 1 to {max} bytes")),
            }
        };
        let client_id = text("client_id", MAX_ID)?;
        if client_id == ONLY {
            return Err(format!("rc_hello: client_id {ONLY:?} is reserved"));
        }
        let name = text("name", MAX_NAME)?;
        let profile = text("profile", MAX_NAME).ok();
        let app_version = text("app_version", MAX_NAME).unwrap_or_default();
        let rc = hello["rc"].as_u64().unwrap_or(0);
        if rc != 1 {
            return Err(format!("rc_hello: rc level {rc} is not served (1 is)"));
        }
        let enabled = hello["enabled"].as_bool().unwrap_or(false);
        let features: Vec<String> = FEATURES
            .iter()
            .filter(|f| {
                hello["features"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|x| x == *f))
            })
            .map(|f| f.to_string())
            .collect();
        let now = axe_core::db::now();
        let mut g = self.lock();
        // Same connection updating its own registration (e.g. Remote control
        // toggled On/Off): update metadata in place without dropping pending
        // requests or watch streams.
        if let Some(existing) = g.clients.get_mut(&client_id).filter(|c| c.conn == conn) {
            existing.info.kind = kind.to_string();
            existing.info.name = name;
            existing.info.profile = profile;
            existing.info.app_version = app_version;
            existing.info.rc = rc;
            existing.info.enabled = enabled;
            existing.info.features = features;
            existing.info.active_at = now;
            return Ok(existing.info.clone());
        }
        let info = ClientInfo {
            client_id: client_id.clone(),
            kind: kind.to_string(),
            name,
            profile,
            app_version,
            rc,
            enabled,
            features,
            connected_at: now.clone(),
            active_at: now,
        };
        // One registration per connection: a second hello replaces it.
        g.clients.retain(|_, c| c.conn != conn);
        g.clients.insert(
            client_id,
            Client {
                info: info.clone(),
                conn,
                tx,
                pending: HashMap::new(),
                watches: HashMap::new(),
                active_runs: HashSet::new(),
            },
        );
        Ok(info)
    }

    /// Connection `conn` ended: its client leaves, and its waiters get
    /// `rc_offline`.
    pub(super) fn unregister(&self, conn: u64) {
        self.lock().clients.retain(|_, c| c.conn != conn);
    }

    /// Connection `conn`'s answer to request `rid`; a late or unknown one
    /// is dropped.
    pub(super) fn answer(&self, conn: u64, res: Value) {
        let Some(rid) = res["rid"].as_u64() else {
            return;
        };
        let mut g = self.lock();
        let waiter = g
            .clients
            .values_mut()
            .find(|c| c.conn == conn)
            .and_then(|c| c.pending.remove(&rid));
        if let Some(w) = waiter {
            let _ = w.tx.send(res);
        }
    }

    /// Connection `conn` says how the owner answered request `rid`, before it
    /// acts on it; the reply says whether that counts. Not once the request is
    /// over: its question may be in the chat by then ([`RcPending::give_up`]).
    pub(super) fn claim(&self, conn: u64, req: &Value) -> Option<Value> {
        let rid = req["rid"].as_u64()?;
        let g = self.lock();
        let waiter = g
            .clients
            .values()
            .find(|c| c.conn == conn)
            .and_then(|c| c.pending.get(&rid))
            .filter(|_| req["answer"].is_object());
        let ok = waiter.is_some_and(|w| {
            let mut claim = w.claim.lock().unwrap_or_else(|e| e.into_inner());
            let first = claim.is_none();
            claim.get_or_insert_with(|| req["answer"].clone());
            first
        });
        Some(json!({"type": "rc_claimed", "rid": rid, "ok": ok}))
    }

    /// Connection `conn`'s watch event for stream `sid`. A slow or closed
    /// subscriber is evicted immediately and the client is sent `rc_unwatch`.
    pub(super) fn emit(&self, conn: u64, ev: Value) {
        let Some(sid) = ev["sid"].as_u64() else {
            return;
        };
        let body = ev.get("body").cloned().unwrap_or(Value::Null);
        let mut g = self.lock();
        let Some(c) = g.clients.values_mut().find(|c| c.conn == conn) else {
            return;
        };
        let evict = match c.watches.get(&sid) {
            Some(w) => match w.tx.try_send(body) {
                Ok(()) => None,
                Err(TrySendError::Full(_)) => {
                    w.lagged.store(true, Ordering::Release);
                    Some(true)
                }
                Err(TrySendError::Closed(_)) => Some(false),
            },
            None => None,
        };
        if evict.is_some() {
            c.watches.remove(&sid);
            let _ = c.tx.try_send(Utf8Bytes::from(
                json!({"type": "rc_unwatch", "sid": sid}).to_string(),
            ));
        }
    }

    /// Opens a watch stream on the client `target` names, sending `rc_watch`
    /// with `actor`, `paths`, optional `reason`, `timeout_ms`, and optional
    /// `consent_timeout_ms`.
    pub(super) fn watch(
        self: &Arc<Self>,
        target: &str,
        actor: Value,
        paths: Vec<String>,
        reason: Option<String>,
        consent_timeout_ms: Option<u64>,
        timeout_ms: u64,
    ) -> Result<RcWatch, ServiceError> {
        let (sid, rx, conn, lagged) = {
            let mut g = self.lock();
            g.next_sid += 1;
            let sid = g.next_sid;
            let c = Self::pick(&mut g.clients, target)?;
            if c.watches.len() >= WATCH_MAX {
                return Err(rc_error(
                    429,
                    "rc_busy".into(),
                    &format!("{} has {WATCH_MAX} watch streams open", c.info.name),
                    Some("close an existing watch stream, then retry"),
                ));
            }
            let bot_run = bot_run_of(&actor);
            let mut frame = json!({
                "type": "rc_watch",
                "sid": sid,
                "actor": actor,
                "paths": paths,
                "timeout_ms": timeout_ms,
            });
            if let Some(ms) = consent_timeout_ms {
                frame["consent_timeout_ms"] = json!(ms);
            }
            if let Some(r) = reason {
                frame["reason"] = json!(r);
            }
            if c.tx.try_send(Utf8Bytes::from(frame.to_string())).is_err() {
                return Err(rc_error(
                    429,
                    "rc_busy".into(),
                    &format!("{} is not reading its requests", c.info.name),
                    Some("retry shortly"),
                ));
            }
            let (tx, rx) = mpsc::channel(WATCH_BUFFER);
            let lagged = Arc::new(AtomicBool::new(false));
            c.watches.insert(
                sid,
                Watch {
                    tx,
                    lagged: Arc::clone(&lagged),
                },
            );
            if let Some(run) = bot_run {
                c.active_runs.insert(run);
            }
            c.info.active_at = axe_core::db::now();
            (sid, rx, c.conn, lagged)
        };
        Ok(RcWatch {
            hub: Arc::clone(self),
            conn,
            sid,
            rx,
            lagged,
            active: true,
        })
    }

    /// Notifies every connected client that saw bot run `run` that the run
    /// finished (`bot_finish` -> `rc_run_ended { run }`, fire-and-forget).
    pub(super) fn notify_run_ended(&self, run: i64) {
        let mut g = self.lock();
        let frame = Utf8Bytes::from(json!({"type": "rc_run_ended", "run": run}).to_string());
        for c in g.clients.values_mut() {
            if c.active_runs.remove(&run) {
                let _ = c.tx.try_send(frame.clone());
            }
        }
    }

    fn cancel_pending(&self, conn: u64, rid: u64) {
        let mut g = self.lock();
        if let Some(c) = g.clients.values_mut().find(|c| c.conn == conn) {
            if c.pending.remove(&rid).is_some() {
                let _ = c.tx.try_send(Utf8Bytes::from(
                    json!({"type": "rc_cancel", "rid": rid}).to_string(),
                ));
            }
        }
    }

    fn remove_watch(&self, conn: u64, sid: u64, send_unwatch: bool) {
        let mut g = self.lock();
        if let Some(c) = g.clients.values_mut().find(|c| c.conn == conn) {
            if c.watches.remove(&sid).is_some() && send_unwatch {
                let _ = c.tx.try_send(Utf8Bytes::from(
                    json!({"type": "rc_unwatch", "sid": sid}).to_string(),
                ));
            }
        }
    }

    /// The connected clients, by name.
    pub(super) fn list(&self) -> Vec<ClientInfo> {
        let mut v: Vec<ClientInfo> = self
            .lock()
            .clients
            .values()
            .map(|c| c.info.clone())
            .collect();
        v.sort_by(|a, b| (&a.name, &a.client_id).cmp(&(&b.name, &b.client_id)));
        v
    }

    /// Connected clients that self-reported Remote control enabled, for bot
    /// run injection (no server policy logic: just the connection list).
    pub(super) fn eligible(&self) -> Vec<axe_core::bot::RcClientSummary> {
        let mut v: Vec<axe_core::bot::RcClientSummary> = self
            .lock()
            .clients
            .values()
            .filter(|c| c.info.enabled)
            .map(|c| axe_core::bot::RcClientSummary {
                client_id: c.info.client_id.clone(),
                name: c.info.name.clone(),
                window: None,
            })
            .collect();
        v.sort_by(|a, b| (&a.name, &a.client_id).cmp(&(&b.name, &b.client_id)));
        v
    }

    /// [`Self::eligible`] for run `run` of `bot`, each with what its window
    /// shows where its owner always allows that bot. The client decides
    /// (`brief`, which asks nobody); one that refuses, is too old or does not
    /// answer in time is listed without it.
    pub(super) fn briefed(
        self: &Arc<Self>,
        bot: &str,
        run: i64,
    ) -> Vec<axe_core::bot::RcClientSummary> {
        let mut clients = self.eligible();
        let end = std::time::Instant::now() + BRIEF_TIMEOUT;
        for c in &mut clients {
            let left = end.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break;
            }
            let req = json!({
                "verb": "brief",
                "actor": {"principal": format!("bot:{bot}"), "kind": "bot", "run": run},
                "body": {},
                "timeout_ms": left.as_millis() as u64,
            });
            c.window = self
                .request(&c.client_id, req, left)
                .ok()
                .filter(|r| r["ok"].as_bool() == Some(true))
                .map(|r| r["body"]["window"].clone())
                .filter(|w| w.is_object() && w.to_string().len() <= MAX_WINDOW);
        }
        clients
    }

    /// The client `target` names: its id, else its name; [`ONLY`]: the only
    /// one connected.
    fn pick<'a>(
        clients: &'a mut HashMap<String, Client>,
        target: &str,
    ) -> Result<&'a mut Client, ServiceError> {
        let names = |cs: &HashMap<String, Client>| {
            let mut n: Vec<String> = cs
                .values()
                .map(|c| format!("{} ({})", c.info.name, c.info.client_id))
                .collect();
            n.sort();
            n.join(", ")
        };
        let key = if target == ONLY {
            match clients.len() {
                0 => return Err(offline("no rc client is connected")),
                1 => clients.keys().next().cloned(),
                _ => {
                    return Err(rc_error(
                        409,
                        "rc_ambiguous".into(),
                        &format!("several rc clients are connected: {}", names(clients)),
                        Some("name one with --client <name|id>"),
                    ))
                }
            }
        } else if clients.contains_key(target) {
            Some(target.to_string())
        } else {
            let by_name: Vec<&String> = clients
                .iter()
                .filter(|(_, c)| c.info.name == target)
                .map(|(k, _)| k)
                .collect();
            match by_name.len() {
                0 => None,
                1 => Some(by_name[0].clone()),
                _ => {
                    return Err(rc_error(
                        409,
                        "rc_ambiguous".into(),
                        &format!("several rc clients are named {target}: {}", names(clients)),
                        Some("name one by its id (axe rc list)"),
                    ))
                }
            }
        };
        match key.and_then(|k| clients.get_mut(&k)) {
            Some(c) => Ok(c),
            None => Err(offline(&format!("rc client {target} is not connected"))),
        }
    }

    /// Sends `req` to the client `target` names and returns an async waiter
    /// ([`RcPending`]) that cancels the request on drop if unanswered.
    pub(super) fn start_request(
        self: &Arc<Self>,
        target: &str,
        mut req: Value,
    ) -> Result<RcPending, ServiceError> {
        let (rid, rx, claim, conn) = {
            let mut g = self.lock();
            g.next_rid += 1;
            let rid = g.next_rid;
            let c = Self::pick(&mut g.clients, target)?;
            if let Some(verb) = FEATURES
                .iter()
                .find(|f| req["verb"] == **f && !c.info.features.iter().any(|x| x == *f))
            {
                return Err(rc_error(
                    409,
                    "rc_unsupported".into(),
                    &format!(
                        "Axe {} on {} is too old for `axe rc {verb}`",
                        c.info.app_version, c.info.name
                    ),
                    Some(match *verb {
                        "ask" => "update Axe there, or ask in the chat: `axe chat send --buttons`",
                        _ => "update Axe there, or send the steps one by one with `axe rc set` and `axe rc do`",
                    }),
                ));
            }
            if c.pending.len() >= IN_FLIGHT {
                return Err(rc_error(
                    429,
                    "rc_busy".into(),
                    &format!("{} has {IN_FLIGHT} requests in flight", c.info.name),
                    Some("retry shortly"),
                ));
            }
            let bot_run = bot_run_of(&req["actor"]);
            req["type"] = json!("rc_req");
            req["rid"] = json!(rid);
            if c.tx.try_send(Utf8Bytes::from(req.to_string())).is_err() {
                return Err(rc_error(
                    429,
                    "rc_busy".into(),
                    &format!("{} is not reading its requests", c.info.name),
                    Some("retry shortly"),
                ));
            }
            let (tx, rx) = oneshot::channel();
            let claim = Arc::default();
            let waiter = Waiter {
                tx,
                claim: Arc::clone(&claim),
            };
            c.pending.insert(rid, waiter);
            if let Some(run) = bot_run {
                c.active_runs.insert(run);
            }
            c.info.active_at = axe_core::db::now();
            (rid, rx, claim, c.conn)
        };
        Ok(RcPending {
            hub: Arc::clone(self),
            conn,
            rid,
            rx,
            claim,
            active: true,
        })
    }

    /// Sends `req` to the client `target` names and waits up to `timeout`
    /// for its `rc_res` (synchronous fallback for `Host::rc_request`).
    pub(super) fn request(
        self: &Arc<Self>,
        target: &str,
        req: Value,
        timeout: Duration,
    ) -> Result<Value, ServiceError> {
        let mut pending = self.start_request(target, req)?;
        let fut = async {
            let e = tokio::select! {
                res = pending.recv() => match res {
                    Some(v) => {
                        pending.finish();
                        return Ok(v);
                    }
                    None => offline(&format!("rc client {target} disconnected")),
                },
                _ = tokio::time::sleep(timeout) => rc_error(
                    408,
                    "rc_timeout".into(),
                    &format!(
                        "no answer from rc client {target} in {} ms",
                        timeout.as_millis()
                    ),
                    Some("retry, or give a longer --timeout"),
                ),
            };
            match pending.give_up() {
                Some(body) => Ok(json!({"ok": true, "body": body})),
                None => Err(e),
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(h) => h.block_on(fut),
            Err(_) => tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .expect("tokio current_thread runtime")
                .block_on(fut),
        }
    }

    /// Requests waiting on any client (tests).
    #[cfg(test)]
    pub(super) fn in_flight(&self) -> usize {
        self.lock().clients.values().map(|c| c.pending.len()).sum()
    }

    /// Active watch streams across all clients (tests).
    #[cfg(test)]
    pub(super) fn watches(&self) -> usize {
        self.lock().clients.values().map(|c| c.watches.len()).sum()
    }

    /// `axe_rc_*` for `/metrics`.
    pub(super) fn render(&self) -> String {
        let g = self.lock();
        let clients = g.clients.len();
        let in_flight: usize = g.clients.values().map(|c| c.pending.len()).sum();
        let watches: usize = g.clients.values().map(|c| c.watches.len()).sum();
        format!(
            "# HELP axe_rc_clients Remote-control clients connected.\n# TYPE axe_rc_clients gauge\naxe_rc_clients {clients}\n# HELP axe_rc_in_flight Remote-control requests waiting on a client.\n# TYPE axe_rc_in_flight gauge\naxe_rc_in_flight {in_flight}\n# HELP axe_rc_watches Remote-control watch streams open.\n# TYPE axe_rc_watches gauge\naxe_rc_watches {watches}\n",
        )
    }
}

/// Extracts a bot run id from an rc `actor` object (`kind == "bot"`).
fn bot_run_of(actor: &Value) -> Option<i64> {
    if actor["kind"].as_str() == Some("bot") {
        actor["run"].as_i64().filter(|&r| r > 0)
    } else {
        None
    }
}

/// `rc_offline` (R5: fail fast, nothing is queued).
pub(super) fn offline(message: &str) -> ServiceError {
    rc_error(
        409,
        "rc_offline".into(),
        message,
        Some("open Axe Desktop on that machine, then retry"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello(id: &str, name: &str) -> Value {
        json!({"type": "rc_hello", "client_id": id, "name": name, "rc": 1, "app_version": "0.1.0"})
    }

    #[test]
    fn no_client_fails_fast_and_several_need_a_name() {
        let hub = Arc::new(RcHub::default());
        let e = hub
            .request(ONLY, json!({}), Duration::from_secs(5))
            .unwrap_err();
        assert_eq!((e.status, e.code.as_ref()), (409, "rc_offline"));
        let (tx, _rx) = mpsc::channel(4);
        let (a, b) = (hub.connection(), hub.connection());
        hub.register(a, &hello("id-a", "mac"), "axe_desktop_app", tx.clone())
            .unwrap();
        hub.register(b, &hello("id-b", "mac"), "axe_desktop_app", tx)
            .unwrap();
        let e = hub
            .request(ONLY, json!({}), Duration::from_millis(10))
            .unwrap_err();
        assert_eq!(e.code.as_ref(), "rc_ambiguous");
        let e = hub
            .request("mac", json!({}), Duration::from_millis(10))
            .unwrap_err();
        assert_eq!(e.code.as_ref(), "rc_ambiguous");
        let e = hub
            .request("nope", json!({}), Duration::from_millis(10))
            .unwrap_err();
        assert_eq!(e.code.as_ref(), "rc_offline");
        hub.unregister(a);
        assert_eq!(hub.list().len(), 1);
    }

    #[test]
    fn a_request_reaches_its_client_and_gets_its_answer() {
        let hub = std::sync::Arc::new(RcHub::default());
        let (tx, mut rx) = mpsc::channel(4);
        let conn = hub.connection();
        hub.register(conn, &hello("id-a", "mac"), "axe_desktop_app", tx)
            .unwrap();
        let h = std::sync::Arc::clone(&hub);
        let client = std::thread::spawn(move || {
            let frame = rx.blocking_recv().unwrap();
            let req: Value = serde_json::from_str(frame.as_str()).unwrap();
            assert_eq!(
                (req["type"].as_str(), req["verb"].as_str()),
                (Some("rc_req"), Some("show"))
            );
            h.answer(
                conn,
                json!({"rid": req["rid"], "ok": true, "body": {"x": 1}}),
            );
        });
        let res = hub
            .request("id-a", json!({"verb": "show"}), Duration::from_secs(5))
            .unwrap();
        assert_eq!(res["body"]["x"], 1);
        client.join().unwrap();
        assert_eq!(hub.in_flight(), 0);
    }

    #[test]
    fn a_silent_client_times_out_and_a_gone_one_is_offline() {
        let hub = std::sync::Arc::new(RcHub::default());
        let (tx, _rx) = mpsc::channel(4);
        let conn = hub.connection();
        hub.register(conn, &hello("id-a", "mac"), "axe_desktop_app", tx)
            .unwrap();
        let e = hub
            .request(ONLY, json!({}), Duration::from_millis(50))
            .unwrap_err();
        assert_eq!((e.status, e.code.as_ref()), (408, "rc_timeout"));
        assert_eq!(hub.in_flight(), 0);
        let h = std::sync::Arc::clone(&hub);
        let gone = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            h.unregister(conn);
        });
        let e = hub
            .request(ONLY, json!({}), Duration::from_secs(5))
            .unwrap_err();
        assert_eq!(e.code.as_ref(), "rc_offline");
        gone.join().unwrap();
    }

    /// A press that counted here is the answer, whatever happens to the
    /// connection after it; one that comes after the request ended is refused,
    /// as its question may be in the chat.
    #[tokio::test]
    async fn an_answer_counts_only_while_its_request_waits_and_only_once() {
        let hub = Arc::new(RcHub::default());
        let (tx, _rx) = mpsc::channel(8);
        let conn = hub.connection();
        let mut hi = hello("id-a", "mac");
        hi["features"] = json!(["ask"]);
        hub.register(conn, &hi, "axe_desktop_app", tx).unwrap();
        let start = || hub.start_request(ONLY, json!({"verb": "ask"})).unwrap();
        let says = |rid: u64| json!({"rid": rid, "answer": {"button": "left"}});
        let refused = |rid: u64| Some(json!({"type": "rc_claimed", "rid": rid, "ok": false}));

        // Given up first.
        let mut late = start();
        assert_eq!(late.give_up(), None);
        assert_eq!(hub.claim(conn, &says(late.rid)), refused(late.rid));

        // Counted first, then the client goes away.
        let mut counted = start();
        let rid = counted.rid;
        assert_eq!(hub.claim(conn, &json!({"rid": rid})), refused(rid));
        assert_eq!(hub.claim(conn + 1, &says(rid)), refused(rid));
        assert_eq!(
            hub.claim(conn, &says(rid)),
            Some(json!({"type": "rc_claimed", "rid": rid, "ok": true}))
        );
        assert_eq!(hub.claim(conn, &says(rid)), refused(rid));
        hub.unregister(conn);
        assert_eq!(counted.recv().await, None);
        assert_eq!(
            counted.give_up(),
            Some(json!({"answer": {"button": "left"}, "steps_unknown": true}))
        );
        assert_eq!(hub.claim(conn, &says(rid)), refused(rid));
    }

    #[test]
    fn a_malformed_hello_is_refused_and_a_reconnect_replaces_the_client() {
        let hub = RcHub::default();
        let (tx, _rx) = mpsc::channel(4);
        let c = hub.connection();
        assert!(hub
            .register(c, &json!({"client_id": "x", "rc": 1}), "k", tx.clone())
            .is_err());
        assert!(hub.register(c, &hello(ONLY, "m"), "k", tx.clone()).is_err());
        assert!(hub
            .register(
                c,
                &json!({"client_id": "x", "name": "m", "rc": 2}),
                "k",
                tx.clone()
            )
            .is_err());
        let d = hub.connection();
        hub.register(c, &hello("id", "old"), "k", tx.clone())
            .unwrap();
        hub.register(d, &hello("id", "new"), "k", tx).unwrap();
        assert_eq!(hub.list()[0].name, "new");
        // The old connection ending leaves the new registration alone.
        hub.unregister(c);
        assert_eq!(hub.list().len(), 1);
    }

    #[tokio::test]
    async fn watch_delivers_events_unwatches_on_drop_and_ends_on_disconnect() {
        let hub = Arc::new(RcHub::default());
        let (tx, mut rx) = mpsc::channel(OUTBOUND_CAP);
        let conn = hub.connection();
        hub.register(conn, &hello("id-a", "mac"), "axe_desktop_app", tx)
            .unwrap();
        let mut w = hub
            .watch(
                ONLY,
                json!({"principal": "owner", "kind": "owner", "run": null}),
                vec!["companion.form".into()],
                None,
                None,
                5000,
            )
            .unwrap();
        assert_eq!(hub.watches(), 1);
        let frame: Value = serde_json::from_str(rx.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(frame["type"], "rc_watch");
        assert_eq!(frame["paths"], json!(["companion.form"]));
        assert_eq!(frame["timeout_ms"], 5000);
        let sid = frame["sid"].as_u64().unwrap();

        hub.emit(
            conn,
            json!({"type": "rc_event", "sid": sid, "body": {"type": "snapshot", "rev": 0, "state": {"companion.form": "card"}}}),
        );
        let ev = w.recv().await.unwrap();
        assert_eq!(ev["type"], "snapshot");
        assert_eq!(ev["state"]["companion.form"], "card");

        // Dropping the watch removes it and sends rc_unwatch.
        drop(w);
        assert_eq!(hub.watches(), 0);
        let unwatch: Value = serde_json::from_str(rx.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(unwatch, json!({"type": "rc_unwatch", "sid": sid}));

        // A second watch ends cleanly when the client disconnects.
        let mut w2 = hub
            .watch(
                ONLY,
                json!({"principal": "owner", "kind": "owner"}),
                vec![],
                None,
                None,
                5000,
            )
            .unwrap();
        let _ = rx.recv().await.unwrap();
        hub.unregister(conn);
        assert!(w2.recv().await.is_none());
        assert!(!w2.was_lagged());
        assert_eq!(hub.watches(), 0);
    }

    #[tokio::test]
    async fn watch_reconnect_isolates_stale_events_and_slow_consumer_evicts() {
        let hub = Arc::new(RcHub::default());
        let (tx1, mut rx1) = mpsc::channel(OUTBOUND_CAP);
        let c1 = hub.connection();
        hub.register(c1, &hello("id-a", "mac"), "axe_desktop_app", tx1)
            .unwrap();
        let mut w1 = hub
            .watch(
                "id-a",
                json!({"principal": "owner", "kind": "owner"}),
                vec![],
                None,
                None,
                5000,
            )
            .unwrap();
        let f1: Value = serde_json::from_str(rx1.recv().await.unwrap().as_str()).unwrap();
        let sid1 = f1["sid"].as_u64().unwrap();

        // Reconnect with the same client_id replaces c1: w1 closes (offline).
        let (tx2, mut rx2) = mpsc::channel(OUTBOUND_CAP);
        let c2 = hub.connection();
        hub.register(c2, &hello("id-a", "mac"), "axe_desktop_app", tx2)
            .unwrap();
        assert!(w1.recv().await.is_none());
        assert!(!w1.was_lagged());

        // Replacement watch on c2 gets a fresh sid; stale events from c1 are ignored.
        let mut w2 = hub
            .watch(
                "id-a",
                json!({"principal": "owner", "kind": "owner"}),
                vec![],
                None,
                None,
                5000,
            )
            .unwrap();
        let f2: Value = serde_json::from_str(rx2.recv().await.unwrap().as_str()).unwrap();
        let sid2 = f2["sid"].as_u64().unwrap();
        assert_ne!(sid1, sid2);
        hub.emit(
            c1,
            json!({"type": "rc_event", "sid": sid2, "body": {"type": "patch", "rev": 99}}),
        );
        hub.emit(c2, json!({"type": "rc_event", "sid": sid2, "body": {"type": "snapshot", "rev": 1, "state": {}}}));
        assert_eq!(w2.recv().await.unwrap()["rev"], 1);

        // Slow consumer: fill WATCH_BUFFER without reading, then one more evicts it.
        for i in 0..=WATCH_BUFFER {
            hub.emit(
                c2,
                json!({"type": "rc_event", "sid": sid2, "body": {"type": "patch", "rev": i}}),
            );
        }
        assert_eq!(hub.watches(), 0);
        assert!(w2.was_lagged());
        let unwatch: Value = serde_json::from_str(rx2.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(unwatch, json!({"type": "rc_unwatch", "sid": sid2}));
    }

    #[test]
    fn watch_cap_returns_rc_busy() {
        let hub = Arc::new(RcHub::default());
        let (tx, _rx) = mpsc::channel(OUTBOUND_CAP);
        let conn = hub.connection();
        hub.register(conn, &hello("id-a", "mac"), "axe_desktop_app", tx)
            .unwrap();
        let mut open = Vec::new();
        for _ in 0..WATCH_MAX {
            open.push(
                hub.watch(
                    "id-a",
                    json!({"principal": "owner", "kind": "owner"}),
                    vec![],
                    None,
                    None,
                    5000,
                )
                .unwrap(),
            );
        }
        let err = hub
            .watch(
                "id-a",
                json!({"principal": "owner", "kind": "owner"}),
                vec![],
                None,
                None,
                5000,
            )
            .err()
            .unwrap();
        assert_eq!((err.status, err.code.as_ref()), (429, "rc_busy"));
    }

    #[tokio::test]
    async fn drop_pending_sends_rc_cancel_and_run_ended_targets_only_seeing_clients() {
        let hub = Arc::new(RcHub::default());
        let (tx_a, mut rx_a) = mpsc::channel(OUTBOUND_CAP);
        let (tx_b, mut rx_b) = mpsc::channel(OUTBOUND_CAP);
        let ca = hub.connection();
        let cb = hub.connection();
        hub.register(ca, &hello("id-a", "mac-a"), "axe_desktop_app", tx_a)
            .unwrap();
        hub.register(cb, &hello("id-b", "mac-b"), "axe_desktop_app", tx_b)
            .unwrap();

        let pending = hub
            .start_request(
                "id-a",
                json!({
                    "verb": "set",
                    "actor": {"principal": "bot:cos", "kind": "bot", "run": 42},
                    "body": {"companion.form": "side"},
                    "consent_timeout_ms": 60000,
                    "timeout_ms": 5000,
                }),
            )
            .unwrap();
        assert_eq!(hub.in_flight(), 1);
        let req: Value = serde_json::from_str(rx_a.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(req["type"], "rc_req");
        let rid = req["rid"].as_u64().unwrap();

        // Dropping pending before finish sends rc_cancel { rid } and clears in_flight.
        drop(pending);
        assert_eq!(hub.in_flight(), 0);
        let cancel: Value = serde_json::from_str(rx_a.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(cancel, json!({"type": "rc_cancel", "rid": rid}));

        // notify_run_ended sends rc_run_ended only to client A (which saw run 42), not B.
        hub.notify_run_ended(42);
        let ended: Value = serde_json::from_str(rx_a.recv().await.unwrap().as_str()).unwrap();
        assert_eq!(ended, json!({"type": "rc_run_ended", "run": 42}));
        assert!(rx_b.try_recv().is_err());

        // Calling notify_run_ended again for run 42 is a no-op (pruned from active_runs).
        hub.notify_run_ended(42);
        assert!(rx_a.try_recv().is_err());
    }
}
