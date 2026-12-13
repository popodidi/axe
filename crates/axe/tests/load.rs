//! Load test, ignored: a scratch `axe server` with `[server] domain` and a
//! real `axe node`, driven to its global connection cap (`[server]
//! max_connections = 256`, the cap before tokio, so runs compare) by portal API
//! and SSE clients and by tunnel HTTP and WebSocket connections through the
//! node to a local app. Prints a table: latency p50/p99, connections held
//! before the first 503, server threads and RSS, and what a client sees at
//! the cap. A second test holds N idle event streams (`AXE_LOAD_SSE`,
//! default 1000 and 10000) and reports RSS and threads per stream. A third
//! holds N chat WebSockets on the `changes` topic (`AXE_LOAD_CHAT`, default
//! 1000 and 10000): RSS and threads per socket, the time from a write to
//! each socket's delta, and a client that stops reading closed with
//! `resync`. Never point it at a live server.
//!
//! ```sh
//! cargo test --release --locked --test load -- --ignored --nocapture --test-threads 1
//! ```
mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axe::tunnel_wire::{self, Activity};
use common::{Server, Worker, TOKEN};
use tungstenite::client::IntoClientRequest;
use tungstenite::Message;

const PORTAL: &str = "axe.lan";
/// Tunnels opened: `[tunnels] max_connections` (64) over
/// `max_connections_per_tunnel` (16).
const TUNNELS: usize = 4;
const PER_TUNNEL: usize = 16;

fn config(dir: &Path) -> std::path::PathBuf {
    config_with(dir, 256)
}

fn config_with(dir: &Path, max_connections: usize) -> std::path::PathBuf {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let path = dir.join("config.toml");
    std::fs::write(
        &path,
        format!(
            "workspace_root = \"{}\"\nlog_dir = \"{}\"\npoll_seconds = 1\n[server]\ndomain = \"{PORTAL}\"\nmax_connections = {max_connections}\n[forms]\nkey_file = \"{}\"\n",
            ws.display(),
            dir.join("logs").display(),
            dir.join("node.key").display()
        ),
    )
    .unwrap();
    path
}

/// `Threads` and `VmRSS` (MiB) of a process.
fn proc_stats(pid: u32) -> (u64, f64) {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let field = |name: &str| -> u64 {
        status
            .lines()
            .find_map(|l| l.strip_prefix(name))
            .unwrap()
            .trim()
            .trim_end_matches("kB")
            .trim()
            .parse()
            .unwrap()
    };
    (field("Threads:"), field("VmRSS:") as f64 / 1024.)
}

fn percentile(sorted: &[Duration], p: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let i = ((sorted.len() as f64 * p).ceil() as usize).clamp(1, sorted.len()) - 1;
    sorted[i].as_secs_f64() * 1000.
}

/// `n` calls of `f` on `conc` threads: the sorted latencies of the calls
/// that returned `expect`, and every status seen.
fn bench(
    n: usize,
    conc: usize,
    expect: u16,
    f: impl Fn() -> u16 + Sync,
) -> (Vec<Duration>, Vec<u16>) {
    let next = AtomicU64::new(0);
    let out = std::sync::Mutex::new((Vec::new(), Vec::new()));
    std::thread::scope(|s| {
        for _ in 0..conc {
            s.spawn(|| {
                while next.fetch_add(1, Ordering::SeqCst) < n as u64 {
                    let t = Instant::now();
                    let status = f();
                    let dt = t.elapsed();
                    let mut o = out.lock().unwrap();
                    if status == expect {
                        o.0.push(dt);
                    }
                    o.1.push(status);
                }
            });
        }
    });
    let (mut ok, statuses) = out.into_inner().unwrap();
    ok.sort();
    (ok, statuses)
}

/// One request on a fresh connection the server closes after the reply:
/// its status and body. A reset or empty reply is status 0.
fn http(
    addr: &str,
    method: &str,
    host: &str,
    target: &str,
    extra: &str,
    body: &str,
) -> (u16, String) {
    let Ok(mut s) = TcpStream::connect(addr) else {
        return (0, String::new());
    };
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let head = format!(
        "{method} {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Length: {}\r\n{extra}\r\n{body}",
        body.len()
    );
    if s.write_all(head.as_bytes()).is_err() {
        return (0, String::new());
    }
    let mut reply = Vec::new();
    let _ = s.read_to_end(&mut reply);
    let reply = String::from_utf8_lossy(&reply).into_owned();
    let status = reply
        .split(' ')
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    let body = reply
        .split_once("\r\n\r\n")
        .map_or("", |(_, b)| b)
        .to_string();
    (status, body)
}

fn bearer() -> String {
    format!("Authorization: Bearer {TOKEN}\r\n")
}

/// The app behind every tunnel: `ok` over HTTP, an echo over WebSocket.
fn app() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    // A real app's backlog (Node's is 511), not std's 128: a burst of
    // node dials past 128 would cost dropped SYNs a 1 s retransmit.
    // SAFETY: listen(2) on the listener's own open fd.
    assert_eq!(
        unsafe { libc::listen(std::os::fd::AsRawFd::as_raw_fd(&l), 1024) },
        0
    );
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            std::thread::spawn(move || {
                let mut w = s.try_clone().unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let act = Activity::new(Duration::from_secs(600));
                let Ok(Some(head)) = tunnel_wire::read_head(&mut r, &act) else {
                    return;
                };
                if let Some(key) = head.get("sec-websocket-key") {
                    let _ = write!(
                        w,
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\n\r\n",
                        tungstenite::handshake::derive_accept_key(key.as_bytes())
                    );
                    let mut ws = tungstenite::WebSocket::from_raw_socket(
                        s,
                        tungstenite::protocol::Role::Server,
                        None,
                    );
                    while let Ok(m) = ws.read() {
                        if m.is_text() && ws.send(m).is_err() {
                            return;
                        }
                    }
                } else {
                    let _ = w.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    );
                }
            });
        }
    });
    port
}

/// A browser's cookie jar, enough for the portal sign-in and the tunnel
/// hand-off (host-only and `Domain` cookies).
#[derive(Default, Clone)]
struct Jar(Vec<(String, String, String, bool)>);

impl Jar {
    fn header(&self, host: &str) -> String {
        let c: Vec<String> = self
            .0
            .iter()
            .filter(|(h, _, _, d)| h == host || (*d && host.ends_with(&format!(".{h}"))))
            .map(|(_, n, v, _)| format!("{n}={v}"))
            .collect();
        if c.is_empty() {
            String::new()
        } else {
            format!("Cookie: {}\r\n", c.join("; "))
        }
    }

