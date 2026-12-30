//! Tunnels (Milestone 4): end to end. A real `axe server` with `[server]
//! domain`, a real `axe node` process on its control socket, and a browser
//! stand-in with a cookie jar that keeps host-only and `Domain` cookies as
//! browsers do. It signs in to the portal with `axe web login-link`, opens
//! the URL `axe tunnel add` prints and goes through the owner hand-off.
//!
//! - a dev server speaking Vite's HMR protocol over a WebSocket (and, with
//!   `AXE_E2E_VITE=<vite/bin/vite.js>`, a real Vite: the ignored test CI
//!   runs on its own);
//! - uploads and downloads far past the 8 MiB request buffer, streamed with
//!   bounded server and node memory;
//! - a hostile app setting `Domain` and `axe*` cookies: stripped, and the
//!   portal session and the other tunnels' sign-ins stay intact;
//! - Telegram-only and `[tunnels] enabled = false` servers: `axe tunnel
//!   add` is refused and no tunnel route reaches an app.
mod common;

use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use axe::tunnel_wire::{self, Activity};
use common::{Server, Worker, TOKEN};
use sha2::{Digest, Sha256};
use tungstenite::client::IntoClientRequest;
use tungstenite::Message;

const PORTAL: &str = "axe.lan";

/// The server, its config and a connected `axe node` process.
struct Rig {
    dir: tempfile::TempDir,
    srv: Server,
    node: Worker,
}

/// The config server and node share: `server` goes under `[server]`,
/// `tunnels` under `[tunnels]`.
fn write_config(dir: &Path, server: &str, tunnels: &str) -> PathBuf {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let path = dir.join("config.toml");
    std::fs::write(
        &path,
        format!(
            r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1
[server]
{server}
[tunnels]
{tunnels}
[forms]
key_file = "{key}"
"#,
            ws = ws.display(),
            logs = dir.join("logs").display(),
            key = dir.join("node.key").display(),
        ),
    )
    .unwrap();
    path
}

fn rig(server: &str, tunnels: &str) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let config = write_config(dir.path(), server, tunnels);
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let node = srv.dispatcher(&[], &[]);
    let deadline = Instant::now() + Duration::from_secs(30);
    while srv.get("/api/dispatcher")["connected"] != true {
        assert!(Instant::now() < deadline, "the node never connected");
        std::thread::sleep(Duration::from_millis(100));
    }
    Rig { dir, srv, node }
}

impl Rig {
    fn addr(&self) -> String {
        self.srv.url.strip_prefix("http://").unwrap().to_string()
    }

    /// A task that owns tunnels; blocked, so the node never runs it.
    fn task(&self) -> String {
        let out = self.srv.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            "owns tunnels",
        ]);
        let n = out
            .split_whitespace()
            .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
            .unwrap_or_else(|| panic!("{out}"))
            .to_string();
        self.srv.ok(&["task", "set", &n, "--state", "blocked"]);
        n
    }

    /// `axe tunnel add <port>` as a task session runs it: the URL it prints.
    fn tunnel(&self, port: u16) -> String {
        let n = self.task();
        let out = self
            .srv
            .cli(&["tunnel", "add", &port.to_string()])
            .env("AXE_TASK", &n)
            .env_remove("AXE_BOT")
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        let url = String::from_utf8(out.stdout).unwrap().trim().to_string();
        assert!(
            url.starts_with("http://t-") && url.ends_with(&format!(".{PORTAL}/")),
            "{url}"
        );
        url
    }

    fn show(&self, id: &str) -> serde_json::Value {
        serde_json::from_str(&self.srv.ok(&["tunnel", "show", id, "--json"])).unwrap()
    }

    /// A browser signed in to the portal through a one-time login link.
    fn browser(&self) -> Browser {
        let mut b = Browser::new(self.addr());
        let link = self.srv.ok(&["web", "login-link"]);
        let link = link
            .split_whitespace()
            .find(|w| w.starts_with("http"))
            .unwrap();
        assert!(link.starts_with(&format!("http://{PORTAL}/")), "{link}");
        b.navigate(link);
        assert!(
            b.jar
                .iter()
                .any(|c| c.name == "axe_read" && c.host == PORTAL && !c.domain),
            "{:?}",
            b.jar
        );
        b
    }
}

