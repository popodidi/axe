//! Remote-control clients: the in-memory list of clients that opened the
//! chat WebSocket with `?rc=1`, and the requests in flight to each.
//!
//! A client registers with `rc_hello {client_id, name, profile?, rc: 1,
//! app_version}` after the server's `hello`; the server sends it
//! `rc_req {rid, actor, verb, path?, body}` and it answers `rc_res {rid,
//! ok, body | error}`. A request waits on a channel of its own; a client
//! that goes away drops its waiters, which then answer `rc_offline`.
//! Nothing here is written to the database: the list is who is connected
//! now, and a restart forgets it.
use std::collections::HashMap;
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::sync::Mutex;
use std::time::Duration;

use axe_service::ops::rc::{rc_error, ONLY};
use axe_service::ServiceError;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Utf8Bytes;

/// Requests in flight to one client at once (`rc_busy` beyond).
pub(super) const IN_FLIGHT: usize = 16;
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
    pub connected_at: String,
    /// The last request it was sent, else when it connected.
    pub active_at: String,
}

struct Client {
    info: ClientInfo,
    /// The connection that registered it: a session that ends removes only
    /// its own registration.
    conn: u64,
    tx: mpsc::Sender<Utf8Bytes>,
    pending: HashMap<u64, SyncSender<Value>>,
}

#[derive(Default)]
struct Inner {
    clients: HashMap<String, Client>,
    next_conn: u64,
    next_rid: u64,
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
        let now = axe_core::db::now();
        let info = ClientInfo {
            client_id: client_id.clone(),
            kind: kind.to_string(),
            name,
            profile,
            app_version,
            rc,
            connected_at: now.clone(),
            active_at: now,
        };
        let mut g = self.lock();
        // One registration per connection: a second hello replaces it.
        g.clients.retain(|_, c| c.conn != conn);
        g.clients.insert(
            client_id,
            Client {
                info: info.clone(),
                conn,
                tx,
                pending: HashMap::new(),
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
            let _ = w.try_send(res);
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

    /// Sends `req` to the client `target` names and waits up to `timeout`
    /// for its `rc_res`.
    pub(super) fn request(
        &self,
        target: &str,
        mut req: Value,
        timeout: Duration,
    ) -> Result<Value, ServiceError> {
        let (rid, rx, conn) = {
            let mut g = self.lock();
            g.next_rid += 1;
            let rid = g.next_rid;
            let c = Self::pick(&mut g.clients, target)?;
            if c.pending.len() >= IN_FLIGHT {
                return Err(rc_error(
                    429,
                    "rc_busy".into(),
                    &format!("{} has {IN_FLIGHT} requests in flight", c.info.name),
                    Some("retry shortly"),
                ));
            }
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
            let (tx, rx) = sync_channel(1);
            c.pending.insert(rid, tx);
            c.info.active_at = axe_core::db::now();
            (rid, rx, c.conn)
        };
        match rx.recv_timeout(timeout) {
            Ok(res) => Ok(res),
            Err(RecvTimeoutError::Disconnected) => {
                Err(offline(&format!("rc client {target} disconnected")))
            }
            Err(RecvTimeoutError::Timeout) => {
                let mut g = self.lock();
                if let Some(c) = g.clients.values_mut().find(|c| c.conn == conn) {
                    c.pending.remove(&rid);
                }
                Err(rc_error(
                    408,
                    "rc_timeout".into(),
                    &format!(
                        "no answer from rc client {target} in {} ms",
                        timeout.as_millis()
                    ),
                    Some("retry, or give a longer --timeout"),
                ))
            }
        }
    }

    /// Requests waiting on any client (`/metrics`).
    pub(super) fn in_flight(&self) -> usize {
        self.lock().clients.values().map(|c| c.pending.len()).sum()
    }

    /// `axe_rc_*` for `/metrics`.
    pub(super) fn render(&self) -> String {
        format!(
            "# HELP axe_rc_clients Remote-control clients connected.\n# TYPE axe_rc_clients gauge\naxe_rc_clients {}\n# HELP axe_rc_in_flight Remote-control requests waiting on a client.\n# TYPE axe_rc_in_flight gauge\naxe_rc_in_flight {}\n",
            self.lock().clients.len(),
            self.in_flight()
        )
    }
}

/// `rc_offline` (R5: fail fast, nothing is queued).
fn offline(message: &str) -> ServiceError {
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
        let hub = RcHub::default();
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
}