    fn store(&mut self, host: &str, set_cookie: &str) {
        let mut parts = set_cookie.split(';');
        let (name, value) = parts.next().unwrap().trim().split_once('=').unwrap();
        let (mut h, mut d) = (host.to_string(), false);
        for attr in parts.map(str::trim) {
            if let Some(v) = attr
                .strip_prefix("Domain=")
                .or(attr.strip_prefix("domain="))
            {
                h = v.trim_start_matches('.').to_string();
                d = true;
            }
        }
        self.0
            .retain(|(hh, n, _, dd)| !(n == name && *hh == h && *dd == d));
        self.0.push((h, name.into(), value.into(), d));
    }

    /// A top-level navigation following redirects: the last status.
    fn navigate(&mut self, addr: &str, url: &str) -> u16 {
        let mut url = url.to_string();
        for _ in 0..10 {
            let rest = url.strip_prefix("http://").unwrap();
            let (host, target) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            let target = if target.is_empty() { "/" } else { target };
            let mut s = TcpStream::connect(addr).unwrap();
            write!(
                s,
                "GET {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\nAccept: text/html\r\n{}\r\n",
                self.header(host)
            )
            .unwrap();
            let mut r = BufReader::new(s);
            let act = Activity::new(Duration::from_secs(30));
            let head = tunnel_wire::read_head(&mut r, &act).unwrap().unwrap();
            let status = head.status().unwrap();
            for (k, v) in &head.headers {
                if k.eq_ignore_ascii_case("set-cookie") {
                    self.store(host, v);
                }
            }
            if !matches!(status, 301 | 302 | 303 | 307) {
                return status;
            }
            let loc = head.get("location").unwrap().to_string();
            url = if loc.starts_with('/') {
                format!("http://{host}{loc}")
            } else {
                loc
            };
        }
        panic!("redirect loop at {url}");
    }
}

fn websocket(addr: &str, host: &str, jar: &Jar) -> Result<tungstenite::WebSocket<TcpStream>, u16> {
    let mut req = format!("ws://{host}/").into_client_request().unwrap();
    let h = req.headers_mut();
    h.insert("Origin", format!("http://{host}").parse().unwrap());
    let cookie = jar.header(host);
    if let Some(v) = cookie.strip_prefix("Cookie: ") {
        h.insert("Cookie", v.trim_end().parse().unwrap());
    }
    let s = TcpStream::connect(addr).map_err(|_| 0u16)?;
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    match tungstenite::client(req, s) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            Err(r.status().as_u16())
        }
        Err(_) => Err(0),
    }
}

/// An open `/api/stream` client; counts the `change` events it reads.
fn sse(addr: &str, seen: &Arc<AtomicU64>) -> Result<TcpStream, (u16, String)> {
    let mut s = TcpStream::connect(addr).map_err(|_| (0, String::new()))?;
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(
        s,
        "GET /api/stream HTTP/1.1\r\nHost: {PORTAL}\r\nAccept: text/event-stream\r\n{}\r\n",
        bearer()
    )
    .map_err(|_| (0, String::new()))?;
    let mut r = BufReader::new(s.try_clone().unwrap());
    let mut line = String::new();
    if r.read_line(&mut line).is_err() || line.is_empty() {
        return Err((0, String::new()));
    }
    let status: u16 = line
        .split(' ')
        .nth(1)
        .and_then(|c| c.parse().ok())
        .unwrap_or(0);
    if status != 200 {
        let mut rest = String::new();
        let _ = r.read_to_string(&mut rest);
        let body = rest
            .split_once("\r\n\r\n")
            .map_or("", |(_, b)| b)
            .trim()
            .to_string();
        return Err((status, body));
    }
    let seen = Arc::clone(seen);
    std::thread::spawn(move || {
        let mut line = String::new();
        loop {
            line.clear();
            match r.read_line(&mut line) {
                Ok(0) => return,
                Ok(_) if line.starts_with("event: change") => {
                    seen.fetch_add(1, Ordering::SeqCst);
                }
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(_) => return,
            }
        }
    });
    Ok(s)
}

fn scrape(addr: &str, name: &str) -> String {
    let (_, body) = http(addr, "GET", PORTAL, "/metrics", "", "");
    body.lines()
        .find_map(|l| l.strip_prefix(&format!("{name} ")))
        .unwrap_or("?")
        .to_string()
}

/// The bucket bound under which `p` of histogram `name`'s observations fall
/// (Prometheus `le` buckets), in milliseconds, with the count.
fn scrape_quantile(addr: &str, name: &str, p: f64) -> String {
    let (_, body) = http(addr, "GET", PORTAL, "/metrics", "", "");
    let count: f64 = body
        .lines()
        .find_map(|l| l.strip_prefix(&format!("{name}_count ")))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0.0);
    let prefix = format!("{name}_bucket{{le=\"");
    let bound = body
        .lines()
        .filter_map(|l| l.strip_prefix(&prefix))
        .filter_map(|l| l.split_once("\"} "))
        .find(|(_, n)| n.parse::<f64>().unwrap_or(0.0) >= count * p)
        .map_or("?".to_string(), |(le, _)| match le.parse::<f64>() {
            Ok(s) => format!("<= {} ms", s * 1000.0),
            Err(_) => le.to_string(),
        });
    format!("{bound} (of {count} ticks)")
}

struct Report(Vec<[String; 3]>);

impl Report {
    fn row(&mut self, what: &str, value: impl std::fmt::Display, note: impl std::fmt::Display) {
        let r = [what.to_string(), value.to_string(), note.to_string()];
        eprintln!("| {} | {} | {} |", r[0], r[1], r[2]);
        self.0.push(r);
    }

    fn latency(&mut self, what: &str, (ok, statuses): &(Vec<Duration>, Vec<u16>)) {
        let mut other: std::collections::BTreeMap<u16, usize> = Default::default();
        for s in statuses {
            *other.entry(*s).or_default() += 1;
        }
        self.row(
            what,
            format!(
                "p50 {:.1} ms, p99 {:.1} ms",
                percentile(ok, 0.5),
                percentile(ok, 0.99)
            ),
            format!("n={} statuses {other:?}", statuses.len()),
        );
    }
}