/// The tunnel id in a tunnel URL.
fn id_of(url: &str) -> String {
    url.strip_prefix("http://t-")
        .unwrap()
        .split('.')
        .next()
        .unwrap()
        .to_string()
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

/// Reads one response head from a connection the server closes after it.
fn read_reply_head(r: &mut BufReader<TcpStream>) -> (u16, Vec<(String, String)>) {
    let act = Activity::new(Duration::from_secs(60));
    let head = tunnel_wire::read_head(r, &act).unwrap().unwrap();
    (head.status().unwrap(), head.headers)
}

/// A browser cookie, host-only (`domain == false`) or for `host` and below.
#[derive(Clone, Debug)]
struct Cookie {
    name: String,
    value: String,
    host: String,
    domain: bool,
}

/// What a browser does that matters here: one cookie jar across hosts
/// (RFC 6265 domain matching), redirects, and the `Sec-Fetch-*` and
/// `Origin` headers it sends. Every host resolves to the test server.
struct Browser {
    addr: String,
    jar: Vec<Cookie>,
}

const NAVIGATE: &str =
    "Sec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\nAccept: text/html,*/*;q=0.8\r\n";

fn split_url(url: &str) -> (String, String) {
    let rest = url.strip_prefix("http://").unwrap();
    match rest.find('/') {
        Some(i) => (rest[..i].to_string(), rest[i..].to_string()),
        None => (rest.to_string(), "/".to_string()),
    }
}

impl Browser {
    fn new(addr: String) -> Self {
        Browser {
            addr,
            jar: Vec::new(),
        }
    }

    fn cookie_header(&self, host: &str) -> Option<String> {
        let sent: Vec<String> = self
            .jar
            .iter()
            .filter(|c| c.host == host || (c.domain && host.ends_with(&format!(".{}", c.host))))
            .map(|c| format!("{}={}", c.name, c.value))
            .collect();
        (!sent.is_empty()).then(|| sent.join("; "))
    }

    /// Keeps a `Set-Cookie` from `host` as a browser would: a `Domain` the
    /// host is not in is refused; `Max-Age=0` removes.
    fn store(&mut self, host: &str, set_cookie: &str) {
        let mut parts = set_cookie.split(';');
        let (name, value) = parts.next().unwrap().trim().split_once('=').unwrap();
        let mut cookie = Cookie {
            name: name.to_string(),
            value: value.to_string(),
            host: host.to_string(),
            domain: false,
        };
        let mut gone = false;
        for attr in parts.map(str::trim) {
            let (k, v) = attr.split_once('=').unwrap_or((attr, ""));
            if k.eq_ignore_ascii_case("domain") {
                let d = v.trim_start_matches('.').to_ascii_lowercase();
                if host != d && !host.ends_with(&format!(".{d}")) {
                    return;
                }
                cookie.host = d;
                cookie.domain = true;
            }
            if k.eq_ignore_ascii_case("max-age") && v.trim() == "0" {
                gone = true;
            }
        }
        self.jar.retain(|c| {
            !(c.name == cookie.name && c.host == cookie.host && c.domain == cookie.domain)
        });
        if !gone {
            self.jar.push(cookie);
        }
    }

    /// A script's cookie write (`document.cookie`): no server sees it.
    fn script_sets(&mut self, name: &str, value: &str, domain: &str) {
        self.jar.push(Cookie {
            name: name.into(),
            value: value.into(),
            host: domain.into(),
            domain: true,
        });
    }

    fn connect(&self) -> TcpStream {
        let s = TcpStream::connect(&self.addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
        s
    }

    /// One request; keeps the cookies it sets.
    fn request(&mut self, method: &str, url: &str, extra: &str, body: &[u8]) -> Reply {
        let (host, target) = split_url(url);
        let mut head = format!("{method} {target} HTTP/1.1\r\nHost: {host}\r\n");
        if let Some(c) = self.cookie_header(&host) {
            head.push_str(&format!("Cookie: {c}\r\n"));
        }
        if !body.is_empty() {
            head.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        head.push_str(extra);
        head.push_str("\r\n");
        let mut s = self.connect();
        s.write_all(head.as_bytes()).unwrap();
        s.write_all(body).unwrap();
        let mut r = BufReader::new(s);
        let (status, headers) = read_reply_head(&mut r);
        let mut body = Vec::new();
        r.read_to_end(&mut body).unwrap();
        for (k, v) in &headers {
            if k.eq_ignore_ascii_case("set-cookie") {
                self.store(&host, v);
            }
        }
        Reply {
            status,
            headers,
            body,
        }
    }

    /// A top-level navigation, following redirects; returns the last URL
    /// and the page, and the URLs on the way.
    fn navigate(&mut self, url: &str) -> (String, Reply, Vec<String>) {
        let mut url = url.to_string();
        let mut hops = Vec::new();
        for _ in 0..10 {
            let r = self.request("GET", &url, NAVIGATE, b"");
            if !matches!(r.status, 301 | 302 | 303 | 307) {
                return (url, r, hops);
            }
            let loc = r.header("location").unwrap().to_string();
            hops.push(url.clone());
            url = if loc.starts_with('/') {
                format!("http://{}{loc}", split_url(&url).0)
            } else {
                loc
            };
        }
        panic!("redirect loop: {hops:?}");
    }

    /// A page's own `fetch()` or module script load (not a navigation).
    fn fetch(&mut self, url: &str) -> Reply {
        let (host, _) = split_url(url);
        self.request(
            "GET",
            url,
            &format!("Sec-Fetch-Mode: cors\r\nSec-Fetch-Dest: script\r\nOrigin: http://{host}\r\nAccept: */*\r\n"),
            b"",
        )
    }

    /// `new WebSocket(url, protocol)` from a page on the same host.
    fn websocket(
        &self,
        url: &str,
        protocol: &str,
    ) -> Result<
        (
            tungstenite::WebSocket<TcpStream>,
            tungstenite::handshake::client::Response,
        ),
        tungstenite::Error,
    > {
        let (host, _) = split_url(url);
        let mut req = url.replacen("http://", "ws://", 1).into_client_request()?;
        let h = req.headers_mut();
        h.insert("Origin", format!("http://{host}").parse().unwrap());
        h.insert("Sec-WebSocket-Protocol", protocol.parse().unwrap());
        if let Some(c) = self.cookie_header(&host) {
            h.insert("Cookie", c.parse().unwrap());
        }
        tungstenite::client(req, self.connect()).map_err(|e| match e {
            tungstenite::HandshakeError::Failure(e) => e,
            tungstenite::HandshakeError::Interrupted(_) => panic!("blocking socket"),
        })
    }
}

/// Text messages from `ws` until `want` matches one (or 20 s pass).
fn read_until(
    ws: &mut tungstenite::WebSocket<TcpStream>,
    want: impl Fn(&serde_json::Value) -> bool,
) -> serde_json::Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        assert!(Instant::now() < deadline, "no matching message");
        match ws.read().unwrap() {
            Message::Text(t) => {
                let v: serde_json::Value = serde_json::from_str(t.as_str()).unwrap();
                if want(&v) {
                    return v;
                }
            }
            Message::Close(c) => panic!("closed: {c:?}"),
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// A dev server that speaks Vite's HMR protocol (as Vite 8 does): it only
// answers `localhost` and IP `Host`s (`server.allowedHosts`), serves
// `/@vite/client` with a `wsToken`, and upgrades `/?token=<wsToken>` with
// subprotocol `vite-hmr`, says `connected`, and pushes `update` when a
// module changes. Clients' messages (`custom` events) are kept.

struct Dev {
    token: String,
    module: Mutex<(u64, String)>,
    clients: Mutex<Vec<mpsc::Sender<String>>>,
    heard: Mutex<Vec<String>>,
    hosts: Mutex<Vec<String>>,
}

impl Dev {
    fn new() -> Arc<Self> {
        Arc::new(Dev {
            token: "Tok-3n_x".into(),
            module: Mutex::new((0, "export const msg = \"v1\";\n".into())),
            clients: Mutex::default(),
            heard: Mutex::default(),
            hosts: Mutex::default(),
        })
    }

    /// Saves `/src/main.js` and tells every HMR client.
    fn edit(&self, source: &str) -> u64 {
        let mut m = self.module.lock().unwrap();
        m.0 += 1;
        m.1 = source.to_string();
        let update = serde_json::json!({"type":"update","updates":[{"type":"js-update",
            "path":"/src/main.js","acceptedPath":"/src/main.js","timestamp":m.0}]});
        self.clients
            .lock()
            .unwrap()
            .retain(|c| c.send(update.to_string()).is_ok());
        m.0
    }

    fn start(self: &Arc<Self>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let dev = Arc::clone(self);
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let dev = Arc::clone(&dev);
                std::thread::spawn(move || {
                    let _ = dev.serve(s);
                });
            }
        });
        port
    }

    fn serve(&self, s: TcpStream) -> std::io::Result<()> {
        let mut w = s.try_clone()?;
        let mut r = BufReader::new(s.try_clone()?);
        let act = Activity::new(Duration::from_secs(30));
        let Some(head) = tunnel_wire::read_head(&mut r, &act)? else {
            return Ok(());
        };
        let host = head.get("host").unwrap_or("").to_string();
        self.hosts.lock().unwrap().push(host.clone());
        let name = host.rsplit_once(':').map_or(host.as_str(), |(h, _)| h);
        let respond = |w: &mut TcpStream, status: &str, kind: &str, body: &str| {
            write!(
                w,
                "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\n\r\n{body}",
                body.len()
            )
        };
        if name != "localhost" && name.parse::<std::net::IpAddr>().is_err() {
            return respond(
                &mut w,
                "403 Forbidden",
                "text/plain",
                &format!("Blocked request. This host ({host:?}) is not allowed."),
            );
        }
        let target = head.line.split(' ').nth(1).unwrap_or("/").to_string();
        let (path, query) = target.split_once('?').unwrap_or((&target, ""));
        if head
            .get("upgrade")
            .is_some_and(|u| u.eq_ignore_ascii_case("websocket"))
        {
            let protocol = head.get("sec-websocket-protocol").unwrap_or("");
            if path != "/" || query != format!("token={}", self.token) || protocol != "vite-hmr" {
                return respond(&mut w, "400 Bad Request", "text/plain", "bad hmr request");
            }
            let key = head.get("sec-websocket-key").unwrap_or("");
            write!(
                w,
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {}\r\nSec-WebSocket-Protocol: vite-hmr\r\n\r\n",
                tungstenite::handshake::derive_accept_key(key.as_bytes())
            )?;
            return self.hmr(s);
        }
        match path {
            "/" | "/index.html" => respond(
                &mut w,
                "200 OK",
                "text/html",
                "<!doctype html><script type=\"module\" src=\"/@vite/client\"></script>\
                 <div id=\"app\"></div><script type=\"module\" src=\"/src/main.js\"></script>",
            ),
            "/@vite/client" => respond(
                &mut w,
                "200 OK",
                "text/javascript",
                &format!(
                    "const wsToken = \"{}\";\nconst socket = new WebSocket(`ws://${{location.host}}/?token=${{wsToken}}`, \"vite-hmr\");\n",
                    self.token
                ),
            ),
            "/src/main.js" => {
                let m = self.module.lock().unwrap().1.clone();
                respond(&mut w, "200 OK", "text/javascript", &m)
            }
            _ => respond(&mut w, "404 Not Found", "text/plain", "not found"),
        }
    }

    /// One HMR client: `connected`, then updates out and events in.
    fn hmr(&self, s: TcpStream) -> std::io::Result<()> {
        s.set_read_timeout(Some(Duration::from_millis(50)))?;
        let mut ws =
            tungstenite::WebSocket::from_raw_socket(s, tungstenite::protocol::Role::Server, None);
        let (tx, rx) = mpsc::channel();
        self.clients.lock().unwrap().push(tx);
        if ws.send(Message::text(r#"{"type":"connected"}"#)).is_err() {
            return Ok(());
        }
        loop {
            match ws.read() {
                Ok(Message::Text(t)) => self.heard.lock().unwrap().push(t.to_string()),
                Ok(Message::Close(_)) => return Ok(()),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(_) => return Ok(()),
            }
            while let Ok(m) = rx.try_recv() {
                if ws.send(Message::text(m)).is_err() {
                    return Ok(());
                }
            }
        }
    }
}

/// `const wsToken = "<token>"` in a Vite client script.
fn ws_token(client: &str) -> String {
    let rest = client.split("const wsToken = \"").nth(1).expect(client);
    rest.split('"').next().unwrap().to_string()
}

/// The page load and HMR a browser does on a Vite dev server behind
/// `url`: index.html, the client, the module (`v1`); the HMR socket; a
/// module `edit` arriving as an `update`, and the module fetched again
/// with its timestamp (`v2`).
fn hmr_session(rig: &Rig, url: &str, v1: &str, v2: &str, edit: &dyn Fn()) {
    let id = id_of(url);
    let mut browser = rig.browser();

    // Opening the printed URL: the tunnel host sends the browser to the
    // portal, the portal (signed in) back with a one-time code, and the
    // tunnel host sets its own host-only cookie and lands on `/`.
    let (at, page, hops) = browser.navigate(url);
    assert_eq!(at, url, "{hops:?}");
    assert_eq!(page.status, 200, "{page:?}");
    assert!(hops[1].starts_with(&format!("http://{PORTAL}/tunnel/auth?tunnel={id}&")));
    assert!(hops[2].starts_with(&format!("{url}__axe_tunnel_auth?code=")));
    let host = format!("t-{id}.{PORTAL}");
    assert!(browser
        .jar
        .iter()
        .any(|c| c.name == "axe_tunnel" && c.host == host && !c.domain));
    assert!(page.text().contains("/@vite/client"), "{}", page.text());

    let client = browser.fetch(&format!("{url}@vite/client"));
    assert_eq!(client.status, 200, "{client:?}");
    let token = ws_token(&client.text());
    let module = browser.fetch(&format!("{url}src/main.js"));
    assert_eq!(module.status, 200);
    assert!(module.text().contains(v1), "{}", module.text());

    // Without the tunnel cookie the HMR socket is refused (not a navigation).
    let stranger = Browser::new(rig.addr());
    match stranger.websocket(&format!("{url}?token={token}"), "vite-hmr") {
        Err(tungstenite::Error::Http(r)) => assert_eq!(r.status(), 401),
        other => panic!("{:?}", other.map(|(_, r)| r)),
    }
    // A wrong token: the dev server's own refusal comes back as it is.
    match browser.websocket(&format!("{url}?token=nope"), "vite-hmr") {
        Err(tungstenite::Error::Http(r)) => assert!(r.status().is_client_error(), "{r:?}"),
        other => panic!("{:?}", other.map(|(_, r)| r)),
    }

    let (mut ws, resp) = browser
        .websocket(&format!("{url}?token={token}"), "vite-hmr")
        .unwrap();
    assert_eq!(resp.status(), 101);
    assert_eq!(
        resp.headers()
            .get("sec-websocket-protocol")
            .and_then(|v| v.to_str().ok()),
        Some("vite-hmr")
    );
    read_until(&mut ws, |m| m["type"] == "connected");
    // Browser to dev server: a client event, as the HMR client sends.
    ws.send(Message::text(
        r#"{"type":"custom","event":"vite:invalidate","data":{"path":"/src/main.js","message":"from the browser"}}"#,
    ))
    .unwrap();
    // Dev server to browser: the edit arrives as an update for the module.
    edit();
    let update = read_until(&mut ws, |m| {
        m["type"] == "update" && m["updates"][0]["path"] == "/src/main.js"
    });
    let ts = &update["updates"][0]["timestamp"];
    let module = browser.fetch(&format!("{url}src/main.js?t={ts}"));
    assert_eq!(module.status, 200);
    assert!(module.text().contains(v2), "{}", module.text());
    ws.close(None).unwrap();
    let _ = read_until_closed(&mut ws);

    // The access log has the page loads and the socket (101).
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let show = rig.show(&id);
        let lines = show["requests"].as_array().unwrap().clone();
        if lines.iter().any(|l| l["status"] == 101) {
            assert!(lines
                .iter()
                .any(|l| l["path"] == "/src/main.js" && l["status"] == 200));
            assert!(lines.iter().all(|l| l["path"] != "/?token=nope"));
            assert!(lines
                .iter()
                .filter(|l| l["status"] == 101)
                .all(|l| l["who"] == "owner" && l["bytes_in"].as_i64().unwrap() > 0));
            break;
        }
        assert!(Instant::now() < deadline, "no 101 line: {show}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn read_until_closed(ws: &mut tungstenite::WebSocket<TcpStream>) -> tungstenite::Result<()> {
    loop {
        ws.read()?;
    }
}

#[test]
fn dev_server_hmr_over_websocket() {
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let dev = Dev::new();
    let url = rig.tunnel(dev.start());
    let edited = Arc::clone(&dev);
    hmr_session(&rig, &url, "v1", "v2", &|| {
        edited.edit("export const msg = \"v2\";\n");
    });
    // The dev server only ever saw its own loopback `Host`, so its host
    // check passed; and it heard the browser's event.
    let hosts = dev.hosts.lock().unwrap().clone();
    assert!(!hosts.is_empty());
    assert!(
        hosts.iter().all(|h| h.starts_with("127.0.0.1:")),
        "{hosts:?}"
    );
    let heard = dev.heard.lock().unwrap().clone();
    assert!(
        heard.iter().any(|m| m.contains("from the browser")),
        "{heard:?}"
    );
}

/// The same with a real Vite dev server: `AXE_E2E_VITE` names its
/// `vite/bin/vite.js` (CI installs one; `node` must be on PATH).
#[test]
#[ignore = "needs AXE_E2E_VITE=<path to vite/bin/vite.js> and node"]
fn real_vite_hmr_over_websocket() {
    let vite = std::env::var("AXE_E2E_VITE").expect("AXE_E2E_VITE");
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let app = rig.dir.path().join("vite-app");
    std::fs::create_dir_all(app.join("src")).unwrap();
    std::fs::write(
        app.join("index.html"),
        "<!doctype html><div id=\"app\"></div><script type=\"module\" src=\"/src/main.js\"></script>\n",
    )
    .unwrap();
    let main = app.join("src/main.js");
    let module = |v: &str| {
        format!("document.querySelector('#app').textContent = '{v}';\nif (import.meta.hot) import.meta.hot.accept();\n")
    };
    std::fs::write(&main, module("hmr-one")).unwrap();
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let child = std::process::Command::new("node")
        .arg(&vite)
        .args([
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--strictPort",
        ])
        .current_dir(&app)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let _vite = Kill(child);
    let deadline = Instant::now() + Duration::from_secs(60);
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(Instant::now() < deadline, "vite never listened");
        std::thread::sleep(Duration::from_millis(200));
    }
    let url = rig.tunnel(port);
    hmr_session(&rig, &url, "hmr-one", "hmr-two", &|| {
        std::fs::write(&main, module("hmr-two")).unwrap();
    });
}

// ---------------------------------------------------------------------------
// Large bodies.

/// Peak resident memory of a process, in bytes (`VmHWM`).
fn peak_rss(pid: u32) -> u64 {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    let kb: u64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .unwrap()
        .trim()
        .trim_end_matches("kB")
        .trim()
        .parse()
        .unwrap();
    kb * 1024
}

/// How much a process's peak grew between two [`peak_rss`] readings. The
/// kernel adds the peak up from per-CPU counts without waiting for them, so
/// a later reading can be a little lower: that peak did not grow.
fn peak_growth(before: u64, after: u64) -> u64 {
    after.saturating_sub(before)
}

/// Deterministic incompressible-looking bytes: block `i` of 64 KiB.
fn block(i: u64) -> Vec<u8> {
    let mut x = i.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    (0..64 * 1024 / 8)
        .flat_map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x.to_le_bytes()
        })
        .collect()
}

