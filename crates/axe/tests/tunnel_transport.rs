//! Tunnels (Milestone 3): the reverse transport end to end. A real `axe
//! server` with `[server] domain`, an in-process node on its control
//! socket, and small apps on loopback: HTTP GET/POST, streamed large
//! bodies both ways, chunked bodies, SSE, a WebSocket `101` upgrade, the
//! head rewriting (Host, axe cookies, the server token, `Set-Cookie`,
//! `Service-Worker-Allowed`, `nosniff`), the node's target policy,
//! connection slots, idle timeouts, the access log and metrics.
mod common;

use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use axe::config::Config;
use axe::node_link::Store;
use axe::tunnel_wire::{self, Activity};
use common::{Server, TOKEN};

const PORTAL: &str = "axe.lan";

struct Rig {
    _dir: tempfile::TempDir,
    srv: Server,
    stop: Arc<AtomicBool>,
    _node: Store,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// A server on `axe.lan` with `[tunnels]` `extra`, and a node connected.
fn rig(extra: &str) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let text = format!(
        r#"
log_dir = "{logs}"
workspace_root = "{ws}"
[server]
domain = "{PORTAL}"
[tunnels]
{extra}
[forms]
key_file = "{key}"
"#,
        logs = dir.path().join("logs").display(),
        ws = dir.path().join("ws").display(),
        key = dir.path().join("node.key").display(),
    );
    std::fs::create_dir_all(dir.path().join("ws")).unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, &text).unwrap();
    let cfg = Config::parse(&text).unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let stop = Arc::new(AtomicBool::new(false));
    let client =
        axe::client::Client::at(srv.url.clone(), "dispatcher".into()).with_token(srv.node_key());
    let node = Store::open_with(&cfg, client, Arc::clone(&stop), None).unwrap();
    node.start_control(&cfg).unwrap();
    Rig {
        _dir: dir,
        srv,
        stop,
        _node: node,
    }
}

impl Rig {
    fn addr(&self) -> String {
        self.srv.url.strip_prefix("http://").unwrap().to_string()
    }

    fn task(&self) -> String {
        let out = self.srv.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "t",
        ]);
        out.split_whitespace()
            .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
            .unwrap_or_else(|| panic!("{out}"))
            .to_string()
    }

    /// `axe tunnel add` for a new task; returns the tunnel id.
    fn tunnel(&self, args: &[&str]) -> String {
        let n = self.task();
        let mut c = self.srv.cli(&[&["tunnel", "add", "--json"], args].concat());
        c.env("AXE_TASK", &n).env_remove("AXE_BOT");
        let out = c.output().unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        let t: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        t["id"].as_str().unwrap().to_string()
    }

    /// The tunnel cookie (`name=value`) through the owner hand-off.
    fn sign_in(&self, id: &str) -> String {
        let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
        let r = self.send(&format!(
            "GET /tunnel/auth?tunnel={id}&next=/ HTTP/1.1\r\nHost: {PORTAL}\r\n{bearer}\r\n"
        ));
        assert_eq!(r.status, 302, "{r:?}");
        let loc = r.header("location").unwrap();
        let code = loc
            .split("code=")
            .nth(1)
            .unwrap()
            .split('&')
            .next()
            .unwrap();
        let r = self.send(&format!(
            "GET /__axe_tunnel_auth?code={code}&next=/ HTTP/1.1\r\nHost: t-{id}.{PORTAL}\r\n\r\n"
        ));
        assert_eq!(r.status, 303, "{r:?}");
        r.header("set-cookie")
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string()
    }

    fn send(&self, raw: &str) -> Reply {
        self.send_bytes(raw.as_bytes())
    }

    fn send_bytes(&self, raw: &[u8]) -> Reply {
        let mut s = TcpStream::connect(self.addr()).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        s.write_all(raw).unwrap();
        reply(&mut s)
    }

    /// A request on tunnel `id` with `cookie`.
    fn get(&self, id: &str, cookie: &str, path: &str, extra: &str) -> Reply {
        self.send(&format!(
            "GET {path} HTTP/1.1\r\nHost: t-{id}.{PORTAL}\r\nCookie: {cookie}\r\n{extra}\r\n"
        ))
    }

    fn show(&self, id: &str) -> serde_json::Value {
        serde_json::from_str(&self.srv.ok(&["tunnel", "show", id, "--json"])).unwrap()
    }
}