#[test]
#[ignore = "load test: cargo test --release --test load -- --ignored --nocapture"]
fn load_portal_and_tunnels_to_the_connection_cap() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = config(dir.path());
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    let pid = srv.child.id();
    let addr = srv.url.trim_start_matches("http://").to_string();
    let node: Worker = srv.dispatcher(&[], &[]);
    let deadline = Instant::now() + Duration::from_secs(30);
    while srv.get("/api/dispatcher")["connected"] != true {
        assert!(Instant::now() < deadline, "the node never connected");
        std::thread::sleep(Duration::from_millis(100));
    }
    let mut rep = Report(Vec::new());
    eprintln!("| Measure | Value | Note |\n|---|---|---|");
    let (t, rss) = proc_stats(pid);
    rep.row(
        "server idle",
        format!("{t} threads, {rss:.1} MiB RSS"),
        format!("axe_connections {}", scrape(&addr, "axe_connections")),
    );

    // Tunnels to one app, and a browser signed in to each.
    let port = app();
    let mut jar = Jar::default();
    let link = srv.ok(&["web", "login-link"]);
    let link = link
        .split_whitespace()
        .find(|w| w.starts_with("http"))
        .unwrap();
    jar.navigate(&addr, link);
    let hosts: Vec<String> = (0..TUNNELS)
        .map(|_| {
            let out = srv.ok(&[
                "task",
                "add",
                "--owner",
                common::OWNER,
                "--project",
                "p",
                "--title",
                "owns a tunnel",
            ]);
            let n = out
                .split_whitespace()
                .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
                .unwrap()
                .to_string();
            srv.ok(&["task", "set", &n, "--state", "blocked"]);
            let out = srv
                .cli(&["tunnel", "add", "--owner", common::OWNER, &port.to_string()])
                .env("AXE_TASK", &n)
                .env_remove("AXE_BOT")
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
            let url = String::from_utf8(out.stdout).unwrap().trim().to_string();
            assert_eq!(jar.navigate(&addr, &url), 200, "{url}");
            url.trim_start_matches("http://")
                .trim_end_matches('/')
                .to_string()
        })
        .collect();

    // Unloaded latency, 8 clients at a time, a new connection per request.
    let api = || http(&addr, "GET", PORTAL, "/api/tasks", &bearer(), "").0;
    rep.latency("portal GET /api/tasks, idle", &bench(400, 8, 200, api));
    let cookie = jar.header(&hosts[0]);
    let tunnel_get = || http(&addr, "GET", &hosts[0], "/", &cookie, "").0;
    rep.latency("tunnel HTTP GET, idle", &bench(400, 8, 200, tunnel_get));
    // A WebSocket that is opened (101) can still be closed before its first
    // frame: counted as status 0, not as a latency.
    let ws_open = || match websocket(&addr, &hosts[0], &jar) {
        Ok(mut ws) => {
            let ok = echo(&mut ws);
            let _ = ws.close(None);
            if ok {
                101
            } else {
                0
            }
        }
        Err(s) => s,
    };
    rep.latency(
        "tunnel WebSocket open + echo, idle",
        &bench(200, 4, 101, ws_open),
    );

    // Every tunnel WebSocket the tunnel caps allow, held open (one that
    // fails its first echo is retried).
    let mut sockets = Vec::new();
    let mut lost = 0;
    let t = Instant::now();
    for (i, h) in hosts.iter().enumerate() {
        while sockets.len() < PER_TUNNEL * (i + 1) {
            match websocket(&addr, h, &jar) {
                Ok(mut ws) => {
                    if echo(&mut ws) {
                        sockets.push(ws);
                    } else {
                        lost += 1;
                    }
                }
                Err(s) => panic!("websocket under the tunnel cap: {s}"),
            }
        }
    }
    let opened = t.elapsed();
    std::thread::sleep(Duration::from_millis(200));
    let busy = websocket(&addr, &hosts[0], &jar).err();
    let gauge = scrape(&addr, "axe_connections");
    let (t, rss) = proc_stats(pid);
    rep.row(
        &format!("{} tunnel WebSockets held", sockets.len()),
        format!("{t} threads, {rss:.1} MiB RSS"),
        format!(
            "opened in {:.0} ms ({lost} closed before the first frame, retried); axe_connections {gauge}; next WebSocket: {busy:?}",
            opened.as_secs_f64() * 1000.
        ),
    );
    let mut echoes = Vec::new();
    for ws in sockets.iter_mut() {
        let t = Instant::now();
        assert!(echo(ws), "a held WebSocket closed");
        echoes.push(t.elapsed());
    }
    echoes.sort();
    rep.latency(
        "echo on each held WebSocket",
        &(echoes.clone(), vec![101; echoes.len()]),
    );

    // Portal SSE clients until the server answers 503.
    let seen = Arc::new(AtomicU64::new(0));
    let mut streams = Vec::new();
    let refused = loop {
        match sse(&addr, &seen) {
            Ok(s) => streams.push(s),
            Err(e) => break e,
        }
        assert!(streams.len() < 400, "no cap reached");
    };
    let (t, rss) = proc_stats(pid);
    rep.row(
        "at the cap",
        format!("{t} threads, {rss:.1} MiB RSS"),
        format!(
            "{} SSE + {} WebSockets held; next SSE got {} {:?}",
            streams.len(),
            sockets.len(),
            refused.0,
            refused.1
        ),
    );
    // What a client sees at the cap.
    let (s, body) = http(&addr, "GET", PORTAL, "/", "", "");
    rep.row("portal page at the cap", s, format!("{:?}", body.trim()));
    let (s, _) = http(&addr, "GET", &hosts[1], "/", &jar.header(&hosts[1]), "");
    rep.row("tunnel HTTP at the cap", s, "");
    rep.latency(
        "200 connections at the cap (16 at a time)",
        &bench(200, 16, 503, || {
            http(&addr, "GET", PORTAL, "/api/tasks", &bearer(), "").0
        }),
    );

    // Free 16 slots; the portal under ~240 held connections.
    // Before tokio's event streams (P2), a stream only noticed its client
    // left when a keepalive write failed (about 30 s); now at once.
    for s in streams.drain(streams.len() - 16..) {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
    let t = Instant::now();
    while http(&addr, "GET", PORTAL, "/healthz", "", "").0 != 200 {
        assert!(t.elapsed() < Duration::from_secs(60), "slots never freed");
        std::thread::sleep(Duration::from_millis(100));
    }
    rep.row(
        "16 SSE clients closed: first 200 after",
        format!("{:.1} s", t.elapsed().as_secs_f64()),
        "closed streams free their slots (pre-P2: on the next failed keepalive write)",
    );
    std::thread::sleep(Duration::from_secs(1));
    rep.row(
        "node connected after the cap",
        srv_get_connected(&addr),
        "/api/dispatcher, 16 slots freed",
    );
    rep.latency(
        &format!(
            "portal GET /api/tasks, {} SSE + {} WS held",
            streams.len(),
            sockets.len()
        ),
        &bench(400, 8, 200, api),
    );
    // A change fans out to every SSE client.
    let mut fanout = Vec::new();
    for i in 0..20 {
        let before = seen.load(Ordering::SeqCst);
        let t = Instant::now();
        let (s, _) = http(
            &addr,
            "POST",
            PORTAL,
            "/api/tasks",
            &format!("{}Content-Type: application/json\r\n", bearer()),
            &format!("{{\"project\":\"p\",\"title\":\"load {i}\",\"detail\":\"\",\"state\":\"blocked\"}}"),
        );
        assert!((200..300).contains(&s), "task add: {s}");
        let want = before + streams.len() as u64;
        while seen.load(Ordering::SeqCst) < want && t.elapsed() < Duration::from_secs(10) {
            std::thread::sleep(Duration::from_millis(1));
        }
        fanout.push(t.elapsed());
        std::thread::sleep(Duration::from_millis(100));
    }
    fanout.sort();
    rep.latency(
        &format!(
            "task add until all {} SSE clients got the change",
            streams.len()
        ),
        &(fanout.clone(), vec![200; fanout.len()]),
    );
    let tunnel_get = || http(&addr, "GET", &hosts[1], "/", &jar.header(&hosts[1]), "").0;
    rep.latency(
        "tunnel HTTP GET, tunnel caps full",
        &bench(50, 4, 200, tunnel_get),
    );

    // Release everything.
    for s in streams {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
    drop(sockets);
    std::thread::sleep(Duration::from_secs(2));
    let (t, rss) = proc_stats(pid);
    rep.row(
        "after release",
        format!("{t} threads, {rss:.1} MiB RSS"),
        format!(
            "axe_connections {}, axe_connections_rejected_total {}, node connected {}",
            scrape(&addr, "axe_connections"),
            scrape(&addr, "axe_connections_rejected_total"),
            srv_get_connected(&addr)
        ),
    );
    // The async runtime's canary over the whole run (no such metric before
    // tokio: "?").
    rep.row(
        "runtime lag p99",
        scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
        format!(
            "p50 {}; axe_blocking_rejected_total {}",
            scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5),
            scrape(&addr, "axe_blocking_rejected_total")
        ),
    );
    drop(node);
    assert!(!rep.0.is_empty());
}