const MIB: u64 = 1024 * 1024;
/// Far past the server's 8 MiB request buffer (and under the default
/// 64 MiB tunnel body cap).
const UPLOAD: u64 = 48 * MIB;
const DOWNLOAD: u64 = 96 * MIB;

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

    /// Whether it opened (else 60 s passed).
    fn wait(&self) -> bool {
        let g = self.open.lock().unwrap();
        let (g, _) = self
            .cv
            .wait_timeout_while(g, Duration::from_secs(60), |o| !*o)
            .unwrap();
        *g
    }
}

#[derive(Default)]
struct Files {
    /// Upload bytes the app has read.
    uploaded: AtomicU64,
    /// Holds the download after its first half.
    gate: Gate,
    /// The browser never got the first half while the app held the rest.
    stalled: std::sync::atomic::AtomicBool,
}

/// `POST /upload` hashes the body as it arrives; `GET /download` sends
/// `DOWNLOAD` bytes (chunked with `?chunked`), pausing at half until the
/// gate opens.
fn files_app(files: Arc<Files>) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let files = Arc::clone(&files);
            std::thread::spawn(move || {
                let _ = serve_files(s, &files);
            });
        }
    });
    port
}

fn serve_files(s: TcpStream, files: &Files) -> std::io::Result<()> {
    let mut w = s.try_clone()?;
    let mut r = BufReader::new(s);
    let act = Activity::new(Duration::from_secs(60));
    let Some(head) = tunnel_wire::read_head(&mut r, &act)? else {
        return Ok(());
    };
    let target = head.line.split(' ').nth(1).unwrap_or("/").to_string();
    if target == "/upload" {
        let length: u64 = head.get("content-length").unwrap().parse().unwrap();
        let mut hash = Sha256::new();
        let mut buf = vec![0; 64 * 1024];
        let mut left = length;
        while left > 0 {
            let n = r.read(&mut buf[..left.min(64 * 1024) as usize])?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
            left -= n as u64;
            files.uploaded.fetch_add(n as u64, Ordering::SeqCst);
        }
        let body = format!("{} {}", length - left, hex(&hash.finalize()));
        write!(
            w,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )?;
        return w.flush();
    }
    if !target.starts_with("/download") {
        w.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")?;
        return w.flush();
    }
    let chunked = target == "/download?chunked";
    if chunked {
        w.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/octet-stream\r\n\r\n")?;
    } else {
        write!(
            w,
            "HTTP/1.1 200 OK\r\nContent-Length: {DOWNLOAD}\r\nContent-Type: application/octet-stream\r\n\r\n"
        )?;
    }
    let blocks = DOWNLOAD / (64 * 1024);
    for i in 0..blocks {
        if i == blocks / 2 {
            w.flush()?;
            if !files.gate.wait() {
                files.stalled.store(true, Ordering::SeqCst);
            }
        }
        let b = block(i);
        if chunked {
            write!(w, "{:x}\r\n", b.len())?;
            w.write_all(&b)?;
            w.write_all(b"\r\n")?;
        } else {
            w.write_all(&b)?;
        }
    }
    if chunked {
        w.write_all(b"0\r\n\r\n")?;
    }
    w.flush()
}

