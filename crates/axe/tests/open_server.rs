//! A server without sign-in (`--no-auth`, `axe mono` on loopback) accepts
//! browser requests only from its own address.
mod common;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::time::Duration;

use common::{Server, TOKEN};

const JSON: &str = "Content-Type: application/json";
const TEXT: &str = "Content-Type: text/plain;charset=UTF-8";
const FORM: &str = "Content-Type: application/x-www-form-urlencoded";

fn open(dir: &Path, config: &str) -> Server {
    let path = dir.join("config.toml");
    std::fs::write(&path, config).unwrap();
    Server::start_with(dir, &path, None, &["--no-auth"], &[])
}

fn addr(srv: &Server) -> &str {
    srv.url.strip_prefix("http://").unwrap()
}

/// One request exactly as given; the answer's status and text.
fn send(srv: &Server, method: &str, path: &str, headers: &[&str], body: &str) -> (u16, String) {
    let mut s = TcpStream::connect(addr(srv)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let mut head = format!("{method} {path} HTTP/1.1\r\n");
    for h in headers {
        head.push_str(&format!("{h}\r\n"));
    }
    if !body.is_empty() {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    s.write_all(format!("{head}\r\n{body}").as_bytes()).unwrap();
    // An event stream and a WebSocket stay open: the head is enough.
    let mut got = Vec::new();
    let mut buf = [0u8; 4096];
    while !got.windows(4).any(|w| w == b"\r\n\r\n") {
        match s.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => got.extend_from_slice(&buf[..n]),
        }
    }
    let text = String::from_utf8_lossy(&got).to_string();
    let status = text
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| panic!("no status in {text:?}"));
    (status, text)
}

fn bots(srv: &Server) -> usize {
    srv.get("/api/bots").as_array().unwrap().len()
}

const WS: [&str; 4] = [
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
];

#[test]
fn writes_from_other_sites_are_refused() {
    let d = tempfile::tempdir().unwrap();
    let srv = open(d.path(), "");
    let host = format!("Host: {}", addr(&srv));
    let before = bots(&srv);
    let body = r#"{"bot":{"name":"other"}}"#;
    let port = addr(&srv).rsplit_once(':').unwrap().1;
    let other_name = format!("Origin: http://localhost:{port}");
    for (origin, site) in [
        (
            "Origin: https://other.example",
            "Sec-Fetch-Site: cross-site",
        ),
        ("Origin: http://127.0.0.1:9", "Sec-Fetch-Site: same-site"),
        (other_name.as_str(), "Sec-Fetch-Site: cross-site"),
        ("Origin: null", "Sec-Fetch-Site: cross-site"),
    ] {
        for kind in [JSON, TEXT, FORM] {
            let page = [
                "Sec-Fetch-Mode: navigate",
                "Sec-Fetch-Dest: document",
                "Connection: close",
            ];
            // Either header alone is enough: older browsers send only one.
            for from in [vec![origin, site], vec![origin], vec![site]] {
                let mut h = vec![host.as_str(), kind];
                h.extend(from);
                h.extend(page);
                let (status, text) = send(&srv, "POST", "/api/bots", &h, body);
                assert_eq!(status, 403, "{h:?}: {text}");
            }
        }
        for (method, path) in [
            ("PUT", "/api/services"),
            ("DELETE", "/api/bots/other"),
            ("PATCH", "/api/bots/other"),
            ("POST", "/api/backup"),
            ("POST", "/api/dispatcher/operation"),
            ("POST", "/login"),
            ("OPTIONS", "/api/bots"),
        ] {
            let (status, text) = send(&srv, method, path, &[&host, origin, site], "");
            assert_eq!(status, 403, "{method} {path}: {text}");
        }
    }
    assert_eq!(bots(&srv), before);
}