/// One idle `/api/stream` client: its socket, non-blocking once the first
/// event is in.
fn idle_sse(addr: &str) -> Result<TcpStream, String> {
    let mut s = TcpStream::connect(addr).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(
        s,
        "GET /api/stream HTTP/1.1\r\nHost: {PORTAL}\r\nAccept: text/event-stream\r\n{}\r\n",
        bearer()
    )
    .map_err(|e| e.to_string())?;
    let mut got = Vec::new();
    let mut buf = [0u8; 512];
    while !String::from_utf8_lossy(&got).contains("}\n\n") {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => return Err(String::from_utf8_lossy(&got).into_owned()),
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    }
    if !got.starts_with(b"HTTP/1.1 200 ") {
        return Err(String::from_utf8_lossy(&got).into_owned());
    }
    s.set_nonblocking(true).unwrap();
    Ok(s)
}

/// Reads what each stream has; returns how many got a `change` event.
fn sweep(streams: &mut [TcpStream], got: &mut [bool]) -> usize {
    let mut buf = [0u8; 512];
    for (s, g) in streams.iter_mut().zip(got.iter_mut()) {
        while let Ok(n) = s.read(&mut buf) {
            if n == 0 {
                break;
            }
            if String::from_utf8_lossy(&buf[..n]).contains("event: change") {
                *g = true;
            }
        }
    }
    got.iter().filter(|g| **g).count()
}