/// Reads a chunked body from `r` into `sink`; returns its size.
fn read_chunked(r: &mut BufReader<TcpStream>, mut sink: impl FnMut(&[u8])) -> u64 {
    use std::io::BufRead;
    let mut total = 0;
    loop {
        let mut line = String::new();
        r.read_line(&mut line).unwrap();
        let size = u64::from_str_radix(line.trim(), 16).unwrap();
        if size == 0 {
            let mut end = String::new();
            r.read_line(&mut end).unwrap();
            return total;
        }
        let mut buf = vec![0; size as usize];
        r.read_exact(&mut buf).unwrap();
        sink(&buf);
        total += size;
        let mut crlf = [0u8; 2];
        r.read_exact(&mut crlf).unwrap();
    }
}

#[test]
fn large_uploads_and_downloads_stream_with_bounded_memory() {
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let files = Arc::new(Files::default());
    let url = rig.tunnel(files_app(Arc::clone(&files)));
    let id = id_of(&url);
    let host = format!("t-{id}.{PORTAL}");
    let mut browser = rig.browser();
    let (_, page, _) = browser.navigate(&url);
    assert_eq!(page.status, 404, "the app has no `/`: {page:?}");
    let cookie = browser.cookie_header(&host).unwrap();
    let node_pid = rig.node.0.id();
    let (srv_before, node_before) = (peak_rss(rig.srv.child.id()), peak_rss(node_pid));

    // Upload: the app hashes 12 MiB (more than the 8 MiB buffer) before the
    // browser sends the rest, so nothing holds the whole body.
    let mut s = browser.connect();
    write!(
        s,
        "POST /upload HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nContent-Type: application/octet-stream\r\nContent-Length: {UPLOAD}\r\n\r\n"
    )
    .unwrap();
    let mut sent = Sha256::new();
    let blocks = UPLOAD / (64 * 1024);
    for i in 0..blocks {
        let b = block(i);
        s.write_all(&b).unwrap();
        sent.update(&b);
        if i == 16 * MIB / (64 * 1024) {
            let t = Instant::now();
            while files.uploaded.load(Ordering::SeqCst) < 12 * MIB {
                assert!(t.elapsed() < Duration::from_secs(30), "upload not streamed");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
    let mut r = BufReader::new(s);
    let (status, _) = read_reply_head(&mut r);
    let mut body = String::new();
    r.read_to_string(&mut body).unwrap();
    assert_eq!(status, 200, "{body}");
    assert_eq!(body, format!("{UPLOAD} {}", hex(&sent.finalize())));

    // Downloads, by length and chunked: the browser has the first half
    // while the app still holds the second.
    for (target, chunked) in [("/download", false), ("/download?chunked", true)] {
        *files.gate.open.lock().unwrap() = false;
        let mut s = browser.connect();
        write!(
            s,
            "GET {target} HTTP/1.1\r\nHost: {host}\r\nCookie: {cookie}\r\nAccept: */*\r\nSec-Fetch-Mode: cors\r\n\r\n"
        )
        .unwrap();
        let mut r = BufReader::new(s);
        let (status, headers) = read_reply_head(&mut r);
        assert_eq!(status, 200, "{target}");
        assert_eq!(
            tunnel_wire::get(&headers, "transfer-encoding").is_some(),
            chunked,
            "{headers:?}"
        );
        let mut got = Sha256::new();
        let mut seen = 0u64;
        let half = DOWNLOAD / 2;
        let opener = {
            let files = Arc::clone(&files);
            move |seen: u64| {
                if seen >= half {
                    files.gate.open();
                }
            }
        };
        if chunked {
            let mut n = 0;
            seen = read_chunked(&mut r, |b| {
                got.update(b);
                n += b.len() as u64;
                opener(n);
            });
        } else {
            let mut buf = vec![0; 64 * 1024];
            loop {
                let n = r.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                got.update(&buf[..n]);
                seen += n as u64;
                opener(seen);
            }
        }
        assert_eq!(seen, DOWNLOAD, "{target}");
        assert!(
            !files.stalled.load(Ordering::SeqCst),
            "{target}: response buffered"
        );
        let mut want = Sha256::new();
        for i in 0..DOWNLOAD / (64 * 1024) {
            want.update(block(i));
        }
        assert_eq!(got.finalize(), want.finalize(), "{target}");
    }

    // 48 MiB in and 192 MiB out moved through server and node with no
    // more than a little extra memory in either.
    for (what, pid, before) in [
        ("server", rig.srv.child.id(), srv_before),
        ("node", node_pid, node_before),
    ] {
        let grew = peak_growth(before, peak_rss(pid));
        assert!(grew < 24 * MIB, "{what} peak grew {} MiB", grew / MIB);
    }

    // The access log counts every byte.
    let show = rig.show(&id);
    let lines = show["requests"].as_array().unwrap();
    let upload = lines.iter().find(|l| l["method"] == "POST").unwrap();
    assert!(upload["bytes_in"].as_u64().unwrap() >= UPLOAD, "{upload}");
    assert_eq!(upload["status"], 200);
    assert!(
        lines
            .iter()
            .filter(|l| l["path"] == "/download")
            .all(|l| l["bytes_out"].as_u64().unwrap() >= DOWNLOAD),
        "{show}"
    );
}

// ---------------------------------------------------------------------------
// A hostile app.

/// `/echo` returns the `Cookie` header the app received; any other path
/// is a page that, when `hostile`, sets every cookie a hostile app would
/// try.
fn cookie_app(hits: Arc<AtomicU64>, hostile: bool) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            hits.fetch_add(1, Ordering::SeqCst);
            std::thread::spawn(move || {
                let mut w = s.try_clone().unwrap();
                let mut r = BufReader::new(s);
                let act = Activity::new(Duration::from_secs(30));
                let Ok(Some(head)) = tunnel_wire::read_head(&mut r, &act) else {
                    return;
                };
                let path = head.line.split(' ').nth(1).unwrap_or("/");
                let (extra, body) = if !hostile && path != "/echo" {
                    (String::new(), "<html>app</html>".to_string())
                } else if path == "/echo" {
                    (
                        String::new(),
                        format!("cookie: {}", head.get("cookie").unwrap_or("")),
                    )
                } else {
                    (
                        [
                            "sid=app; Path=/; HttpOnly",
                            "toss=1; Domain=axe.lan; Path=/",
                            "toss2=1; domain=.AXE.LAN; path=/",
                            "sibling=1; Domain=t-zzzz.axe.lan",
                            "axe_read=planted; Domain=axe.lan; Path=/",
                            "AXE_READ=planted; Path=/",
                            "__Host-axe_read=planted; Secure; Path=/",
                            "axe_tunnel=forged; Path=/; Max-Age=0",
                            "__Secure-axe_tunnel=forged; Secure; Domain=axe.lan",
                            "axe=1",
                        ]
                        .iter()
                        .map(|c| format!("Set-Cookie: {c}\r\n"))
                        .collect(),
                        "<html>hostile</html>".to_string(),
                    )
                };
                let _ = write!(
                    w,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n{extra}\r\n{body}",
                    body.len()
                );
            });
        }
    });
    port
}

