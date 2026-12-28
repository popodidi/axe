//! The server's tokio front (store doc harvis/docs/decisions/axe-tokio-server.md,
//! P1): Hyper keep-alive, the configured connection cap, a slow core call
//! beside other clients, a write that outlives its client, graceful stop,
//! tunnel hosts on any connection (P3), the runtime metrics, event streams on
//! the runtime (P2), the node's link upgraded on any connection (P4), and
//! chat WebSockets on the hub (P6).
mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

/// A server with `extra` appended to a minimal config.
fn start(dir: &Path, extra: &str) -> Server {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let config = dir.join("config.toml");
    std::fs::write(
        &config,
        format!(
            "workspace_root = \"{}\"\nlog_dir = \"{}\"\npoll_seconds = 1\n{extra}",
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

/// Reads one response off a kept-alive connection: status, head, body.
fn response(r: &mut BufReader<TcpStream>) -> (u16, String, Vec<u8>) {
    let mut head = String::new();
    loop {
        let mut line = String::new();
        assert!(r.read_line(&mut line).unwrap() > 0, "closed after {head:?}");
        if line == "\r\n" {
            break;
        }
        head.push_str(&line);
    }
    let status = head[9..12].parse().unwrap();
    let len: usize = head
        .lines()
        .find_map(|l| l.strip_prefix("Content-Length: "))
        .map_or(0, |n| n.trim().parse().unwrap());
    let mut body = vec![0; len];
    r.read_exact(&mut body).unwrap();
    (status, head, body)
}

/// A client that asks for keep-alive (as browsers do) gets request after
/// request answered on one connection; one that does not gets one response
/// and the close, as before tokio.
#[test]
fn a_kept_alive_connection_serves_request_after_request() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    let conn = TcpStream::connect(addr(&srv)).unwrap();
    conn.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut w = conn.try_clone().unwrap();
    let mut r = BufReader::new(conn);
    for path in ["/healthz", "/api/tasks", "/metrics", "/api/version"] {
        write!(
            w,
            "GET {path} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
        )
        .unwrap();
        let (status, head, _) = response(&mut r);
        assert_eq!(status, 200, "{path}: {head}");
        assert!(!head.contains("Connection: close"), "{head}");
    }
    // A write on the same connection, then a read of what it wrote.
    common::seed_owner_bot(&srv.db, common::OWNER);
    let body = json!({"title":"kept","detail":"","labels":[],"owner":common::OWNER}).to_string();
    write!(
        w,
        "POST /api/tasks HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let (status, _, body) = response(&mut r);
    assert_eq!(status, 201, "{}", String::from_utf8_lossy(&body));
    let id = serde_json::from_slice::<Value>(&body).unwrap()["id"]
        .as_i64()
        .unwrap();
    write!(
        w,
        "GET /api/tasks/{id} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
    )
    .unwrap();
    let (status, head, body) = response(&mut r);
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["title"],
        "kept"
    );
    // No `Connection: keep-alive`: this was the last response.
    assert!(head.contains("Connection: close"), "{head}");
    let mut rest = Vec::new();
    r.read_to_end(&mut rest).unwrap();
    assert!(rest.is_empty());
}

/// Tunnel hosts (P3) and the node's link (P4) are served on any
/// connection: a tunnel host's requests go to the tunnel service and the
/// connection stays open; the link upgrades a kept-alive connection after
/// other requests and speaks the released protocol (a heartbeat query
/// carrying `aborts` and the generation, answered by one text reply).
#[test]
fn tunnel_hosts_and_the_node_link_share_connections() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\ndomain = \"axe.lan\"\n");
    let conn = TcpStream::connect(addr(&srv)).unwrap();
    conn.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut w = conn.try_clone().unwrap();
    let mut r = BufReader::new(conn);
    write!(
        w,
        "GET /healthz HTTP/1.1\r\nHost: axe.lan\r\nConnection: keep-alive\r\n\r\n"
    )
    .unwrap();
    assert_eq!(response(&mut r).0, 200);
    write!(
        w,
        "GET / HTTP/1.1\r\nHost: t-abc.axe.lan\r\nConnection: keep-alive\r\n\r\n"
    )
    .unwrap();
    let (status, head, body) = response(&mut r);
    assert_eq!(status, 404, "{head}");
    assert!(
        String::from_utf8_lossy(&body).contains("unknown tunnel"),
        "{head}"
    );
    assert!(!head.contains("Connection: close"), "{head}");
    write!(
        w,
        "GET /healthz HTTP/1.1\r\nHost: axe.lan\r\nConnection: keep-alive\r\n\r\n"
    )
    .unwrap();
    assert_eq!(response(&mut r).0, 200);
    // Unregistered: refused with a status, the connection kept.
    write!(
        w,
        "GET /api/dispatcher/connect?id=x&generation=y HTTP/1.1\r\nHost: axe.lan\r\nConnection: keep-alive\r\nAuthorization: Bearer {TOKEN}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    )
    .unwrap();
    let (status, head, body) = response(&mut r);
    assert_eq!(status, 400, "{head}");
    assert!(
        String::from_utf8_lossy(&body).contains("stale dispatcher ownership"),
        "{head}"
    );
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"protocol":axe::version::PROTOCOL,"id":"n1","generation":""}))
        .unwrap()
        .into_json()
        .unwrap();
    let generation = reg["generation"].as_str().unwrap().to_string();
    write!(
        w,
        "GET /api/dispatcher/connect?id=n1&generation={generation} HTTP/1.1\r\nHost: axe.lan\r\nAuthorization: Bearer {TOKEN}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    )
    .unwrap();
    let (status, head, _) = response(&mut r);
    assert_eq!(status, 101, "{head}");
    // RFC 6455's sample key and accept.
    assert!(
        head.to_ascii_lowercase()
            .contains("sec-websocket-accept: s3pplmbitxaq9kygzzhzrbk+xoo="),
        "{head}"
    );
    assert!(r.buffer().is_empty());
    let conn = r.into_inner();
    conn.set_read_timeout(Some(Duration::from_secs(20)))
        .unwrap();
    let mut ws =
        tungstenite::WebSocket::from_raw_socket(conn, tungstenite::protocol::Role::Client, None);
    let q: Value = serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(q["kind"], "heartbeat", "{q}");
    assert_eq!(q["dispatcher_generation"], generation.as_str(), "{q}");
    assert!(q["aborts"].is_array(), "{q}");
    ws.send(tungstenite::Message::text(json!({"ok":true}).to_string()))
        .unwrap();
    let d: Value = ureq::get(&format!("{}/api/dispatcher", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(d["connected"], true, "{d}");
    // First on its own connection, a tunnel host is the tunnel site too.
    let mut c = TcpStream::connect(addr(&srv)).unwrap();
    write!(c, "GET / HTTP/1.1\r\nHost: t-abc.axe.lan\r\n\r\n").unwrap();
    let mut reply = String::new();
    c.read_to_string(&mut reply).unwrap();
    assert!(reply.starts_with("HTTP/1.1 404 "), "{reply}");
    assert!(reply.contains("unknown tunnel"), "{reply}");
}

/// `[server] max_connections` caps held connections; the next one gets
/// 503 with `Retry-After`, and a freed slot serves again.
#[test]
fn the_connection_cap_is_configurable() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\nmax_connections = 4\n");
    let held: Vec<TcpStream> = (0..4)
        .map(|_| TcpStream::connect(addr(&srv)).unwrap())
        .collect();
    let deadline = Instant::now() + Duration::from_secs(10);
    let reply = loop {
        let mut probe = TcpStream::connect(addr(&srv)).unwrap();
        probe
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        probe
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut reply = String::new();
        let _ = probe.read_to_string(&mut reply);
        if reply.starts_with("HTTP/1.1 503 ") {
            break reply;
        }
        assert!(Instant::now() < deadline, "never got a 503: {reply}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(reply.contains("\r\nRetry-After: 1\r\n"), "{reply}");
    drop(held);
    let deadline = Instant::now() + Duration::from_secs(10);
    while ureq::get(&format!("{}/healthz", srv.url)).call().is_err() {
        assert!(Instant::now() < deadline, "slots never freed");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A core call that takes 2 s (a form's long poll) holds its own thread:
/// on a one-worker runtime other clients' API calls and event stream are
/// answered meanwhile.
#[test]
fn a_slow_core_call_does_not_stall_other_clients() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(
        dir.path(),
        "[server]\nworkers = 1\n[agents.run]\nharness = \"claude-code\"\ncmd = [\"true\"]\n",
    );
    let _node = srv.dispatcher(&[], &[]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "asks",
        "--state",
        "blocked",
    ]);
    let deadline = Instant::now() + Duration::from_secs(30);
    let chat = srv.form_chat();
    let form = loop {
        let out = srv.run(&[
            "form",
            "ask",
            "--json",
            "--channel",
            "chat",
            "--chat",
            &chat,
            "--task",
            "1",
            "--purpose",
            "slow call",
            "--field",
            "x:secret:required",
        ]);
        if out.status.success() {
            let v: Value = serde_json::from_slice(&out.stdout).unwrap();
            break v["form"].as_str().unwrap().to_string();
        }
        let err = String::from_utf8_lossy(&out.stderr).to_string();
        assert!(Instant::now() < deadline, "form ask: {err}");
        std::thread::sleep(Duration::from_millis(200));
    };
    let url = format!("{}/api/forms/{form}?wait=2", srv.url);
    let slow = std::thread::spawn(move || {
        let t = Instant::now();
        let r = ureq::get(&url)
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .call()
            .unwrap();
        assert_eq!(r.status(), 200);
        t.elapsed()
    });
    std::thread::sleep(Duration::from_millis(200));
    // An event stream's first event, and API reads, while the call waits.
    let t = Instant::now();
    let mut sse = TcpStream::connect(addr(&srv)).unwrap();
    write!(
        sse,
        "GET /api/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
    )
    .unwrap();
    let mut r = BufReader::new(sse.try_clone().unwrap());
    let mut seen = String::new();
    while !seen.contains("event: change") {
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        seen.push_str(&line);
    }
    let first_event = t.elapsed();
    let mut worst = Duration::ZERO;
    for _ in 0..10 {
        let t = Instant::now();
        srv.get("/api/tasks");
        worst = worst.max(t.elapsed());
    }
    let waited = slow.join().unwrap();
    assert!(waited >= Duration::from_millis(1900), "{waited:?}");
    assert!(first_event < Duration::from_millis(500), "{first_event:?}");
    assert!(worst < Duration::from_millis(500), "{worst:?}");
    let _ = sse.shutdown(std::net::Shutdown::Both);
}

/// A client that hangs up right after sending a write still gets the
/// whole write: the action runs to its end on its blocking thread, and only
/// the response is lost.
#[test]
fn a_client_that_hangs_up_leaves_the_whole_write() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    common::seed_owner_bot(&srv.db, "bot:bob");
    let body = json!({
        "title": "gone",
        "detail": "the client left",
        "labels": ["a", "b"],
        "repos": [],
        "owner": "bot:bob",
    })
    .to_string();
    let mut c = TcpStream::connect(addr(&srv)).unwrap();
    write!(
        c,
        "POST /api/tasks HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    c.shutdown(std::net::Shutdown::Both).unwrap();
    drop(c);
    let deadline = Instant::now() + Duration::from_secs(10);
    let tasks = loop {
        let tasks = srv.get("/api/tasks");
        if !tasks.as_array().unwrap().is_empty() {
            break tasks;
        }
        assert!(Instant::now() < deadline, "the write never landed");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(tasks.as_array().unwrap().len(), 1, "{tasks}");
    let id = tasks[0]["id"].as_i64().unwrap();
    let t = srv.get(&format!("/api/tasks/{id}"));
    assert_eq!(t["title"], "gone");
    assert_eq!(t["detail"], "the client left");
    assert_eq!(t["labels"], json!(["a", "b"]));
    assert_eq!(t["owner"], "bot:bob");
    let events = srv.get(&format!("/api/tasks/{id}/events"));
    assert!(!events.as_array().unwrap().is_empty(), "{events}");
}

/// SIGTERM stops the server: it stops accepting, ends kept-alive
/// connections and exits cleanly within the drain window, with an event
/// stream still open.
#[test]
fn stopping_drains_and_exits() {
    let dir = tempfile::tempdir().unwrap();
    let mut srv = start(dir.path(), "");
    let mut sse = TcpStream::connect(addr(&srv)).unwrap();
    write!(
        sse,
        "GET /api/stream HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
    )
    .unwrap();
    let idle = TcpStream::connect(addr(&srv)).unwrap();
    let mut kept = TcpStream::connect(addr(&srv)).unwrap();
    write!(
        kept,
        "GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n"
    )
    .unwrap();
    let mut r = BufReader::new(kept.try_clone().unwrap());
    assert_eq!(response(&mut r).0, 200);
    let t = Instant::now();
    unsafe {
        libc::kill(srv.child.id() as i32, libc::SIGTERM);
    }
    let status = loop {
        if let Some(s) = srv.child.try_wait().unwrap() {
            break s;
        }
        assert!(t.elapsed() < Duration::from_secs(15), "server never exited");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "{status:?}");
    // The kept-alive connection was closed, not left hanging.
    kept.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut rest = Vec::new();
    assert!(kept.read_to_end(&mut rest).is_ok());
    drop((sse, idle));
}

/// `/metrics` carries the runtime, blocking-pool and database-wait families.
#[test]
fn runtime_and_pool_metrics_are_served() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\nworkers = 2\n");
    srv.get("/api/tasks");
    std::thread::sleep(Duration::from_millis(300));
    let body = ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap();
    for family in [
        "axe_blocking_in_flight ",
        "axe_blocking_wait_seconds_count ",
        "axe_blocking_rejected_total 0",
        "axe_db_lock_wait_seconds_count{conn=\"read\"} ",
        "axe_db_lock_wait_seconds_count{conn=\"write\"} ",
        "axe_runtime_lag_seconds_count ",
        "axe_runtime_alive_tasks ",
        "axe_runtime_global_queue_depth ",
        "axe_runtime_workers 2",
    ] {
        assert!(body.contains(family), "{family} missing:\n{body}");
    }
    let lag_ticks: u64 = body
        .lines()
        .find_map(|l| l.strip_prefix("axe_runtime_lag_seconds_count "))
        .unwrap()
        .parse()
        .unwrap();
    assert!(lag_ticks >= 2, "{lag_ticks}");
}

/// `/metrics`'s `axe_connections` gauge.
#[cfg(target_os = "linux")]
fn open_connections(srv: &Server) -> u64 {
    ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("axe_connections "))
        .unwrap()
        .parse()
        .unwrap()
}

/// An open `GET /api/stream` and its bytes up to its first event.
#[cfg(target_os = "linux")]
fn event_stream(srv: &Server) -> (TcpStream, String) {
    let mut s = TcpStream::connect(addr(srv)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(
        s,
        "GET /api/stream HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
    )
    .unwrap();
    let mut seen = Vec::new();
    let mut buf = [0u8; 1024];
    while !String::from_utf8_lossy(&seen).contains("}\n\n") {
        let n = s.read(&mut buf).unwrap();
        assert!(n > 0, "closed after {:?}", String::from_utf8_lossy(&seen));
        seen.extend_from_slice(&buf[..n]);
    }
    (s, String::from_utf8(seen).unwrap())
}

/// Event streams run on the runtime: holding many costs no thread each,
/// they keep their wire format, a change reaches each of them, and a client
/// that closes frees its slot at once, not at the next keepalive write.
#[test]
#[cfg(target_os = "linux")]
fn event_streams_hold_no_thread_and_free_their_slot_on_close() {
    const N: usize = 40;
    let threads = |pid: u32| -> usize {
        std::fs::read_dir(format!("/proc/{pid}/task"))
            .unwrap()
            .count()
    };
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\nworkers = 2\nmax_connections = 64\n");
    let pid = srv.child.id();
    srv.get("/api/tasks");
    let (first, head) = event_stream(&srv);
    assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
    assert!(
        head.contains("\r\nContent-Type: text/event-stream\r\n"),
        "{head}"
    );
    assert!(head.contains("\r\nCache-Control: no-store\r\n"), "{head}");
    let body = head.split_once("\r\n\r\n").unwrap().1;
    // Chunked: the size line, then the first frame.
    assert!(
        body.contains("retry: 3000\n\nevent: change\ndata: {\"seq\":"),
        "{body:?}"
    );
    let before = threads(pid);
    let mut held = vec![first];
    for _ in 1..N {
        held.push(event_stream(&srv).0);
    }
    let after = threads(pid);
    assert!(
        after < before + 5,
        "{N} event streams took threads: {before} -> {after}"
    );
    assert!(open_connections(&srv) >= N as u64);

    // A change reaches every stream.
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "seen",
        "--state",
        "blocked",
    ]);
    for s in held.iter_mut() {
        let mut got = Vec::new();
        let mut buf = [0u8; 256];
        while !String::from_utf8_lossy(&got).contains("event: change\ndata: {\"seq\":") {
            let n = s.read(&mut buf).unwrap();
            assert!(n > 0);
            got.extend_from_slice(&buf[..n]);
        }
    }

    // Closed streams free their slots well before a keepalive (15 s).
    let t = Instant::now();
    for s in held.drain(..) {
        s.shutdown(std::net::Shutdown::Both).unwrap();
    }
    while open_connections(&srv) > 1 {
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "closed streams still hold {} slots",
            open_connections(&srv)
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// An event stream answers with the same statuses as any read: 401
/// without credentials, 404 off the portal's host.
#[test]
fn event_stream_statuses_off_the_happy_path() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\ndomain = \"axe.lan\"\n");
    let status = |host: &str, auth: &str| -> String {
        let mut c = TcpStream::connect(addr(&srv)).unwrap();
        c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(
            c,
            "GET /api/stream HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{auth}\r\n"
        )
        .unwrap();
        let mut r = BufReader::new(c);
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        line
    };
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    assert!(status("axe.lan", "").starts_with("HTTP/1.1 401 "));
    assert!(status("b.axe.lan", &bearer).starts_with("HTTP/1.1 404 "));
    assert!(status("elsewhere.example", &bearer).starts_with("HTTP/1.1 404 "));
    assert!(status("axe.lan", &bearer).starts_with("HTTP/1.1 200 "));
}

/// A `/metrics` sample by its exact name.
#[cfg(target_os = "linux")]
fn metric(srv: &Server, name: &str) -> u64 {
    let body = ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap();
    body.lines()
        .find_map(|l| l.strip_prefix(&format!("{name} ")))
        .unwrap_or_else(|| panic!("no {name}"))
        .parse()
        .unwrap()
}

type Ws = tungstenite::WebSocket<TcpStream>;

/// Opens `GET /api/chat/ws?topic=<topic>` with `headers`: the socket, or
/// the refusal's status.
fn chat_ws(srv: &Server, host: &str, topic: &str, headers: &[(&str, &str)]) -> Result<Ws, u16> {
    use tungstenite::client::IntoClientRequest;
    let s = TcpStream::connect(addr(srv)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut req = format!("ws://{host}/api/chat/ws?topic={topic}")
        .into_client_request()
        .unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(
            tungstenite::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            tungstenite::http::HeaderValue::from_str(v).unwrap(),
        );
    }
    match tungstenite::client(req, s) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            Err(r.status().as_u16())
        }
        Err(e) => panic!("{e}"),
    }
}