/// N idle portal event streams held at once (P2's 10k target): RSS and
/// threads per stream, 503s, API latency and change fan-out while they are
/// held, and how fast closed streams free their slots.
#[test]
#[ignore = "load test: cargo test --release --test load -- --ignored --nocapture"]
fn load_idle_event_streams() {
    let sizes: Vec<usize> = std::env::var("AXE_LOAD_SSE")
        .unwrap_or_else(|_| "1000,10000".into())
        .split(',')
        .map(|n| n.trim().parse().unwrap())
        .collect();
    let mut rep = Report(Vec::new());
    eprintln!("| Measure | Value | Note |\n|---|---|---|");
    for n in sizes {
        let dir = tempfile::tempdir().unwrap();
        let cfg = config_with(dir.path(), n + 256);
        let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
        let pid = srv.child.id();
        let addr = srv.url.trim_start_matches("http://").to_string();
        // Warm: one stream and a few API calls, so the base holds the
        // runtime's buffers and pools.
        let warm = idle_sse(&addr).unwrap();
        let api = || http(&addr, "GET", PORTAL, "/api/tasks", &bearer(), "").0;
        let base_api = bench(400, 8, 200, api);
        std::thread::sleep(Duration::from_secs(1));
        let (t0, rss0) = proc_stats(pid);
        rep.row(
            &format!("N={n}: server before"),
            format!("{t0} threads, {rss0:.1} MiB RSS"),
            "1 stream held",
        );
        rep.latency(
            &format!("N={n}: portal GET /api/tasks, 1 stream"),
            &base_api,
        );
        let t = Instant::now();
        let mut streams = Vec::with_capacity(n);
        let mut refused: std::collections::BTreeMap<String, usize> = Default::default();
        while streams.len() < n {
            match idle_sse(&addr) {
                Ok(s) => streams.push(s),
                Err(e) => {
                    let what = e.lines().next().unwrap_or("closed").to_string();
                    *refused.entry(what).or_default() += 1;
                    assert!(refused.values().sum::<usize>() < 100, "{refused:?}");
                }
            }
        }
        let opened = t.elapsed();
        std::thread::sleep(Duration::from_secs(1));
        let (t1, rss1) = proc_stats(pid);
        rep.row(
            &format!("N={n}: streams held"),
            format!("{t1} threads, {rss1:.1} MiB RSS"),
            format!(
                "opened in {:.1} s; refused {refused:?}; axe_connections {}",
                opened.as_secs_f64(),
                scrape(&addr, "axe_connections")
            ),
        );
        // Past a keepalive, so every stream has written since it opened.
        std::thread::sleep(Duration::from_secs(16));
        let (t2, rss2) = proc_stats(pid);
        rep.row(
            &format!("N={n}: held past a keepalive"),
            format!("{t2} threads, {rss2:.1} MiB RSS"),
            format!(
                "{:.1} KiB RSS and {:.3} threads per stream",
                (rss2 - rss0) * 1024. / n as f64,
                (t2 as f64 - t0 as f64) / n as f64
            ),
        );
        rep.latency(
            &format!("N={n}: portal GET /api/tasks, {n} streams held"),
            &bench(400, 8, 200, api),
        );
        // A change reaches every stream.
        let mut got = vec![false; n];
        sweep(&mut streams, &mut got);
        got.fill(false);
        let mut fanout = Vec::new();
        for i in 0..5 {
            got.fill(false);
            let t = Instant::now();
            let (s, _) = http(
                &addr,
                "POST",
                PORTAL,
                "/api/tasks",
                &format!("{}Content-Type: application/json\r\n", bearer()),
                &format!("{{\"title\":\"load {i}\",\"detail\":\"\",\"state\":\"blocked\"}}"),
            );
            assert!((200..300).contains(&s), "task add: {s}");
            while sweep(&mut streams, &mut got) < n && t.elapsed() < Duration::from_secs(30) {}
            assert_eq!(got.iter().filter(|g| **g).count(), n, "fan-out incomplete");
            fanout.push(t.elapsed());
            std::thread::sleep(Duration::from_millis(200));
        }
        fanout.sort();
        rep.latency(
            &format!("N={n}: task add until all {n} streams got the change"),
            &(fanout.clone(), vec![200; fanout.len()]),
        );
        // Closed streams free their slots.
        let t = Instant::now();
        for s in streams.drain(..) {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
        let freed = loop {
            let open: u64 = scrape(&addr, "axe_connections").parse().unwrap_or(u64::MAX);
            if open <= 2 || t.elapsed() > Duration::from_secs(60) {
                break open;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        std::thread::sleep(Duration::from_secs(1));
        let (t3, rss3) = proc_stats(pid);
        rep.row(
            &format!("N={n}: all closed"),
            format!(
                "axe_connections {freed} after {:.2} s",
                t.elapsed().as_secs_f64()
            ),
            format!(
                "{t3} threads, {rss3:.1} MiB RSS; axe_connections_rejected_total {}",
                scrape(&addr, "axe_connections_rejected_total")
            ),
        );
        rep.row(
            &format!("N={n}: runtime lag p99"),
            scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
            format!(
                "p50 {}; axe_blocking_rejected_total {}",
                scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5),
                scrape(&addr, "axe_blocking_rejected_total")
            ),
        );
        drop(warm);
    }
    assert!(!rep.0.is_empty());
}

/// A chat WebSocket on the `changes` topic.
fn chat_open(addr: &str) -> Result<tungstenite::WebSocket<TcpStream>, String> {
    let s = TcpStream::connect(addr).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    let mut req = format!("ws://{PORTAL}/api/chat/ws?topic=changes")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    Ok(tungstenite::client(req, s).map_err(|e| e.to_string())?.0)
}

/// [`chat_open`] with its first delta read.
fn chat_ws(addr: &str) -> Result<(tungstenite::WebSocket<TcpStream>, u64), String> {
    let mut ws = chat_open(addr)?;
    let seq = chat_seq(&mut ws).map_err(|e| e.to_string())?;
    Ok((ws, seq))
}

/// The next `{"seq":N}` on a chat socket.
fn chat_seq(ws: &mut tungstenite::WebSocket<TcpStream>) -> tungstenite::Result<u64> {
    loop {
        if let Message::Text(t) = ws.read()? {
            let v: serde_json::Value = serde_json::from_str(&t).unwrap();
            return Ok(v["seq"].as_u64().unwrap());
        }
    }
}

/// `POST /api/tasks`: one committed change.
fn task_add(addr: &str, title: &str) -> u16 {
    http(
        addr,
        "POST",
        PORTAL,
        "/api/tasks",
        &format!("{}Content-Type: application/json\r\n", bearer()),
        &format!("{{\"title\":\"{title}\",\"detail\":\"\",\"state\":\"blocked\"}}"),
    )
    .0
}

/// Chat WebSockets on the hub (P6): N sockets held on the `changes` topic
/// (RSS and threads per socket), the time from a write's request to each
/// socket's delta (one reader thread per socket up to 2000, else a sweep),
/// the API beside them, and a client that stops reading, which is closed
/// with `resync` (4000) once it is 256 deltas behind.
#[test]
#[ignore = "load test: cargo test --release --test load -- --ignored --nocapture"]
fn load_chat_fan_out() {
    let sizes: Vec<usize> = std::env::var("AXE_LOAD_CHAT")
        .unwrap_or_else(|_| "1000,10000".into())
        .split(',')
        .map(|n| n.trim().parse().unwrap())
        .collect();
    let rounds: usize = std::env::var("AXE_LOAD_CHAT_ROUNDS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(20);
    let mut rep = Report(Vec::new());
    eprintln!("| Measure | Value | Note |\n|---|---|---|");
    for n in sizes {
        let dir = tempfile::tempdir().unwrap();
        let cfg = config_with(dir.path(), n + 256);
        let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
        let pid = srv.child.id();
        let addr = srv.url.trim_start_matches("http://").to_string();
        let warm = chat_ws(&addr).unwrap();
        let api = || http(&addr, "GET", PORTAL, "/api/tasks", &bearer(), "").0;
        bench(400, 8, 200, api);
        std::thread::sleep(Duration::from_secs(1));
        let (t0, rss0) = proc_stats(pid);
        rep.row(
            &format!("N={n}: server before"),
            format!("{t0} threads, {rss0:.1} MiB RSS"),
            "1 chat socket held",
        );
        let t = Instant::now();
        let mut socks = Vec::with_capacity(n);
        let mut refused: std::collections::BTreeMap<String, usize> = Default::default();
        while socks.len() < n {
            match chat_ws(&addr) {
                Ok((ws, _)) => socks.push(ws),
                Err(e) => {
                    *refused.entry(e).or_default() += 1;
                    assert!(refused.values().sum::<usize>() < 100, "{refused:?}");
                }
            }
        }
        let opened = t.elapsed();
        // Past a ping (30 s), so every socket has written and read since.
        std::thread::sleep(Duration::from_secs(31));
        let (t1, rss1) = proc_stats(pid);
        rep.row(
            &format!("N={n}: sockets held past a ping"),
            format!("{t1} threads, {rss1:.1} MiB RSS"),
            format!(
                "{:.1} KiB RSS and {:.3} threads per socket; opened in {:.1} s; refused {refused:?}; axe_chat_clients {}",
                (rss1 - rss0) * 1024. / n as f64,
                (t1 as f64 - t0 as f64) / n as f64,
                opened.as_secs_f64(),
                scrape(&addr, "axe_chat_clients")
            ),
        );
        rep.latency(
            &format!("N={n}: portal GET /api/tasks, {n} sockets held"),
            &bench(400, 8, 200, api),
        );

        // Write -> delta at every socket, `rounds` times.
        let round = Arc::new(AtomicU64::new(0));
        let got = Arc::new(AtomicU64::new(0));
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let arrivals = Arc::new(std::sync::Mutex::new(Vec::<(u64, Instant)>::new()));
        let per_socket = n <= 2000;
        let groups: Vec<Vec<_>> = if per_socket {
            socks.drain(..).map(|s| vec![s]).collect()
        } else {
            let k = 16;
            let mut g: Vec<Vec<_>> = (0..k).map(|_| Vec::new()).collect();
            for (i, s) in socks.drain(..).enumerate() {
                g[i % k].push(s);
            }
            g
        };
        let readers: Vec<_> = groups
            .into_iter()
            .map(|mut group| {
                let (round, got, done, arrivals) = (
                    Arc::clone(&round),
                    Arc::clone(&got),
                    Arc::clone(&done),
                    Arc::clone(&arrivals),
                );
                std::thread::spawn(move || {
                    let mut seen = vec![0u64; group.len()];
                    for ws in &mut group {
                        let s = ws.get_mut();
                        if per_socket {
                            s.set_read_timeout(Some(Duration::from_millis(200)))
                                .unwrap();
                        } else {
                            s.set_nonblocking(true).unwrap();
                        }
                    }
                    while !done.load(Ordering::SeqCst) {
                        let mut idle = true;
                        for (ws, seen) in group.iter_mut().zip(seen.iter_mut()) {
                            match ws.read() {
                                Ok(Message::Text(_)) => {
                                    idle = false;
                                    let at = Instant::now();
                                    let r = round.load(Ordering::SeqCst);
                                    if r > *seen {
                                        *seen = r;
                                        arrivals.lock().unwrap().push((r, at));
                                        got.fetch_add(1, Ordering::SeqCst);
                                    }
                                }
                                Ok(_) => idle = false,
                                Err(tungstenite::Error::Io(e))
                                    if matches!(
                                        e.kind(),
                                        std::io::ErrorKind::WouldBlock
                                            | std::io::ErrorKind::TimedOut
                                    ) => {}
                                Err(e) => panic!("chat socket failed: {e}"),
                            }
                        }
                        if idle && !per_socket {
                            std::thread::sleep(Duration::from_micros(200));
                        }
                    }
                    group
                })
            })
            .collect();
        let mut starts = Vec::new();
        let mut adds = Vec::new();
        let mut incomplete = 0;
        for i in 1..=rounds as u64 {
            got.store(0, Ordering::SeqCst);
            round.store(i, Ordering::SeqCst);
            let t = Instant::now();
            starts.push(t);
            assert!((200..300).contains(&task_add(&addr, &format!("chat {i}"))));
            adds.push(t.elapsed());
            while got.load(Ordering::SeqCst) < n as u64 {
                if t.elapsed() > Duration::from_secs(30) {
                    incomplete += 1;
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        done.store(true, Ordering::SeqCst);
        for r in readers {
            socks.extend(r.join().unwrap());
        }
        let mut lat: Vec<Duration> = arrivals
            .lock()
            .unwrap()
            .iter()
            .map(|(r, at)| at.duration_since(starts[*r as usize - 1]))
            .collect();
        lat.sort();
        let samples = lat.len();
        adds.sort();
        rep.row(
            &format!("N={n}: write -> delta at each socket"),
            format!(
                "p50 {:.1} ms, p99 {:.1} ms, max {:.1} ms",
                percentile(&lat, 0.5),
                percentile(&lat, 0.99),
                lat.last().map_or(f64::NAN, |d| d.as_secs_f64() * 1000.)
            ),
            format!(
                "{samples} deltas of {} ({rounds} writes x {n}); {} rounds incomplete; reader {}; the write itself p50 {:.1} ms, p99 {:.1} ms",
                rounds * n,
                incomplete,
                if per_socket { "thread per socket" } else { "16-thread sweep" },
                percentile(&adds, 0.5),
                percentile(&adds, 0.99)
            ),
        );

        rep.row(
            &format!("N={n}: runtime lag p99, sockets held"),
            scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
            format!(
                "p50 {}",
                scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5)
            ),
        );
        // Closed sockets leave the topic and free their slots (the
        // warm one too: an unread socket would fall behind in the bursts).
        drop(warm);
        let t = Instant::now();
        for mut ws in socks.drain(..) {
            let _ = ws.get_mut().set_nonblocking(false);
            let _ = ws.get_mut().shutdown(std::net::Shutdown::Both);
        }
        let freed = loop {
            let open: u64 = scrape(&addr, "axe_chat_clients")
                .parse()
                .unwrap_or(u64::MAX);
            if open == 0 || t.elapsed() > Duration::from_secs(60) {
                break open;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        rep.row(
            &format!("N={n}: all closed"),
            format!(
                "axe_chat_clients {freed} after {:.2} s",
                t.elapsed().as_secs_f64()
            ),
            format!(
                "axe_connections {}; axe_chat_topics {}",
                scrape(&addr, "axe_connections"),
                scrape(&addr, "axe_chat_topics")
            ),
        );
        // A client that stops reading, alone on the topic: closed with
        // resync once it is more than the queue behind.
        let mut slow = chat_open(&addr).unwrap();
        let resyncs = |a: &str| scrape(a, "axe_chat_resyncs_total");
        let t = Instant::now();
        let writes = AtomicU64::new(0);
        std::thread::scope(|sc| {
            for _ in 0..8 {
                sc.spawn(|| {
                    while resyncs(&addr) == "0" && t.elapsed() < Duration::from_secs(120) {
                        for _ in 0..20 {
                            let i = writes.fetch_add(1, Ordering::SeqCst);
                            task_add(&addr, &format!("burst {i}"));
                        }
                    }
                });
            }
        });
        let evicted = t.elapsed();
        let mut frames = 0u64;
        let code = loop {
            match slow.read() {
                Ok(Message::Close(f)) => break f.map(|f| u16::from(f.code)),
                Ok(_) => frames += 1,
                Err(e) => panic!("no close frame after {frames} frames: {e}"),
            }
        };
        rep.row(
            &format!("N={n}: client that stops reading"),
            format!("closed with {code:?} after {:.1} s", evicted.as_secs_f64()),
            format!(
                "{} writes meanwhile; it read {frames} frames then the close; axe_chat_resyncs_total {}; axe_chat_clients {} (0 expected)",
                writes.load(Ordering::SeqCst),
                resyncs(&addr),
                scrape(&addr, "axe_chat_clients")
            ),
        );
        assert_eq!(code, Some(4000));
        let (t2, rss2) = proc_stats(pid);
        rep.row(
            &format!("N={n}: after the bursts"),
            format!("{t2} threads, {rss2:.1} MiB RSS"),
            format!(
                "runtime lag since start p99 {}, p50 {}",
                scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
                scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5)
            ),
        );
    }
    assert!(!rep.0.is_empty());
}

/// Sends a text frame and reads it back.
fn echo(ws: &mut tungstenite::WebSocket<TcpStream>) -> bool {
    ws.send(Message::text("ping")).is_ok()
        && matches!(ws.read(), Ok(m) if m.to_text().ok() == Some("ping"))
}

fn srv_get_connected(addr: &str) -> String {
    let (s, body) = http(addr, "GET", PORTAL, "/api/dispatcher", &bearer(), "");
    if s != 200 {
        return format!("status {s}");
    }
    let v: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
    v["connected"].to_string()
}

/// Peak `Threads` and `VmRSS` (MiB) of each process in `pids` while a
/// sampler runs: start it, do the work, then `stop` it.
struct Peak {
    stop: Arc<std::sync::atomic::AtomicBool>,
    handle: std::thread::JoinHandle<Vec<(u64, f64)>>,
}

impl Peak {
    fn start(pids: Vec<u32>) -> Peak {
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let mut peak = vec![(0u64, 0f64); pids.len()];
            while !flag.load(Ordering::SeqCst) {
                for (p, pid) in peak.iter_mut().zip(&pids) {
                    let (t, rss) = proc_stats(*pid);
                    p.0 = p.0.max(t);
                    p.1 = p.1.max(rss);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            peak
        });
        Peak { stop, handle }
    }

    fn stop(self) -> Vec<(u64, f64)> {
        self.stop.store(true, Ordering::SeqCst);
        self.handle.join().unwrap()
    }
}

/// Task 3263 (store doc harvis/docs/decisions/axe-tokio-server.md, P7): a
/// scratch server with raised tunnel caps (`AXE_LOAD_TUNNEL_CAP`, default
/// 1024, per tunnel and in all) and a real node. A burst of
/// `AXE_LOAD_BURST` (default 200) parallel GETs through one tunnel to a
/// static app, five rounds: latency, statuses, "Node busy" replies, peak
/// server and node threads and RSS. Then tunnel WebSockets held at 256,
/// 512 and the cap: threads and RSS of both, echo latency, and what the
/// next one gets. A node without relay ids (an older build) shows "Node
/// busy" retries in the burst.
#[test]
#[ignore = "load test: cargo test --release --test load -- --ignored --nocapture"]
fn load_tunnel_burst() {
    let env = |k: &str, d: usize| {
        std::env::var(k)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(d)
    };
    let cap = env("AXE_LOAD_TUNNEL_CAP", 1024);
    let burst = env("AXE_LOAD_BURST", 200);
    let dir = tempfile::tempdir().unwrap();
    let cfg = config_with(dir.path(), 4096);
    let mut text = std::fs::read_to_string(&cfg).unwrap();
    text.push_str(&format!(
        "[tunnels]\nmax_connections_per_tunnel = {cap}\nmax_connections = {cap}\n"
    ));
    std::fs::write(&cfg, text).unwrap();
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    let pid = srv.child.id();
    let addr = srv.url.trim_start_matches("http://").to_string();
    let node: Worker = srv.dispatcher(&[], &[]);
    let npid = node.0.id();
    let deadline = Instant::now() + Duration::from_secs(30);
    while srv.get("/api/dispatcher")["connected"] != true {
        assert!(Instant::now() < deadline, "the node never connected");
        std::thread::sleep(Duration::from_millis(100));
    }
    let mut rep = Report(Vec::new());
    eprintln!("| Measure | Value | Note |\n|---|---|---|");
    let both = |what: &str, note: String, rep: &mut Report| {
        let (t, rss) = proc_stats(pid);
        let (nt, nrss) = proc_stats(npid);
        rep.row(
            what,
            format!("server {t} threads, {rss:.1} MiB; node {nt} threads, {nrss:.1} MiB"),
            note,
        );
    };
    let relay_ids = srv.get("/api/node")["relay_ids"].clone();
    both(
        "idle",
        format!("node relay_ids {relay_ids}; tunnel caps {cap}/{cap}"),
        &mut rep,
    );

    let port = app();
    let mut jar = Jar::default();
    let link = srv.ok(&["web", "login-link"]);
    let link = link
        .split_whitespace()
        .find(|w| w.starts_with("http"))
        .unwrap();
    jar.navigate(&addr, link);
    let out = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--project",
        "p",
        "--title",
        "owns a tunnel",
    ]);
    let n = out
        .split_whitespace()
        .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
        .unwrap()
        .to_string();
    srv.ok(&["task", "set", &n, "--state", "blocked"]);
    let out = srv
        .cli(&["tunnel", "add", "--owner", common::OWNER, &port.to_string()])
        .env("AXE_TASK", &n)
        .env_remove("AXE_BOT")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let url = String::from_utf8(out.stdout).unwrap().trim().to_string();
    assert_eq!(jar.navigate(&addr, &url), 200, "{url}");
    let host = url
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string();
    let cookie = jar.header(&host);
    let get = || http(&addr, "GET", &host, "/", &cookie, "");
    rep.latency(
        "tunnel HTTP GET, sequential",
        &bench(100, 1, 200, || get().0),
    );

    // The burst: every client starts at once, five rounds. First on the
    // portal's `/healthz`, the floor this machine's clients and accept set.
    let mut floor = Vec::new();
    for _ in 0..5 {
        let gate = std::sync::Barrier::new(burst);
        std::thread::scope(|s| {
            let hs: Vec<_> = (0..burst)
                .map(|_| {
                    s.spawn(|| {
                        gate.wait();
                        let t = Instant::now();
                        let (status, _) = http(&addr, "GET", PORTAL, "/healthz", "", "");
                        (t.elapsed(), status)
                    })
                })
                .collect();
            for h in hs {
                let (dt, status) = h.join().unwrap();
                if status == 200 {
                    floor.push(dt);
                }
            }
        });
        std::thread::sleep(Duration::from_millis(500));
    }
    floor.sort();
    rep.row(
        &format!("burst: {burst} parallel portal GET /healthz x5"),
        format!(
            "p50 {:.1} ms, p99 {:.1} ms",
            percentile(&floor, 0.5),
            percentile(&floor, 0.99)
        ),
        format!("n={} 200s (the client and accept floor)", floor.len()),
    );
    let mut all = Vec::new();
    let mut statuses: std::collections::BTreeMap<u16, usize> = Default::default();
    let mut busy = 0;
    let mut rounds = Vec::new();
    let peak = Peak::start(vec![pid, npid]);
    for _ in 0..5 {
        let gate = std::sync::Barrier::new(burst);
        let t = Instant::now();
        let got: Vec<(Duration, u16, String)> = std::thread::scope(|s| {
            let hs: Vec<_> = (0..burst)
                .map(|_| {
                    s.spawn(|| {
                        gate.wait();
                        let t = Instant::now();
                        let (status, body) = get();
                        (t.elapsed(), status, body)
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        rounds.push(t.elapsed());
        for (dt, status, body) in got {
            *statuses.entry(status).or_default() += 1;
            if body.contains("busy") {
                busy += 1;
            }
            if status == 200 {
                all.push(dt);
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    let peaks = peak.stop();
    all.sort();
    let open = scrape_quantile(&addr, "axe_tunnel_open_seconds", 0.99);
    let open50 = scrape_quantile(&addr, "axe_tunnel_open_seconds", 0.5);
    let (_, metrics) = http(&addr, "GET", PORTAL, "/metrics", "", "");
    let wait = |conn: &str| {
        let get = |s: &str| {
            metrics
                .lines()
                .find_map(|l| {
                    l.strip_prefix(&format!("axe_db_lock_wait_seconds_{s}{{conn=\"{conn}\"}} "))
                })
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0)
        };
        format!("{:.0} ms over {}", get("sum") * 1000., get("count"))
    };
    rep.row(
        &format!("burst: {burst} parallel tunnel GETs x5"),
        format!(
            "p50 {:.1} ms, p99 {:.1} ms, max {:.1} ms",
            percentile(&all, 0.5),
            percentile(&all, 0.99),
            percentile(&all, 1.0)
        ),
        format!(
            "statuses {statuses:?}; \"Node busy\" {busy}; rounds {:?} ms",
            rounds.iter().map(|r| r.as_millis()).collect::<Vec<_>>()
        ),
    );
    rep.row(
        "burst: tunnel open p99 (server)",
        open,
        format!(
            "p50 {open50}; axe_tunnel_open_seconds: relay to the node + its dial-back, sequential GETs included"
        ),
    );
    rep.row(
        "burst: database waits",
        format!("writer {}", wait("write")),
        format!("read-only {}", wait("read")),
    );
    rep.row(
        "burst peak",
        format!(
            "server {} threads, {:.1} MiB; node {} threads, {:.1} MiB",
            peaks[0].0, peaks[0].1, peaks[1].0, peaks[1].1
        ),
        "sampled every 5 ms",
    );
    rep.row(
        "runtime lag p99 after the burst",
        scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
        format!(
            "p50 {}; axe_blocking_rejected_total {}",
            scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5),
            scrape(&addr, "axe_blocking_rejected_total")
        ),
    );

    // Tunnel WebSockets held, up to the cap.
    let mut sockets = Vec::new();
    let mut lost = 0;
    for level in [256, 512, cap] {
        if level > cap || level <= sockets.len() {
            continue;
        }
        let t = Instant::now();
        while sockets.len() < level {
            match websocket(&addr, &host, &jar) {
                Ok(mut ws) => {
                    if echo(&mut ws) {
                        sockets.push(ws);
                    } else {
                        lost += 1;
                    }
                }
                Err(s) => panic!("websocket {} under the tunnel cap: {s}", sockets.len()),
            }
        }
        let opened = t.elapsed();
        std::thread::sleep(Duration::from_millis(500));
        let mut echoes = Vec::new();
        for ws in sockets.iter_mut() {
            let t = Instant::now();
            assert!(echo(ws), "a held WebSocket closed");
            echoes.push(t.elapsed());
        }
        echoes.sort();
        both(
            &format!("{level} tunnel WebSockets held"),
            format!(
                "opened in {:.0} ms ({lost} lost); echo p50 {:.1} ms, p99 {:.1} ms; axe_tunnel_connections {}",
                opened.as_secs_f64() * 1000.,
                percentile(&echoes, 0.5),
                percentile(&echoes, 0.99),
                scrape(&addr, "axe_tunnel_connections")
            ),
            &mut rep,
        );
    }
    let next = websocket(&addr, &host, &jar).err();
    rep.row("next WebSocket past the cap", format!("{next:?}"), "");
    // Free 16 places: GETs beside the held sockets.
    sockets.truncate(sockets.len().saturating_sub(16));
    std::thread::sleep(Duration::from_millis(500));
    let held = sockets.len();
    rep.latency(
        &format!("tunnel HTTP GET, {held} WebSockets held"),
        &bench(100, 4, 200, || get().0),
    );
    drop(sockets);
    std::thread::sleep(Duration::from_secs(3));
    both(
        "after release",
        format!(
            "axe_tunnel_connections {}; node connected {}",
            scrape(&addr, "axe_tunnel_connections"),
            srv_get_connected(&addr)
        ),
        &mut rep,
    );
    rep.row(
        "runtime lag p99, whole run",
        scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.99),
        format!(
            "p50 {}",
            scrape_quantile(&addr, "axe_runtime_lag_seconds", 0.5)
        ),
    );
    drop(node);
    assert!(!rep.0.is_empty());
}