#[test]
fn hostile_app_cookies_are_stripped_and_sessions_stay_isolated() {
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let hits = Arc::new(AtomicU64::new(0));
    let hostile = rig.tunnel(cookie_app(Arc::clone(&hits), true));
    let victim = rig.tunnel(cookie_app(Arc::clone(&hits), false));
    let (hid, vid) = (id_of(&hostile), id_of(&victim));
    let (hhost, vhost) = (format!("t-{hid}.{PORTAL}"), format!("t-{vid}.{PORTAL}"));
    let mut browser = rig.browser();
    let portal_session = browser.cookie_header(PORTAL).unwrap();
    let tasks = format!("http://{PORTAL}/api/tasks");
    assert_eq!(browser.fetch(&tasks).status, 200);
    let (_, page, _) = browser.navigate(&victim);
    assert_eq!(page.status, 200);
    let victim_cookie = browser.cookie_header(&vhost).unwrap();

    // The hostile page: only host-only, non-axe cookies reach the browser.
    let (_, page, _) = browser.navigate(&hostile);
    assert_eq!(page.status, 200, "{page:?}");
    assert_eq!(page.text(), "<html>hostile</html>");
    assert_eq!(
        page.all("set-cookie"),
        vec![
            "sid=app; Path=/; HttpOnly",
            "toss=1; Path=/",
            "toss2=1; path=/",
            "sibling=1",
        ],
        "{page:?}"
    );
    // So the jar holds them for the hostile host alone, and its own
    // sign-in cookie was not removed.
    for c in browser.jar.iter().filter(|c| c.host != PORTAL) {
        assert!(!c.domain, "{c:?}");
        assert!(c.host == hhost || c.host == vhost, "{c:?}");
    }
    assert!(browser
        .jar
        .iter()
        .any(|c| c.name == "axe_tunnel" && c.host == hhost));
    assert_eq!(browser.cookie_header(PORTAL).unwrap(), portal_session);
    assert_eq!(browser.cookie_header(&vhost).unwrap(), victim_cookie);

    // The portal session works, and the victim app sees none of them.
    assert_eq!(browser.fetch(&tasks).status, 200);
    let echo = browser.fetch(&format!("{victim}echo"));
    assert_eq!(echo.text(), "cookie: ");

    // What stays open (R2): page scripts can set `Domain` cookies. A
    // planted session cookie does not sign the portal out, the hostile
    // tunnel's own sign-in does not open the victim, and no axe cookie
    // reaches either app.
    let hostile_auth = browser
        .jar
        .iter()
        .find(|c| c.name == "axe_tunnel" && c.host == hhost)
        .unwrap()
        .value
        .clone();
    browser.script_sets("axe_read", "planted", PORTAL);
    browser.script_sets("axe_tunnel", &hostile_auth, PORTAL);
    browser.script_sets("pref", "dark", PORTAL);
    assert!(browser.cookie_header(PORTAL).unwrap().contains("planted"));
    assert_eq!(browser.fetch(&tasks).status, 200);
    let echo = browser.fetch(&format!("{victim}echo"));
    assert_eq!(echo.status, 200);
    assert_eq!(echo.text(), "cookie: pref=dark");
    // Without the victim's own sign-in, the tossed one is no key.
    browser
        .jar
        .retain(|c| !(c.name == "axe_tunnel" && c.host == vhost));
    let before = hits.load(Ordering::SeqCst);
    let r = browser.fetch(&format!("{victim}echo"));
    assert_eq!(r.status, 401, "{r:?}");
    let r = browser.request("GET", &format!("{victim}echo"), NAVIGATE, b"");
    assert_eq!(r.status, 302);
    assert!(r
        .header("location")
        .unwrap()
        .starts_with(&format!("http://{PORTAL}/tunnel/auth?tunnel={vid}&")));
    assert_eq!(hits.load(Ordering::SeqCst), before, "the app was reached");
    // A fresh hand-off signs the victim in again.
    let (_, page, _) = browser.navigate(&victim);
    assert_eq!(page.status, 200);

    // A browser with only planted cookies has no portal session.
    let mut planted = Browser::new(rig.addr());
    planted.script_sets("axe_read", "planted", PORTAL);
    planted.script_sets("axe_tunnel", &hostile_auth, PORTAL);
    assert_eq!(planted.fetch(&tasks).status, 401);
    let r = planted.fetch(&format!("{victim}echo"));
    assert_eq!(r.status, 401);
}