/// The next `{"seq":N}` on a chat socket.
#[cfg(target_os = "linux")]
fn chat_seq(ws: &mut Ws) -> u64 {
    loop {
        match ws.read().unwrap() {
            tungstenite::Message::Text(t) => {
                let v: Value = serde_json::from_str(&t).unwrap();
                return v["seq"].as_u64().unwrap();
            }
            tungstenite::Message::Ping(_) | tungstenite::Message::Pong(_) => {}
            m => panic!("unexpected {m:?}"),
        }
    }
}

/// Chat WebSockets on the hub: each gets the change counter first and then
/// every change, holds no thread, and frees its subscription and slot on
/// close.
#[test]
#[cfg(target_os = "linux")]
fn chat_websockets_fan_out_changes_hold_no_thread_and_free_their_slot() {
    const N: usize = 40;
    let threads = |pid: u32| -> usize {
        std::fs::read_dir(format!("/proc/{pid}/task"))
            .unwrap()
            .count()
    };
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\nworkers = 2\nmax_connections = 64\n");
    let pid = srv.child.id();
    let bearer = format!("Bearer {TOKEN}");
    let auth = [("authorization", bearer.as_str())];
    srv.get("/api/tasks");
    let mut held = vec![chat_ws(&srv, "x", "changes", &auth).unwrap()];
    let first = chat_seq(&mut held[0]);
    let before = threads(pid);
    for _ in 1..N {
        let mut ws = chat_ws(&srv, "x", "changes", &auth).unwrap();
        assert_eq!(chat_seq(&mut ws), first);
        held.push(ws);
    }
    let after = threads(pid);
    assert!(
        after < before + 5,
        "{N} chat sockets took threads: {before} -> {after}"
    );
    assert_eq!(metric(&srv, "axe_chat_clients"), N as u64);
    assert_eq!(metric(&srv, "axe_chat_topics"), 1);

    // A change reaches every socket.
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "seen",
        "--state",
        "blocked",
    ]);
    for ws in held.iter_mut() {
        assert!(chat_seq(ws) > first);
    }

    // Closed sockets leave the topic and free their slots.
    let t = Instant::now();
    for mut ws in held.drain(..) {
        ws.close(None).unwrap();
        let _ = ws.flush();
    }
    while metric(&srv, "axe_chat_clients") > 0 || open_connections(&srv) > 1 {
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "closed chat sockets still subscribed or holding slots"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(metric(&srv, "axe_chat_topics"), 0);
    assert_eq!(metric(&srv, "axe_chat_resyncs_total"), 0);
}

