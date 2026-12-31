//! Relay request ids (store doc harvis/docs/decisions/axe-tokio-server.md,
//! §2.5, P7): a node that registers with `relay_ids` gets many queries at
//! once, each with a `rid`, and may answer them in any order; a node that
//! does not (released and pilot nodes) keeps the lockstep link, one query
//! at a time and no `rid`. Both are stand-in nodes on a raw WebSocket that
//! answer `tunnel_open` with an error, which the browser sees as a 502.
mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::Duration;

use common::{Server, TOKEN};
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;

const PORTAL: &str = "axe.lan";

fn start(dir: &Path) -> Server {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let config = dir.join("config.toml");
    std::fs::write(
        &config,
        format!(
            "workspace_root = \"{}\"\nlog_dir = \"{}\"\n[server]\ndomain = \"{PORTAL}\"\n\
             [tunnels]\nmax_connections_per_tunnel = 64\nmax_connections = 64\n",
            ws.display(),
            dir.join("logs").display()
        ),
    )
    .unwrap();
    Server::start_with(dir, &config, Some(TOKEN), &[], &[])
}

fn addr(srv: &Server) -> String {
    srv.url.trim_start_matches("http://").to_string()
}

type Ws = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>;

/// Registers node `n1` (with `relay_ids` when `mux`) and opens its link.
fn node(srv: &Server, mux: bool) -> (Ws, Value) {
    let mut body = json!({"id":"n1","generation":""});
    if mux {
        body["relay_ids"] = json!(true);
    }
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
        .unwrap()
        .into_json()
        .unwrap();
    let generation = reg["generation"].as_str().unwrap();
    let mut request = format!(
        "ws://{}/api/dispatcher/connect?id=n1&generation={generation}",
        addr(srv)
    )
    .into_client_request()
    .unwrap();
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let (ws, _) = tungstenite::connect(request).unwrap();
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    }
    (ws, reg)
}

/// A tunnel for a new task and its cookie from the owner hand-off.
fn tunnel(srv: &Server) -> (String, String) {
    let out = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "t",
    ]);
    let task = out
        .split_whitespace()
        .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
        .unwrap()
        .to_string();
    let mut c = srv.cli(&["tunnel", "add", "--owner", common::OWNER, "--json", "3000"]);
    c.env("AXE_TASK", &task).env_remove("AXE_BOT");
    let out = c.output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let t: Value = serde_json::from_slice(&out.stdout).unwrap();
    let id = t["id"].as_str().unwrap().to_string();
    let loc = send(
        srv,
        &format!(
            "GET /tunnel/auth?tunnel={id}&next=/ HTTP/1.1\r\nHost: {PORTAL}\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
        ),
    );
    // A node's key is no visitor's: it is sent to the sign-in, with no code.
    let by_node = send(
        srv,
        &format!(
            "GET /tunnel/auth?tunnel={id}&next=/ HTTP/1.1\r\nHost: {PORTAL}\r\nAuthorization: Bearer {}\r\n\r\n",
            srv.node_key()
        ),
    );
    assert!(
        by_node.contains("/login?next=") && !by_node.contains("code="),
        "{by_node}"
    );
    let code = loc
        .split("code=")
        .nth(1)
        .unwrap()
        .split(['&', '\r'])
        .next()
        .unwrap();
    let set = send(
        srv,
        &format!(
            "GET /__axe_tunnel_auth?code={code}&next=/ HTTP/1.1\r\nHost: t-{id}.{PORTAL}\r\n\r\n"
        ),
    );
    let cookie = set
        .lines()
        .find_map(|l| {
            l.strip_prefix("set-cookie: ")
                .or(l.strip_prefix("Set-Cookie: "))
        })
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    (id, cookie)
}