/// A public tunnel (`axe tunnel add --public`): a browser with no portal
/// session reaches the app at once, with no hand-off and no axe cookie
/// set; the reserved `/__axe*` paths answer 404 and never reach the app;
/// the portal's `/tunnel/auth` mints no code for it; no axe cookie (a
/// planted portal session included) reaches its app; its access log says
/// `public`. A private tunnel beside it still wants the sign-in.
#[test]
fn public_tunnels_need_no_sign_in_and_never_touch_axe_auth() {
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let hits = Arc::new(AtomicU64::new(0));
    let private = rig.tunnel(cookie_app(Arc::clone(&hits), false));
    let n = rig.task();
    let out = rig
        .srv
        .cli(&[
            "tunnel",
            "add",
            &cookie_app(Arc::clone(&hits), true).to_string(),
            "--public",
        ])
        .env("AXE_TASK", &n)
        .env_remove("AXE_BOT")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let public = String::from_utf8(out.stdout).unwrap().trim().to_string();
    let (pid, vid) = (id_of(&public), id_of(&private));

    // Anyone: the private tunnel asks for the sign-in, as before.
    let mut anon = Browser::new(rig.addr());
    let r = anon.fetch(&format!("{private}echo"));
    assert_eq!(r.status, 401, "{r:?}");
    let r = anon.request("GET", &private, NAVIGATE, b"");
    assert_eq!(r.status, 302);
    assert!(r
        .header("location")
        .unwrap()
        .starts_with(&format!("http://{PORTAL}/tunnel/auth?tunnel={vid}&")));
    assert_eq!(hits.load(Ordering::SeqCst), 0, "a private app was reached");

    // The public one: the app's page at once, its axe cookies stripped.
    let (url, page, hops) = anon.navigate(&public);
    assert_eq!((page.status, hops.len()), (200, 0), "{url} {page:?}");
    assert_eq!(page.text(), "<html>hostile</html>");
    assert!(
        page.all("set-cookie")
            .iter()
            .all(|c| !c.to_ascii_lowercase().contains("axe")),
        "{page:?}"
    );
    assert!(
        anon.jar
            .iter()
            .all(|c| !c.name.to_ascii_lowercase().contains("axe")),
        "{:?}",
        anon.jar
    );
    let r = anon.fetch(&format!("{public}echo"));
    assert_eq!(r.status, 200, "{r:?}");
    assert!(!r.text().contains("axe"), "{}", r.text());

    // The reserved paths: 404 from axe, no cookie, the app not reached.
    let before = hits.load(Ordering::SeqCst);
    for target in [
        "__axe_tunnel_auth?code=x&next=/",
        "__axe_tunnel_auth",
        "__axe_tunnel_auth/x",
        "__axe_other",
    ] {
        let r = anon.request("GET", &format!("{public}{target}"), NAVIGATE, b"");
        assert_eq!(r.status, 404, "{target}: {r:?}");
        assert!(r.header("set-cookie").is_none(), "{target}: {r:?}");
    }
    assert_eq!(hits.load(Ordering::SeqCst), before, "the app was reached");

    // The portal hand-off sends a browser straight there, with no code,
    // signed in or not.
    let mut owner = rig.browser();
    for b in [&mut anon, &mut owner] {
        let r = b.request(
            "GET",
            &format!("http://{PORTAL}/tunnel/auth?tunnel={pid}&next=/a"),
            NAVIGATE,
            b"",
        );
        assert_eq!(r.status, 302, "{r:?}");
        assert_eq!(
            r.header("location").unwrap(),
            format!("http://t-{pid}.{PORTAL}/a")
        );
    }
    // A signed-in owner's portal session (and a planted one) never reach it.
    owner.script_sets("axe_read", "planted", PORTAL);
    owner.script_sets("pref", "dark", PORTAL);
    let r = owner.fetch(&format!("{public}echo"));
    assert_eq!(r.text(), "cookie: pref=dark");
    let (_, page, _) = owner.navigate(&private);
    assert_eq!(page.status, 200, "the owner opens the private one");

    // Visibility in show and list; who in the access log.
    let t = rig.show(&pid);
    assert_eq!(t["visibility"], "public");
    assert_eq!(rig.show(&vid)["visibility"], "private");
    let whos: std::collections::BTreeSet<_> = t["requests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["who"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(whos, ["public".to_string()].into());
    assert!(rig.show(&vid)["requests"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["who"] == "owner"));
    let list: serde_json::Value =
        serde_json::from_str(&rig.srv.ok(&["tunnel", "list", "--json"])).unwrap();
    let vis = |id: &str| {
        list.as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == id)
            .unwrap()["visibility"]
            .clone()
    };
    assert_eq!((vis(&pid), vis(&vid)), ("public".into(), "private".into()));
    let text = rig.srv.ok(&["tunnel", "show", &pid]);
    assert!(text.contains("visibility: public"), "{text}");
    assert!(text.contains("\tpublic\t"), "{text}");
}