/// A chat WebSocket answers like `GET /api/stream` (401, 404 off the
/// portal), refuses another site's page (403), an unknown topic (404) and
/// a plain GET (400).
#[test]
fn chat_websocket_statuses_off_the_happy_path() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\ndomain = \"axe.lan\"\n");
    let bearer = format!("Bearer {TOKEN}");
    let auth = ("authorization", bearer.as_str());
    let status = |host: &str, topic: &str, headers: &[(&str, &str)]| -> u16 {
        chat_ws(&srv, host, topic, headers).map_or_else(|s| s, |_| 101)
    };
    assert_eq!(status("axe.lan", "changes", &[]), 401);
    assert_eq!(status("b.axe.lan", "changes", &[auth]), 404);
    assert_eq!(status("axe.lan", "chat:1", &[auth]), 404);
    assert_eq!(
        status(
            "axe.lan",
            "changes",
            &[auth, ("origin", "https://evil.example")]
        ),
        403
    );
    assert_eq!(
        status("axe.lan", "changes", &[auth, ("origin", "http://axe.lan")]),
        101
    );
    assert_eq!(status("axe.lan", "changes", &[auth]), 101);
    let mut c = TcpStream::connect(addr(&srv)).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(
        c,
        "GET /api/chat/ws?topic=changes HTTP/1.1\r\nHost: axe.lan\r\nConnection: close\r\nAuthorization: {bearer}\r\n\r\n"
    )
    .unwrap();
    let mut line = String::new();
    BufReader::new(c).read_line(&mut line).unwrap();
    assert!(line.starts_with("HTTP/1.1 400 "), "{line}");
}