#[derive(Debug)]
struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        tunnel_wire::get(&self.headers, name)
    }

    fn all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Reads a whole response: the server closes after each one.
fn reply(s: &mut TcpStream) -> Reply {
    let mut r = BufReader::new(s);
    let act = Activity::new(Duration::from_secs(30));
    let head = tunnel_wire::read_head(&mut r, &act).unwrap().unwrap();
    let mut body = Vec::new();
    r.read_to_end(&mut body).unwrap();
    Reply {
        status: head.status().unwrap(),
        headers: head.headers,
        body,
    }
}

/// A gate the apps wait on and tests open.
#[derive(Default)]
struct Gate {
    open: Mutex<bool>,
    cv: Condvar,
}

impl Gate {
    fn open(&self) {
        *self.open.lock().unwrap() = true;
        self.cv.notify_all();
    }

    fn wait(&self, max: Duration) {
        let g = self.open.lock().unwrap();
        let _ = self.cv.wait_timeout_while(g, max, |o| !*o).unwrap();
    }
}

#[derive(Default)]
struct AppState {
    gate: Gate,
    /// Upload bytes the app has read so far.
    uploaded: AtomicU64,
}

const BIG: u64 = 24 * 1024 * 1024;

/// A small HTTP/1.1 app on loopback; returns its port.
fn app(state: Arc<AppState>) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let state = Arc::clone(&state);
            std::thread::spawn(move || {
                let _ = serve(s, &state);
            });
        }
    });
    port
}

fn serve(s: TcpStream, state: &AppState) -> std::io::Result<()> {
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    let act = Activity::new(Duration::from_secs(30));
    let Some(head) = tunnel_wire::read_head(&mut r, &act)? else {
        return Ok(());
    };
    let path = head.line.split(' ').nth(1).unwrap_or("/").to_string();
    let path = path.split('?').next().unwrap().to_string();
    let length: u64 = head
        .get("content-length")
        .and_then(|l| l.parse().ok())
        .unwrap_or(0);
    let ok = |w: &mut TcpStream, extra: &str, body: &[u8]| -> std::io::Result<()> {
        // `keep-alive` on purpose: the server must stop at the length, not
        // wait for this app to close.
        write!(
            w,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: keep-alive\r\n{extra}\r\n",
            body.len()
        )?;
        w.write_all(body)
    };
    match path.as_str() {
        "/echo" => {
            let mut body = vec![0; length as usize];
            r.read_exact(&mut body)?;
            if head.get("transfer-encoding").is_some() {
                let count = AtomicU64::new(0);
                tunnel_wire::copy_chunked(&mut r, &mut body, &act, None, &count)?;
            }
            let mut out = format!("{}\r\n", head.line);
            for (k, v) in &head.headers {
                out.push_str(&format!("{k}: {v}\r\n"));
            }
            out.push_str("\r\n");
            let mut out = out.into_bytes();
            out.extend_from_slice(&body);
            ok(&mut w, "Content-Type: text/plain\r\n", &out)?;
        }
        // A path and a body the server's own API would compress.
        "/api/tasks" => ok(&mut w, "Content-Type: application/json\r\n", &[b' '; 8192])?,
        "/upload" => {
            let mut buf = vec![0; 64 * 1024];
            let mut left = length;
            while left > 0 {
                let n = r.read(&mut buf[..left.min(65536) as usize])?;
                if n == 0 {
                    break;
                }
                left -= n as u64;
                state.uploaded.fetch_add(n as u64, Ordering::SeqCst);
            }
            ok(&mut w, "", format!("got {}", length - left).as_bytes())?;
        }
        "/big" => {
            write!(w, "HTTP/1.1 200 OK\r\nContent-Length: {BIG}\r\n\r\n")?;
            let chunk: Vec<u8> = (0..65536u32).map(|i| (i % 251) as u8).collect();
            for _ in 0..BIG / 65536 {
                w.write_all(&chunk)?;
            }
        }
        "/sse" => {
            w.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\ndata: one\n\n",
            )?;
            w.flush()?;
            state.gate.wait(Duration::from_secs(10));
            w.write_all(b"data: two\n\n")?;
            // The stream ends when the app closes.
            return Ok(());
        }
        "/chunked" => {
            w.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n4\r\ndefg\r\n0\r\nX-Done: 1\r\n\r\n",
            )?;
            // Kept open: the server stops at the last chunk.
            std::thread::sleep(Duration::from_secs(10));
        }
        "/cookies" => ok(
            &mut w,
            "Set-Cookie: sid=1; Domain=axe.lan; Path=/; HttpOnly\r\n\
             Set-Cookie: axe_read=planted; Domain=axe.lan; Path=/\r\n\
             Set-Cookie: __Host-axe_tunnel=planted; Path=/; Secure\r\n\
             Service-Worker-Allowed: /\r\n\
             X-Content-Type-Options: sniff-away\r\n",
            b"ok",
        )?,
        "/hold" => {
            state.gate.wait(Duration::from_secs(10));
            ok(&mut w, "", b"held")?;
        }
        "/silent" => std::thread::sleep(Duration::from_secs(10)),
        _ => w.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")?,
    }
    w.flush()?;
    // Read until the server closes (an app that keeps connections alive).
    let mut sink = [0u8; 1024];
    while matches!(r.read(&mut sink), Ok(n) if n > 0) {}
    Ok(())
}