#[test]
fn reads_and_sockets_from_other_sites_are_refused() {
    let d = tempfile::tempdir().unwrap();
    let srv = open(d.path(), "");
    let host = format!("Host: {}", addr(&srv));
    let origin = "Origin: https://other.example";
    for path in ["/api/tasks", "/api/stream", "/"] {
        assert_eq!(send(&srv, "GET", path, &[&host, origin], "").0, 403);
        // No `Origin` on a plain subresource or frame.
        for dest in ["Sec-Fetch-Dest: image", "Sec-Fetch-Dest: iframe"] {
            let h = [
                host.as_str(),
                "Sec-Fetch-Site: cross-site",
                "Sec-Fetch-Mode: navigate",
                dest,
            ];
            assert_eq!(send(&srv, "GET", path, &h, "").0, 403, "{path} {dest}");
        }
    }
    for path in [
        "/api/chat/ws",
        "/api/chat/ws?topic=changes",
        "/api/dispatcher/connect?id=default&generation=1&instance=a",
        "/api/dispatcher/tunnel/x",
    ] {
        let mut h = vec![host.as_str(), origin];
        h.extend(WS);
        let (status, text) = send(&srv, "GET", path, &h, "");
        assert_eq!(status, 403, "{path}: {text}");
    }
}

#[test]
fn a_foreign_host_is_refused_on_loopback() {
    let d = tempfile::tempdir().unwrap();
    let srv = open(d.path(), "");
    let port = addr(&srv).rsplit_once(':').unwrap().1;
    let before = bots(&srv);
    for name in ["other.example", "127.0.0.1.other.example", "10.0.0.7"] {
        let host = format!("Host: {name}:{port}");
        let origin = format!("Origin: http://{name}:{port}");
        let h = [
            host.as_str(),
            origin.as_str(),
            "Sec-Fetch-Site: same-origin",
        ];
        for (method, path, body) in [
            ("GET", "/api/tasks", ""),
            ("GET", "/api/stream", ""),
            ("GET", "/", ""),
            ("POST", "/api/bots", r#"{"bot":{"name":"other"}}"#),
            ("POST", "/api/backup", ""),
        ] {
            for h in [&h[..], &h[..1]] {
                let (status, text) = send(&srv, method, path, h, body);
                assert_eq!(status, 404, "{method} {path} {h:?}: {text}");
            }
        }
        let mut ws = h.to_vec();
        ws.extend(WS);
        assert_eq!(send(&srv, "GET", "/api/chat/ws", &ws, "").0, 404);
        // Probes answer on any host, as with a domain.
        assert_eq!(send(&srv, "GET", "/healthz", &h, "").0, 200);
    }
    assert_eq!(bots(&srv), before);
    // Every name of this machine's loopback, any port (a forwarded one).
    for name in ["localhost", "LOCALHOST", "127.0.0.1", "[::1]", "127.0.0.2"] {
        for host in [format!("Host: {name}:{port}"), format!("Host: {name}:80")] {
            let (status, text) = send(&srv, "GET", "/api/tasks", &[&host], "");
            assert_eq!(status, 200, "{host}: {text}");
        }
    }
}

#[test]
fn its_own_pages_and_clients_without_an_origin_are_accepted() {
    let d = tempfile::tempdir().unwrap();
    let srv = open(d.path(), "");
    let port = addr(&srv).rsplit_once(':').unwrap().1;
    for (n, name) in ["127.0.0.1", "localhost", "[::1]"].iter().enumerate() {
        let host = format!("Host: {name}:{port}");
        let origin = format!("Origin: http://{name}:{port}");
        let page = [
            host.as_str(),
            origin.as_str(),
            "Sec-Fetch-Site: same-origin",
        ];
        let body = format!(r#"{{"bot":{{"name":"page{n}"}}}}"#);
        assert_eq!(send(&srv, "POST", "/api/bots", &page, &body).0, 201);
        assert_eq!(send(&srv, "GET", "/api/stream", &page, "").0, 200);
        let mut ws = page.to_vec();
        ws.extend(WS);
        assert_eq!(send(&srv, "GET", "/api/chat/ws", &ws, "").0, 101);
        // The CLI, a node, `curl`; and Axe (macOS), whose `net.fetch` says
        // `none`.
        for (k, extra) in [None, Some("Sec-Fetch-Site: none")].iter().enumerate() {
            let mut h = vec![host.as_str()];
            h.extend(extra);
            let body = format!(r#"{{"bot":{{"name":"cli{n}{k}"}}}}"#);
            assert_eq!(send(&srv, "POST", "/api/bots", &h, &body).0, 201);
            assert_eq!(send(&srv, "GET", "/api/tasks", &h, "").0, 200);
            h.extend(WS);
            assert_eq!(send(&srv, "GET", "/api/chat/ws", &h, "").0, 101);
        }
    }
    // A link on another site opens a portal page in a tab, not the API.
    let host = format!("Host: {}", addr(&srv));
    let link = [
        host.as_str(),
        "Sec-Fetch-Site: cross-site",
        "Sec-Fetch-Mode: navigate",
        "Sec-Fetch-Dest: document",
    ];
    let (status, text) = send(&srv, "GET", "/login", &link, "");
    assert_eq!(status, 303, "{text}");
    assert_eq!(send(&srv, "GET", "/api/tasks", &link, "").0, 403);
}

#[test]
fn a_domain_and_cors_origins_keep_working() {
    let d = tempfile::tempdir().unwrap();
    let srv = open(
        d.path(),
        "[server]\ndomain = \"axe.example\"\nscheme = \"https\"\n\
         cors_origins = [\"https://board.example\"]\n",
    );
    let post = |n: &str, h: &[&str]| {
        let body = format!(r#"{{"bot":{{"name":"{n}"}}}}"#);
        send(&srv, "POST", "/api/bots", h, &body).0
    };
    let portal = "Origin: https://axe.example";
    assert_eq!(post("a", &["Host: axe.example", portal]), 201);
    // A proxy in front that rewrites `Host`.
    let local = format!("Host: {}", addr(&srv));
    assert_eq!(post("b", &[&local, portal]), 201);
    let own = format!("Origin: http://{}", addr(&srv));
    assert_eq!(post("c", &[&local, &own]), 201);
    // The domain's blob and tunnel hosts are other sites.
    for origin in ["https://b.axe.example", "https://t-abc.axe.example"] {
        let origin = format!("Origin: {origin}");
        let h = ["Host: axe.example", &origin, "Sec-Fetch-Site: same-site"];
        assert_eq!(post("d", &h), 403);
    }
    assert_eq!(post("e", &["Host: other.example"]), 404);
    // `cors_origins` read, and never write.
    let board = [
        "Host: axe.example",
        "Origin: https://board.example",
        "Sec-Fetch-Site: cross-site",
    ];
    let (status, text) = send(&srv, "GET", "/api/tasks", &board, "");
    assert_eq!(status, 200, "{text}");
    assert!(text.contains("Access-Control-Allow-Origin: https://board.example"));
    assert_eq!(send(&srv, "OPTIONS", "/api/tasks", &board, "").0, 204);
    assert_eq!(post("f", &board), 403);
}

#[test]
fn an_open_server_on_the_network_answers_by_name_and_address() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("config.toml");
    std::fs::write(&path, "").unwrap();
    let mut cmd = common::server_cmd(
        &d.path().join("t.db"),
        &path,
        &d.path().join("token"),
        &["--listen", "0.0.0.0:0", "--no-auth"],
    );
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::null());
    let mut child = common::ChildGuard::new(cmd.spawn().unwrap());
    let mut line = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(child.stdout.as_mut().unwrap()),
        &mut line,
    )
    .unwrap();
    let port = line.trim().rsplit_once(':').unwrap().1;
    let url = format!("http://127.0.0.1:{port}");
    for (n, name) in ["mac.lan", "10.0.0.7"].iter().enumerate() {
        let post = |bot: String, origin: String| {
            ureq::post(&format!("{url}/api/bots"))
                .set("Host", &format!("{name}:{port}"))
                .set("Origin", &origin)
                .send_json(serde_json::json!({"bot": {"name": bot}}))
                .map(|r| r.status())
        };
        let own = post(format!("lan{n}"), format!("http://{name}:{port}"));
        assert_eq!(own.unwrap(), 201);
        assert!(matches!(
            post(format!("other{n}"), "http://other.example".into()),
            Err(ureq::Error::Status(403, _))
        ));
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// With sign-in on nothing changes: the credential decides.
#[test]
fn a_server_with_sign_in_is_unchanged() {
    let d = tempfile::tempdir().unwrap();
    let srv = Server::start(d.path());
    let h = [
        "Host: other.example",
        "Origin: https://other.example",
        "Sec-Fetch-Site: cross-site",
    ];
    assert_eq!(send(&srv, "GET", "/api/tasks", &h, "").0, 401);
    let key = format!("Authorization: Bearer {TOKEN}");
    let mut signed = h.to_vec();
    signed.push(&key);
    assert_eq!(send(&srv, "GET", "/api/tasks", &signed, "").0, 200);
}