/// `axe_blocking_in_flight`: requests and transfer pieces on the blocking
/// pool now.
#[cfg(target_os = "linux")]
fn blocking_in_flight(srv: &Server) -> u64 {
    ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("axe_blocking_in_flight "))
        .unwrap()
        .parse()
        .unwrap()
}

/// Transfers (P5): downloads whose clients stop reading and uploads whose
/// clients stop sending hold no thread (the body waits as a task, each
/// chunk read or written on a blocking thread only once it can move), and
/// both carry on intact when their clients do.
#[test]
#[cfg(target_os = "linux")]
fn stalled_transfers_hold_no_thread() {
    const N: usize = 16;
    const BIG: usize = 32 * 1024 * 1024;
    const UP: usize = 1024 * 1024;
    let threads = |pid: u32| -> usize {
        std::fs::read_dir(format!("/proc/{pid}/task"))
            .unwrap()
            .count()
    };
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "[server]\nworkers = 2\nmax_connections = 64\n");
    let pid = srv.child.id();
    let big: Vec<u8> = (0..BIG as u32).map(|i| (i % 251) as u8).collect();
    let path = dir.path().join("big.bin");
    std::fs::write(&path, &big).unwrap();
    let added: Value =
        serde_json::from_str(&srv.ok(&["blob", "add", path.to_str().unwrap(), "--json"])).unwrap();
    let sha = added["sha256"].as_str().unwrap().to_string();
    srv.get("/api/tasks");
    let before = threads(pid);

    // Downloads that read their head and a little, then stop.
    let mut downloads = Vec::new();
    for _ in 0..N {
        let mut s = TcpStream::connect(addr(&srv)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(
            s,
            "GET /api/blobs/{sha} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"
        )
        .unwrap();
        let mut seen = vec![0u8; 4096];
        let n = s.read(&mut seen).unwrap();
        seen.truncate(n);
        assert!(seen.starts_with(b"HTTP/1.1 200 OK\r\n"), "{seen:?}");
        downloads.push((s, seen));
    }
    // Uploads that send their head and a part of the body, then stop.
    let up: Vec<u8> = (0..UP as u32).map(|i| (i % 241) as u8 ^ 0x5a).collect();
    let mut uploads = Vec::new();
    for _ in 0..N {
        let mut s = TcpStream::connect(addr(&srv)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        write!(
            s,
            "POST /api/blobs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\n\
             Content-Type: application/octet-stream\r\nContent-Length: {UP}\r\n\r\n"
        )
        .unwrap();
        s.write_all(&up[..64 * 1024]).unwrap();
        uploads.push(s);
    }
    // The downloads' sockets and bodies fill, the uploads' spools drain:
    // nothing runs on the blocking pool, and its threads that read and
    // wrote the chunks go idle and exit (tokio keeps one 10 s), while a
    // thread per transfer would wait for the 30 s I/O timeout.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(blocking_in_flight(&srv), 0);
    let t = Instant::now();
    loop {
        let after = threads(pid);
        if after < before + 4 {
            break;
        }
        assert!(
            t.elapsed() < Duration::from_secs(20),
            "{N} stalled downloads and {N} stalled uploads hold threads: {before} -> {after}"
        );
        std::thread::sleep(Duration::from_millis(250));
    }
    assert_eq!(blocking_in_flight(&srv), 0);
    assert!(open_connections(&srv) >= 2 * N as u64);

    // A stalled download reads on to its end, intact.
    let (mut s, mut got) = downloads.swap_remove(0);
    let mut buf = vec![0u8; 256 * 1024];
    let body_at = loop {
        if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = s.read(&mut buf).unwrap();
        assert!(n > 0);
        got.extend_from_slice(&buf[..n]);
    };
    let head = String::from_utf8_lossy(&got[..body_at]).to_string();
    assert!(
        head.contains(&format!("\r\nContent-Length: {BIG}\r\n")),
        "{head}"
    );
    assert!(
        head.contains(&format!("\r\nX-Axe-Sha256: {sha}\r\n")),
        "{head}"
    );
    while got.len() - body_at < BIG {
        let n = s.read(&mut buf).unwrap();
        assert!(n > 0, "ended after {} bytes", got.len() - body_at);
        got.extend_from_slice(&buf[..n]);
    }
    assert!(got[body_at..] == big[..], "the download's bytes differ");

    // A stalled upload sends the rest and is stored.
    let mut s = uploads.swap_remove(0);
    s.write_all(&up[64 * 1024..]).unwrap();
    let (status, _, body) = response(&mut BufReader::new(s));
    assert_eq!(status, 201, "{}", String::from_utf8_lossy(&body));
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["sha256"], axe::blob::sha256_hex(&up));
    assert_eq!(v["size"], UP as u64);
}