/// A WebSocket echo app on loopback; returns its port.
fn ws_app() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            std::thread::spawn(move || {
                let Ok(mut ws) = tungstenite::accept(s) else {
                    return;
                };
                while let Ok(m) = ws.read() {
                    if (m.is_text() || m.is_binary()) && ws.send(m).is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

#[test]
fn http_get_post_and_head_rewriting() {
    let rig = rig("");
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let id = rig.tunnel(&[&port]);
    let cookie = rig.sign_in(&id);
    let host = format!("t-{id}.{PORTAL}");

    // GET: Host is the target's; axe cookies and the server token never
    // reach the app; the app's own cookie and bearer do.
    let r = rig.get(
        &id,
        &format!("app=1; {cookie}; axe_read=x"),
        "/echo?q=secret",
        &format!(
            "Authorization: Bearer {TOKEN}\r\nX-Forwarded-For: 6.6.6.6, 192.0.2.7\r\nAccept: text/html\r\n"
        ),
    );
    assert_eq!(r.status, 200, "{r:?}");
    let seen = r.text();
    assert!(
        seen.starts_with("GET /echo?q=secret HTTP/1.1\r\n"),
        "{seen}"
    );
    assert!(
        seen.contains(&format!("\r\nHost: 127.0.0.1:{port}\r\n")),
        "{seen}"
    );
    assert!(seen.contains("\r\nCookie: app=1\r\n"), "{seen}");
    assert!(!seen.contains("axe_"), "{seen}");
    assert!(
        !seen.contains(TOKEN) && !seen.contains("Authorization"),
        "{seen}"
    );
    assert!(!seen.contains("6.6.6.6"), "{seen}");
    assert!(
        // From a loopback peer (an ingress), the last X-Forwarded-For
        // entry is the browser; the rest is not passed on.
        seen.contains("\r\nX-Forwarded-For: 192.0.2.7\r\n"),
        "{seen}"
    );
    assert!(
        seen.contains(&format!("\r\nX-Forwarded-Host: {host}\r\n")),
        "{seen}"
    );
    assert!(seen.contains("\r\nX-Forwarded-Proto: http\r\n"), "{seen}");
    assert!(
        seen.contains(&format!(
            "\r\nForwarded: for=192.0.2.7;host=\"{host}\";proto=http\r\n"
        )),
        "{seen}"
    );
    assert!(seen.contains("\r\nConnection: close\r\n"), "{seen}");
    // The response: closed after its length, though the app keeps alive.
    assert_eq!(r.header("connection"), Some("close"));
    assert_eq!(r.header("x-content-type-options"), Some("nosniff"));

    // The app decides on compression: its reply passes as it is.
    let r = rig.get(&id, &cookie, "/api/tasks", "Accept-Encoding: gzip\r\n");
    assert_eq!(r.text(), " ".repeat(8192));
    assert!(r.header("content-encoding").is_none(), "{r:?}");
    assert!(r.header("vary").is_none(), "{r:?}");

    // An app bearer token passes.
    let r = rig.get(&id, &cookie, "/echo", "Authorization: Bearer app-token\r\n");
    assert!(
        r.text().contains("Authorization: Bearer app-token\r\n"),
        "{}",
        r.text()
    );

    // POST with a body, by length and chunked.
    let r = rig.send(&format!(
        "POST /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: 5\r\n\r\nhello"
    ));
    assert_eq!(r.status, 200);
    assert!(r.text().ends_with("\r\n\r\nhello"), "{}", r.text());
    let r = rig.send(&format!(
        "POST /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"
    ));
    assert_eq!(r.status, 200);
    assert!(
        r.text().ends_with("3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"),
        "{}",
        r.text()
    );
    // Smuggling shapes never reach the app. Both Transfer-Encoding and
    // Content-Length: the chunked body alone, its length dropped by Hyper
    // (RFC 9112 6.3), and the connection closed after.
    let r = rig.send(&format!(
        "POST /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n3\r\nabc\r\n0\r\n\r\n"
    ));
    assert_eq!(r.status, 200, "{r:?}");
    assert!(!r.text().contains("Content-Length"), "{}", r.text());
    assert!(
        r.text().ends_with("\r\n\r\n3\r\nabc\r\n0\r\n\r\n"),
        "{}",
        r.text()
    );
    assert_eq!(r.header("connection"), Some("close"));
    // A coding other than chunked is refused.
    let r = rig.send(&format!(
        "POST /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n"
    ));
    assert_eq!(r.status, 501, "{r:?}");
    // A header that would read as a folded line, or a bare CR, is refused.
    for bad in [" X-Folded: 1\r\n", "X-A: 1\r2\r\n"] {
        let r = rig.send(&format!(
            "GET /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nX-B: 1\r\n{bad}\r\n"
        ));
        assert_eq!(r.status, 400, "{bad:?}: {r:?}");
    }
    // A pipelined second request after a body is not forwarded.
    let r = rig.send(&format!(
        "POST /echo HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: 2\r\n\r\nhiGET /echo HTTP/1.1\r\nHost: {host}\r\n\r\n"
    ));
    assert_eq!(r.status, 200);
    assert!(r.text().ends_with("\r\n\r\nhi"), "{}", r.text());
    assert_eq!(r.text().matches("GET /echo").count(), 0, "{}", r.text());

    // Set-Cookie without Domain or axe names; no Service-Worker-Allowed.
    let r = rig.get(&id, &cookie, "/cookies", "");
    assert_eq!(r.status, 200);
    assert_eq!(
        r.all("set-cookie"),
        vec!["sid=1; Path=/; HttpOnly"],
        "{r:?}"
    );
    assert!(r.header("service-worker-allowed").is_none(), "{r:?}");
    assert_eq!(r.all("x-content-type-options"), vec!["nosniff"], "{r:?}");

    // A chunked response stops at its last chunk though the app stays open.
    // Its trailers reach only a browser that asked for them (`TE: trailers`).
    let t = Instant::now();
    let r = rig.get(&id, &cookie, "/chunked", "");
    assert_eq!(r.text(), "3\r\nabc\r\n4\r\ndefg\r\n0\r\n\r\n");
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());

    // `host_header = preserve`: the app sees the tunnel's host.
    let kept = rig.tunnel(&[&port, "--host-header", "preserve"]);
    let kept_cookie = rig.sign_in(&kept);
    let r = rig.get(&kept, &kept_cookie, "/echo", "");
    assert!(
        r.text()
            .contains(&format!("\r\nHost: t-{kept}.{PORTAL}\r\n")),
        "{}",
        r.text()
    );

    // The access log: one line per request, path without its query.
    let show = rig.show(&id);
    let lines = show["requests"].as_array().unwrap();
    let first = &lines[0];
    assert_eq!(first["method"], "GET");
    assert_eq!(first["path"], "/echo");
    assert_eq!(first["status"], 200);
    assert_eq!(first["who"], "owner");
    assert_eq!(first["client_ip"], "192.0.2.7");
    assert_eq!(lines[1]["client_ip"], "127.0.0.1");
    assert!(first["bytes_out"].as_i64().unwrap() > 0);
    assert!(lines
        .iter()
        .any(|l| l["method"] == "POST" && l["status"] == 501));
    assert!(show["bytes_in"].as_i64().unwrap() > 0);
    assert!(show["bytes_out"].as_i64().unwrap() > 0);
    let text = rig.srv.ok(&["tunnel", "show", &id]);
    assert!(text.contains("recent requests:"), "{text}");
    assert!(text.contains("GET /echo\t200\t"), "{text}");
    assert!(!text.contains("secret"), "{text}");
    assert!(text.contains("\towner\t192.0.2.7"), "{text}");

    // Metrics: the tunnel route label and the byte counters.
    let metrics = rig.send(&format!("GET /metrics HTTP/1.1\r\nHost: {PORTAL}\r\n\r\n"));
    let m = metrics.text();
    assert!(
        m.contains("axe_http_requests_total{method=\"GET\",route=\"/tunnel\",status=\"200\"}"),
        "{m}"
    );
    assert!(m.contains("axe_tunnel_connections 0"), "{m}");
    let bytes_in: u64 = m
        .lines()
        .find_map(|l| l.strip_prefix("axe_tunnel_bytes_total{direction=\"in\",protocol=\"http\"} "))
        .unwrap()
        .parse()
        .unwrap();
    assert!(bytes_in > 0, "{m}");
    assert!(!m.contains(&id), "tunnel ids never become labels");
}

#[test]
fn large_bodies_and_sse_stream_without_buffering() {
    let rig = rig("max_body_bytes = 33554432");
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let id = rig.tunnel(&[&port]);
    let cookie = rig.sign_in(&id);
    let host = format!("t-{id}.{PORTAL}");

    // Upload: the app reads the first part before the rest is even sent.
    let size: u64 = 20 * 1024 * 1024;
    let mut s = TcpStream::connect(rig.addr()).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(
        s,
        "POST /upload HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: {size}\r\n\r\n"
    )
    .unwrap();
    let block = vec![7u8; 1024 * 1024];
    s.write_all(&block).unwrap();
    let t = Instant::now();
    while state.uploaded.load(Ordering::SeqCst) < 512 * 1024 {
        assert!(t.elapsed() < Duration::from_secs(10), "body not streamed");
        std::thread::sleep(Duration::from_millis(10));
    }
    for _ in 1..size / block.len() as u64 {
        s.write_all(&block).unwrap();
    }
    let r = reply(&mut s);
    assert_eq!(r.text(), format!("got {size}"));
    // Over the cap: refused before a byte reaches the app.
    let r = rig.send(&format!(
        "POST /upload HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Length: 40000000\r\n\r\n"
    ));
    assert_eq!(r.status, 413, "{r:?}");

    // Download: all of it, in order.
    let r = rig.get(&id, &cookie, "/big", "");
    assert_eq!(r.status, 200);
    assert_eq!(r.body.len() as u64, BIG);
    assert!(r
        .body
        .chunks(65536)
        .all(|c| c.iter().enumerate().all(|(i, b)| *b == (i % 251) as u8)));

    // SSE: the first event arrives while the app holds the stream open.
    let mut s = TcpStream::connect(rig.addr()).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(
        s,
        "GET /sse HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nAccept: text/event-stream\r\n\r\n"
    )
    .unwrap();
    let mut got = Vec::new();
    let mut buf = [0u8; 4096];
    while !String::from_utf8_lossy(&got).contains("data: one\n\n") {
        let n = s.read(&mut buf).unwrap();
        assert!(n > 0, "closed early: {}", String::from_utf8_lossy(&got));
        got.extend_from_slice(&buf[..n]);
    }
    let text = String::from_utf8_lossy(&got).into_owned();
    assert!(text.contains("Content-Type: text/event-stream"), "{text}");
    assert!(!text.contains("data: two"), "{text}");
    state.gate.open();
    s.read_to_end(&mut got).unwrap();
    assert!(String::from_utf8_lossy(&got).ends_with("data: one\n\ndata: two\n\n"));
}

#[test]
fn websocket_upgrade_splices_both_ways_until_idle() {
    use tungstenite::client::IntoClientRequest;
    let rig = rig("websocket_idle_seconds = 2");
    let port = ws_app().to_string();
    let id = rig.tunnel(&[&port]);
    let cookie = rig.sign_in(&id);
    let connect = || {
        let s = TcpStream::connect(rig.addr()).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut req = format!("ws://t-{id}.{PORTAL}/ws")
            .into_client_request()
            .unwrap();
        req.headers_mut()
            .insert("Cookie", format!("{cookie}; axe_read=x").parse().unwrap());
        tungstenite::client::client(req, s).unwrap()
    };
    let (mut ws, resp) = connect();
    assert_eq!(resp.status(), 101);
    assert_eq!(
        resp.headers()["x-content-type-options"].to_str().unwrap(),
        "nosniff"
    );
    for m in ["hi", "there"] {
        ws.send(tungstenite::Message::text(m)).unwrap();
        assert_eq!(ws.read().unwrap().to_text().unwrap(), m);
    }
    let big = vec![9u8; 1 << 20];
    ws.send(tungstenite::Message::binary(big.clone())).unwrap();
    assert_eq!(ws.read().unwrap().into_data().as_ref(), &big[..]);
    // Activity keeps it open past the idle time.
    for _ in 0..3 {
        std::thread::sleep(Duration::from_millis(900));
        ws.send(tungstenite::Message::text("ping")).unwrap();
        assert_eq!(ws.read().unwrap().to_text().unwrap(), "ping");
    }
    // Idle: closed after about 2 s.
    let t = Instant::now();
    assert!(ws.read().is_err() || ws.read().is_err());
    assert!(t.elapsed() < Duration::from_secs(8), "{:?}", t.elapsed());
    // One access line for the whole WebSocket.
    let show = rig.show(&id);
    let ws_lines: Vec<_> = show["requests"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|l| l["websocket"] == true)
        .collect();
    assert_eq!(ws_lines.len(), 1, "{show}");
    assert_eq!(ws_lines[0]["status"], 101);
    assert!(ws_lines[0]["bytes_in"].as_i64().unwrap() > 1 << 20);
    assert!(ws_lines[0]["duration_ms"].as_i64().unwrap() >= 2000);
    // Without the tunnel cookie a WebSocket gets 401, not the app.
    let s = TcpStream::connect(rig.addr()).unwrap();
    let req = format!("ws://t-{id}.{PORTAL}/ws")
        .into_client_request()
        .unwrap();
    match tungstenite::client::client(req, s) {
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            assert_eq!(r.status(), 401)
        }
        other => panic!("{:?}", other.map(|_| ())),
    }
}

#[test]
fn the_node_policy_decides_targets() {
    let rig = rig("");
    let server_port = rig.addr().rsplit_once(':').unwrap().1.to_string();
    // Not loopback, not in the node's allowlist: refused by the node.
    let far = rig.tunnel(&["10.255.255.1:80"]);
    let cookie = rig.sign_in(&far);
    let r = rig.get(&far, &cookie, "/", "");
    assert_eq!(r.status, 403, "{r:?}");
    assert!(r.text().contains("[tunnels] allow"), "{}", r.text());
    // The server's own port, even on loopback.
    let own = rig.tunnel(&[&format!("127.0.0.1:{server_port}")]);
    let cookie = rig.sign_in(&own);
    let r = rig.get(&own, &cookie, "/api/tasks", "");
    assert_eq!(r.status, 403, "{r:?}");
    assert!(r.text().contains("axe server's own port"), "{}", r.text());
    // Loopback with nothing listening: the node says so.
    let closed = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead = closed.local_addr().unwrap().port().to_string();
    drop(closed);
    let gone = rig.tunnel(&[&dead]);
    let cookie = rig.sign_in(&gone);
    let r = rig.get(&gone, &cookie, "/", "");
    assert_eq!(r.status, 502, "{r:?}");
    assert!(r.text().contains("cannot connect"), "{}", r.text());
    // Each try is in the access log.
    assert_eq!(rig.show(&far)["requests"][0]["status"], 403);
}

#[test]
fn allowlisted_targets_are_reached() {
    // `localhost` resolves to loopback; a name entry matches the name.
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let rig = rig("allow = [\"localhost\"]");
    let id = rig.tunnel(&[&format!("localhost:{port}")]);
    let cookie = rig.sign_in(&id);
    let r = rig.get(&id, &cookie, "/echo", "");
    assert_eq!(r.status, 200, "{r:?}");
    assert!(
        r.text()
            .contains(&format!("\r\nHost: localhost:{port}\r\n")),
        "{}",
        r.text()
    );
}

#[test]
fn slots_limit_connections_and_idle_requests_time_out() {
    let rig = rig("max_connections_per_tunnel = 2\nmax_connections = 3\nhttp_idle_seconds = 1");
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let a = rig.tunnel(&[&port]);
    let b = rig.tunnel(&[&port]);
    let ca = rig.sign_in(&a);
    let cb = rig.sign_in(&b);
    // Hold connections open in the app (the gate), each in a thread.
    let hold = |id: &str, cookie: &str| {
        let mut s = TcpStream::connect(rig.addr()).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        write!(
            s,
            "GET /hold HTTP/1.1\r\nHost: t-{id}.{PORTAL}\r\nCookie: {cookie}\r\n\r\n"
        )
        .unwrap();
        s
    };
    let in_flight = |n: u64| {
        let t = Instant::now();
        loop {
            let m = rig
                .send(&format!("GET /metrics HTTP/1.1\r\nHost: {PORTAL}\r\n\r\n"))
                .text();
            if m.contains(&format!("axe_tunnel_connections {n}\n")) {
                return;
            }
            assert!(t.elapsed() < Duration::from_secs(10), "{m}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let held = vec![hold(&a, &ca), hold(&a, &ca)];
    in_flight(2);
    // A third on the same tunnel: busy.
    let r = rig.get(&a, &ca, "/echo", "");
    assert_eq!(r.status, 503, "{r:?}");
    // Another tunnel takes the last place in all, then all are busy.
    let mut held = held;
    held.push(hold(&b, &cb));
    in_flight(3);
    let r = rig.get(&b, &cb, "/echo", "");
    assert_eq!(r.status, 503, "{r:?}");
    assert!(r.text().contains("max_connections"), "{}", r.text());
    state.gate.open();
    for mut s in held {
        assert_eq!(reply(&mut s).text(), "held");
    }
    in_flight(0);
    assert_eq!(rig.get(&a, &ca, "/echo", "").status, 200);

    // An app that never answers: 504 after the HTTP idle time, its slot back.
    let t = Instant::now();
    let r = rig.get(&a, &ca, "/silent", "");
    assert_eq!(r.status, 504, "{r:?}");
    assert!(t.elapsed() >= Duration::from_secs(1), "{:?}", t.elapsed());
    assert!(t.elapsed() < Duration::from_secs(6), "{:?}", t.elapsed());
    in_flight(0);
}

/// Raised caps and a multiplexed relay (P7): 200 requests on one tunnel
/// all held in the app at once, none "Node busy", then all answered.
#[test]
fn a_burst_of_opens_shares_the_relay() {
    let rig = rig("max_connections_per_tunnel = 256\nmax_connections = 1024");
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let a = rig.tunnel(&[&port]);
    let ca = rig.sign_in(&a);
    let held: Vec<TcpStream> = (0..200)
        .map(|_| {
            let mut s = TcpStream::connect(rig.addr()).unwrap();
            s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
            write!(
                s,
                "GET /hold HTTP/1.1\r\nHost: t-{a}.{PORTAL}\r\nCookie: {ca}\r\n\r\n"
            )
            .unwrap();
            s
        })
        .collect();
    let t = Instant::now();
    loop {
        let m = rig
            .send(&format!("GET /metrics HTTP/1.1\r\nHost: {PORTAL}\r\n\r\n"))
            .text();
        if m.contains("axe_tunnel_connections 200\n") {
            break;
        }
        assert!(t.elapsed() < Duration::from_secs(20), "{m}");
        std::thread::sleep(Duration::from_millis(50));
    }
    state.gate.open();
    for mut s in held {
        let r = reply(&mut s);
        assert_eq!((r.status, r.text()), (200, "held".into()), "{r:?}");
    }
}

#[test]
fn owners_and_the_server_cap_open_tunnels() {
    let rig = rig("max_per_owner = 1\nmax_open = 2");
    let n = rig.task();
    let add = |task: &str| {
        let mut c = rig.srv.cli(&["tunnel", "add", "3000"]);
        c.env("AXE_TASK", task).env_remove("AXE_BOT");
        c.output().unwrap()
    };
    assert!(add(&n).status.success());
    let out = add(&n);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("max_per_owner"),
        "{out:?}"
    );
    assert!(add(&rig.task()).status.success());
    let out = add(&rig.task());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("max_open"),
        "{out:?}"
    );
}

/// Reads one response off a kept-alive connection (by its length).
fn reply_kept(r: &mut BufReader<TcpStream>) -> Reply {
    let act = Activity::new(Duration::from_secs(30));
    let head = tunnel_wire::read_head(r, &act).unwrap().unwrap();
    let len: usize =
        tunnel_wire::get(&head.headers, "content-length").map_or(0, |n| n.parse().unwrap());
    let mut body = vec![0; len];
    r.read_exact(&mut body).unwrap();
    Reply {
        status: head.status().unwrap(),
        headers: head.headers,
        body,
    }
}

/// One kept-alive connection carries portal and tunnel requests in turn
/// (tokio P3): each is classified by its own `Host`, so neither side's
/// credentials open the other, the app never sees axe's, and the
/// connection stays open across both.
#[test]
fn a_kept_alive_connection_keeps_portal_and_tunnel_apart() {
    let rig = rig("");
    let state = Arc::new(AppState::default());
    let port = app(Arc::clone(&state)).to_string();
    let id = rig.tunnel(&[&port]);
    let tunnel_cookie = rig.sign_in(&id);
    let session = rig.send(&format!(
        "POST /api/session HTTP/1.1\r\nHost: {PORTAL}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: 0\r\n\r\n"
    ));
    assert_eq!(session.status, 200, "{session:?}");
    let session = session
        .header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let host = format!("t-{id}.{PORTAL}");
    let conn = TcpStream::connect(rig.addr()).unwrap();
    conn.set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let mut w = conn.try_clone().unwrap();
    let mut r = BufReader::new(conn);
    let mut ask = |host: &str, path: &str, extra: &str| {
        write!(
            w,
            "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: keep-alive\r\n{extra}\r\n"
        )
        .unwrap();
        let reply = reply_kept(&mut r);
        assert_ne!(reply.header("connection"), Some("close"), "{reply:?}");
        reply
    };
    // The portal, with its session.
    let tasks = ask(PORTAL, "/api/tasks", &format!("Cookie: {session}\r\n"));
    assert_eq!(tasks.status, 200, "{tasks:?}");
    // The tunnel, with every credential at once: only the app's reach it.
    let echo = ask(
        &host,
        "/echo",
        &format!("Cookie: app=1; {tunnel_cookie}; {session}\r\nAuthorization: Bearer {TOKEN}\r\n"),
    );
    assert_eq!(echo.status, 200, "{echo:?}");
    let seen = echo.text();
    assert!(seen.starts_with("GET /echo HTTP/1.1\r\n"), "{seen}");
    assert!(seen.contains("\r\nCookie: app=1\r\n"), "{seen}");
    assert!(!seen.contains("axe_") && !seen.contains(TOKEN), "{seen}");
    // The tunnel cookie is no portal session, on the same connection.
    let portal = ask(
        PORTAL,
        "/api/tasks",
        &format!("Cookie: {tunnel_cookie}\r\n"),
    );
    assert_eq!(portal.status, 401, "{portal:?}");
    // The portal session (or token) opens no tunnel.
    for extra in [
        format!("Cookie: {session}\r\nAccept: */*\r\n"),
        format!("Authorization: Bearer {TOKEN}\r\nAccept: */*\r\n"),
    ] {
        let tunnel = ask(&host, "/echo", &extra);
        assert_eq!(tunnel.status, 401, "{extra}: {tunnel:?}");
    }
    // Back and forth once more.
    assert_eq!(
        ask(&host, "/echo", &format!("Cookie: {tunnel_cookie}\r\n")).status,
        200
    );
    assert_eq!(ask(PORTAL, "/healthz", "").status, 200);
    let show = rig.show(&id);
    let lines = show["requests"].as_array().unwrap();
    assert_eq!(
        lines.iter().filter(|l| l["status"] == 200).count(),
        2,
        "{show}"
    );
}

/// No tunnelled WebSocket closes right after its `101` (the race task
/// 3082 found): 200 in a row each echo their first frame.
#[test]
fn websockets_stay_open_after_their_101() {
    use tungstenite::client::IntoClientRequest;
    let rig = rig("");
    let port = ws_app().to_string();
    let id = rig.tunnel(&[&port]);
    let cookie = rig.sign_in(&id);
    let mut closed = Vec::new();
    for i in 0..200 {
        let s = TcpStream::connect(rig.addr()).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut req = format!("ws://t-{id}.{PORTAL}/ws")
            .into_client_request()
            .unwrap();
        req.headers_mut().insert("Cookie", cookie.parse().unwrap());
        let (mut ws, resp) = tungstenite::client::client(req, s).unwrap();
        assert_eq!(resp.status(), 101);
        let echoed = ws
            .send(tungstenite::Message::text(format!("hi {i}")))
            .and_then(|()| ws.read());
        match echoed {
            Ok(m) if m.to_text().ok() == Some(format!("hi {i}").as_str()) => {}
            other => closed.push((i, format!("{other:?}"))),
        }
    }
    assert!(
        closed.is_empty(),
        "{} of 200 closed: {closed:?}",
        closed.len()
    );
}