/// One request; the whole reply (the server closes after it).
fn send(srv: &Server, raw: &str) -> String {
    let mut s = TcpStream::connect(addr(srv)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    s.write_all(raw.as_bytes()).unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

/// `n` tunnel GETs at once, each in its own thread.
fn burst(srv: &Server, id: &str, cookie: &str, n: usize) -> Vec<std::thread::JoinHandle<String>> {
    (0..n)
        .map(|_| {
            let (a, raw) = (
                addr(srv),
                format!("GET / HTTP/1.1\r\nHost: t-{id}.{PORTAL}\r\nCookie: {cookie}\r\n\r\n"),
            );
            std::thread::spawn(move || {
                let mut s = TcpStream::connect(a).unwrap();
                s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
                s.write_all(raw.as_bytes()).unwrap();
                let mut out = String::new();
                s.read_to_string(&mut out).unwrap();
                out
            })
        })
        .collect()
}

/// The next `tunnel_open` query, answering heartbeats on the way.
fn next_open(ws: &mut Ws) -> Value {
    loop {
        let m = ws.read().unwrap();
        if !m.is_text() {
            continue;
        }
        let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
        if q["kind"] == "tunnel_open" {
            return q;
        }
        let mut reply = json!({"ok":true});
        if let Some(rid) = q.get("rid") {
            reply["rid"] = rid.clone();
        }
        ws.send(tungstenite::Message::text(reply.to_string()))
            .unwrap();
    }
}

fn refuse(ws: &mut Ws, q: &Value) {
    let mut reply = json!({"error": format!("refused {}", q["stream"].as_str().unwrap())});
    if let Some(rid) = q.get("rid") {
        reply["rid"] = rid.clone();
    }
    ws.send(tungstenite::Message::text(reply.to_string()))
        .unwrap();
}

/// Every reply is the node's refusal of its own stream: a 502, never
/// "Node busy"; and no stream is refused twice.
fn check(replies: Vec<std::thread::JoinHandle<String>>) {
    let mut streams = std::collections::HashSet::new();
    for r in replies {
        let r = r.join().unwrap();
        assert!(r.starts_with("HTTP/1.1 502 "), "{r}");
        assert!(!r.contains("busy"), "{r}");
        let stream = r.split("refused ").nth(1).unwrap_or_else(|| panic!("{r}"));
        assert!(streams.insert(stream.trim().to_string()), "{r}");
    }
}

/// A node with `relay_ids` has all 32 opens of a burst in flight at once
/// (a lockstep link holds 1 plus 4 queued) and its replies in reverse
/// order reach their callers.
#[test]
fn a_multiplexed_node_takes_a_burst_in_any_order() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path());
    let (mut ws, reg) = node(&srv, true);
    assert_eq!(reg["server"]["relay_ids"], true, "{reg}");
    let (id, cookie) = tunnel(&srv);
    let replies = burst(&srv, &id, &cookie, 32);
    let queries: Vec<Value> = (0..32).map(|_| next_open(&mut ws)).collect();
    let rids: std::collections::HashSet<u64> =
        queries.iter().map(|q| q["rid"].as_u64().unwrap()).collect();
    assert_eq!(rids.len(), 32, "{queries:?}");
    for q in queries.iter().rev() {
        refuse(&mut ws, q);
    }
    check(replies);
    let node: Value = ureq::get(&format!("{}/api/node", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(node["relay_ids"], true, "{node}");
}

/// A node without `relay_ids` (a released or pilot node) gets one query at
/// a time with no `rid`, and a burst still completes: the server retries
/// its full queue instead of failing the browser.
#[test]
fn a_lockstep_node_still_takes_a_burst() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path());
    let (mut ws, reg) = node(&srv, false);
    // A released node ignores what it does not know in the reply.
    assert_eq!(reg["server"]["relay_ids"], true, "{reg}");
    let (id, cookie) = tunnel(&srv);
    let replies = burst(&srv, &id, &cookie, 16);
    for _ in 0..16 {
        let q = next_open(&mut ws);
        assert!(q.get("rid").is_none(), "{q}");
        // Lockstep: nothing else is sent before this reply.
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
            s.set_nonblocking(true).unwrap();
            let mut b = [0u8; 1];
            assert!(s.peek(&mut b).is_err(), "a second query in flight");
            s.set_nonblocking(false).unwrap();
        }
        refuse(&mut ws, &q);
    }
    check(replies);
}