/// The server process's resident memory, in bytes.
#[cfg(target_os = "linux")]
fn resident(pid: u32) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("VmRSS:"))
        .and_then(|v| v.trim().strip_suffix(" kB"))
        .unwrap()
        .trim()
        .parse::<u64>()
        .unwrap()
        * 1024
}

/// Starts a `POST {path}` whose body is `len` long and sends all of it but
/// the last byte. A refused body may close the connection first.
fn unfinished(srv: &Server, path: &str, headers: &str, len: usize) -> TcpStream {
    let mut s = TcpStream::connect(addr(srv)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    s.set_write_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(
        s,
        "POST {path} HTTP/1.1\r\nHost: x\r\n{headers}Content-Type: application/json\r\nContent-Length: {len}\r\n\r\n"
    )
    .unwrap();
    let _ = s.write_all(&vec![b' '; len - 1]);
    s
}

/// Bodies that never end are not kept in memory for clients with no
/// credential, and each is answered in a bounded time.
#[test]
#[cfg(target_os = "linux")]
fn unfinished_bodies_without_a_credential_keep_memory_flat() {
    const N: usize = 48;
    const MIB: u64 = 1024 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    srv.get("/api/tasks");
    let before = resident(srv.child.id());
    let open: Vec<_> = (0..N)
        .map(|i| {
            let (path, headers) = match i % 3 {
                0 => ("/api/tasks", ""),
                1 => ("/api/tasks", "Authorization: Bearer axe_k_unknown\r\n"),
                _ => ("/api/tokens/pairing/redeem", ""),
            };
            (i % 3, unfinished(&srv, path, headers, 6 * MIB as usize))
        })
        .collect();
    let small = unfinished(&srv, "/login", "", 1024);
    std::thread::sleep(Duration::from_millis(500));
    let after = resident(srv.child.id());
    println!(
        "resident: {} MiB before, {} MiB with {N} unfinished 6 MiB bodies",
        before / MIB,
        after / MIB
    );
    assert!(
        after < before + 64 * MIB,
        "{before} -> {after} bytes resident"
    );
    for (kind, s) in open {
        let want = if kind == 2 { 413 } else { 401 };
        assert_eq!(response(&mut BufReader::new(s)).0, want);
    }
    assert_eq!(response(&mut BufReader::new(small)).0, 408);
}

/// A client with a credential sends up to today's limits, as slowly as it
/// needs: a bearer or a browser session, a large body or a small one that
/// takes longer than an anonymous one may.
#[test]
fn signed_in_bodies_keep_their_size_and_time() {
    const BIG: usize = 7 * 1024 * 1024;
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    common::seed_owner_bot(&srv.db, common::OWNER);
    let r = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    let cookie = r.header("set-cookie").unwrap().split(';').next().unwrap();
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    let session = format!("Cookie: {cookie}\r\n");
    let post = |headers: &str, title: &str, len: usize| {
        let mut body =
            json!({"title": title, "detail": "", "labels": [], "owner": common::OWNER}).to_string();
        body.push_str(&" ".repeat(len.saturating_sub(body.len())));
        let mut s = TcpStream::connect(addr(&srv)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        write!(
            s,
            "POST /api/tasks HTTP/1.1\r\nHost: x\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            body.len()
        )
        .unwrap();
        s.write_all(&body.as_bytes()[..20]).unwrap();
        (s, body)
    };
    let slow = post(&bearer, "slow", 0);
    let big = post(&bearer, "big", BIG);
    let page = post(&session, "page", BIG);
    // A key revoked before its body is in does not work.
    let key = common::key_for(&srv.db, "bot:late");
    let late = post(&format!("Authorization: Bearer {key}\r\n"), "late", BIG);
    std::thread::sleep(Duration::from_millis(500));
    rusqlite::Connection::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE tokens SET revoked_at=1 WHERE principal_id='bot:late'",
            [],
        )
        .unwrap();
    std::thread::sleep(Duration::from_secs(12));
    // A session may not add a task: the gate answers it, once its body is in.
    for ((mut s, body), want) in [(slow, 201), (big, 201), (page, 401), (late, 401)] {
        s.write_all(&body.as_bytes()[20..]).unwrap();
        let (status, _, got) = response(&mut BufReader::new(s));
        assert_eq!(status, want, "{}", String::from_utf8_lossy(&got));
    }
    // A streamed upload past every buffered limit.
    let blob = vec![7u8; 12 * 1024 * 1024];
    let r = ureq::post(&format!("{}/api/blobs", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_bytes(&blob)
        .unwrap();
    assert_eq!(r.status(), 201);
}