// ---------------------------------------------------------------------------
// Telegram-only installs.

/// Every way a tunnel could be reached on a server with tunnels off: none
/// reaches the app, sets a cookie or hands off.
fn assert_no_tunnel_route(rig: &Rig, portal: &str, tunnel_host: &str, hits: &AtomicU64) {
    let mut b = Browser::new(rig.addr());
    for (method, target, extra) in [
        ("GET", "/", NAVIGATE),
        ("GET", "/__axe_tunnel_auth?code=x&next=/", NAVIGATE),
        ("GET", "/api/x", "Accept: */*\r\n"),
        ("POST", "/upload", "Content-Type: text/plain\r\n"),
    ] {
        let r = b.request(
            method,
            &format!("http://{tunnel_host}{target}"),
            extra,
            b"hi",
        );
        // Without a domain any host is the portal, so `/` may be its page;
        // with one, the host is unknown.
        if portal == PORTAL {
            assert_eq!(r.status, 404, "{target}: {r:?}");
        }
        assert!(!matches!(r.status, 101 | 302 | 303), "{target}: {r:?}");
        assert!(r.header("set-cookie").is_none(), "{target}: {r:?}");
        assert!(!r.text().contains("hostile"), "{target}: {r:?}");
    }
    match b.websocket(&format!("http://{tunnel_host}/"), "vite-hmr") {
        Err(tungstenite::Error::Http(r)) => assert_ne!(r.status(), 101),
        other => panic!("{:?}", other.map(|(_, r)| r)),
    }
    let bearer = format!("Authorization: Bearer {TOKEN}\r\n");
    let r = b.request(
        "GET",
        &format!("http://{portal}/tunnel/auth?tunnel=abc&next=/"),
        &bearer,
        b"",
    );
    assert_eq!(r.status, 404, "{r:?}");
    assert!(r.text().contains("tunnels are not enabled"), "{}", r.text());
    let r = b.request("GET", &format!("http://{portal}/api/tunnels"), &bearer, b"");
    assert_eq!(r.status, 404, "{r:?}");
    assert!(r.text().contains("tunnels are not enabled"), "{}", r.text());
    assert_eq!(hits.load(Ordering::SeqCst), 0, "an app was reached");
}

#[test]
fn telegram_only_and_disabled_servers_serve_no_tunnels() {
    let hits = Arc::new(AtomicU64::new(0));
    let port = cookie_app(Arc::clone(&hits), true);
    // A pilot VM: no `[server] domain` (no wildcard host), no `[tunnels]`.
    // And a server with a domain that turns tunnels off.
    for (server, tunnels, portal, host) in [
        ("", "", "127.0.0.1", "t-abc.example"),
        (
            "domain = \"axe.lan\"",
            "enabled = false",
            PORTAL,
            "t-abc.axe.lan",
        ),
    ] {
        let rig = rig(server, tunnels);
        let n = rig.task();
        let out = rig
            .srv
            .cli(&["tunnel", "add", &port.to_string()])
            .env("AXE_TASK", &n)
            .output()
            .unwrap();
        assert!(!out.status.success(), "{server} {tunnels}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            err.contains("tunnels are not enabled on this server"),
            "{server} {tunnels}: {err}"
        );
        assert_no_tunnel_route(&rig, portal, host, &hits);
    }

    // A server that had a tunnel and restarts with tunnels off: the
    // tunnel's host is gone with them.
    let rig = rig(&format!("domain = \"{PORTAL}\""), "");
    let url = rig.tunnel(port);
    let mut b = rig.browser();
    assert_eq!(b.navigate(&url).1.status, 200);
    assert_eq!(hits.swap(0, Ordering::SeqCst), 1);
    let Rig { dir, srv, node } = rig;
    node.stop();
    drop(srv);
    let config = write_config(
        dir.path(),
        &format!("domain = \"{PORTAL}\""),
        "enabled = false",
    );
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let node = srv.dispatcher(&[], &[]);
    let rig = Rig { dir, srv, node };
    let host = split_url(&url).0;
    // The same browser, still holding the tunnel's sign-in.
    b.addr = rig.addr();
    let r = b.navigate(&url).1;
    assert_eq!(r.status, 404, "{r:?}");
    assert_no_tunnel_route(&rig, PORTAL, &host, &hits);
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
