//! TCP and shell sessions (`GET /api/tunnels/dial`): who may open one, its
//! limits, why it ends, what is logged of it, and what a node refuses. A
//! stand-in node on raw WebSockets serves the sessions; a real one shows
//! its own policy.
mod common;

use std::io::{BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use axe_core::iam;
use common::{Server, TOKEN};
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

type Ws = tungstenite::WebSocket<MaybeTlsStream<TcpStream>>;

const WAIT: Duration = Duration::from_secs(20);

fn start(dir: &Path, extra: &str) -> (Server, std::path::PathBuf) {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let config = dir.join("config.toml");
    let text = format!(
        "workspace_root = \"{}\"\nlog_dir = \"{}\"\n[forms]\nkey_file = \"{}\"\n{extra}",
        ws.display(),
        dir.join("logs").display(),
        dir.join("node.key").display(),
    );
    std::fs::write(&config, text).unwrap();
    let srv = Server::start_with(dir, &config, Some(TOKEN), &[], &[]);
    (srv, config)
}

/// A WebSocket to `path` with `auth` as its header; the status and body of a
/// refusal.
fn open(srv: &Server, path: &str, auth: Option<(&str, String)>) -> Result<Ws, (u16, String)> {
    let url = format!("{}{path}", srv.url.replacen("http", "ws", 1));
    let mut request = url.into_client_request().unwrap();
    if let Some((name, value)) = auth {
        let name = tungstenite::http::HeaderName::from_bytes(name.as_bytes()).unwrap();
        request.headers_mut().insert(name, value.parse().unwrap());
    }
    match tungstenite::connect(request) {
        Ok((ws, _)) => {
            tcp(&ws).set_read_timeout(Some(WAIT)).unwrap();
            Ok(ws)
        }
        Err(tungstenite::Error::Http(r)) => {
            // tungstenite leaves the body to its caller; the status is enough
            // where it did not come along.
            let body = r.body().clone().unwrap_or_default();
            Err((
                r.status().as_u16(),
                String::from_utf8_lossy(&body).into_owned(),
            ))
        }
        Err(e) => panic!("{path}: {e}"),
    }
}

fn bearer(token: &str) -> Option<(&'static str, String)> {
    Some(("authorization", format!("Bearer {token}")))
}

fn tcp(ws: &Ws) -> &TcpStream {
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s,
        _ => unreachable!(),
    }
}

fn dial(srv: &Server, query: &str) -> Result<Ws, (u16, String)> {
    open(srv, &format!("/api/tunnels/dial?{query}"), bearer(TOKEN))
}

/// A refused dial's status and error text, over plain HTTP so that the whole
/// body is read.
fn refused(srv: &Server, query: &str) -> (u16, String) {
    let r = ureq::get(&format!("{}/api/tunnels/dial?{query}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .set("Connection", "Upgrade")
        .set("Upgrade", "websocket")
        .set("Sec-WebSocket-Version", "13")
        .set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .call();
    match r {
        Err(ureq::Error::Status(status, r)) => (status, r.into_string().unwrap()),
        other => panic!("{query}: {other:?}"),
    }
}

/// How the stand-in node answers `tunnel_open`.
#[derive(Clone, Copy, PartialEq)]
enum Dials {
    /// It dials back and hands the socket to the test.
    Back,
    /// Its dial-back goes out with another node's key.
    AsAnother,
}

/// A stand-in node: its control link on a thread, until dropped.
struct Node {
    stop: Arc<AtomicBool>,
    streams: mpsc::Receiver<Result<Ws, u16>>,
}

impl Drop for Node {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Node {
    fn start(srv: &Server, id: &str, sessions: Value, dials: Dials) -> Node {
        let mut body = json!({"id": id, "generation": "", "relay_ids": true,
            "protocol": axe::version::PROTOCOL});
        if sessions.is_object() {
            body["tunnels"] = sessions;
        }
        let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap();
        let generation = reg["generation"].as_str().unwrap();
        let path = format!("/api/dispatcher/connect?id={id}&generation={generation}");
        let mut link = open(srv, &path, bearer(TOKEN)).unwrap();
        tcp(&link)
            .set_read_timeout(Some(Duration::from_millis(50)))
            .unwrap();
        let key = match dials {
            Dials::Back => TOKEN.to_string(),
            Dials::AsAnother => node_key(srv, "other"),
        };
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, streams) = mpsc::channel();
        let (ended, url) = (Arc::clone(&stop), srv.url.clone());
        std::thread::spawn(move || {
            while !ended.load(Ordering::SeqCst) {
                let m = match link.read() {
                    Ok(m) if m.is_text() => m,
                    Ok(_) => continue,
                    Err(tungstenite::Error::Io(e))
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue
                    }
                    Err(_) => return,
                };
                let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
                let reply = json!({"ok": true, "rid": q["rid"]});
                link.send(Message::text(reply.to_string())).unwrap();
                if q["kind"] == "tunnel_open" {
                    let stream = q["stream"].as_str().unwrap();
                    let mut request = format!(
                        "{}/api/dispatcher/tunnel/{stream}",
                        url.replacen("http", "ws", 1)
                    )
                    .into_client_request()
                    .unwrap();
                    let auth = format!("Bearer {key}").parse().unwrap();
                    request.headers_mut().insert("authorization", auth);
                    let _ = tx.send(match tungstenite::connect(request) {
                        Ok((ws, _)) => {
                            tcp(&ws).set_read_timeout(Some(WAIT)).unwrap();
                            Ok(ws)
                        }
                        Err(tungstenite::Error::Http(r)) => Err(r.status().as_u16()),
                        Err(e) => panic!("{e}"),
                    });
                }
            }
        });
        let connected = |srv: &Server| srv.get("/api/nodes").to_string().contains(id);
        until("the node connects", || connected(srv));
        Node { stop, streams }
    }

    fn stream(&self) -> Ws {
        self.streams.recv_timeout(WAIT).unwrap().unwrap()
    }

    /// The node's end of a shell, and what the server began it with.
    fn shell(&self) -> (Ws, Value) {
        let mut ws = self.stream();
        let start = text(&mut ws);
        assert_eq!(start["type"], "start");
        (ws, start)
    }
}

fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + WAIT;
    while !ok() {
        assert!(Instant::now() < end, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn on() -> Value {
    json!({"tcp": true, "shell": true})
}

/// A database connection of the test's own.
fn db(srv: &Server) -> rusqlite::Connection {
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c
}

fn mint(srv: &Server, t: iam::NewToken) -> (i64, String) {
    let now = axe_core::remote::epoch();
    let (t, secret) = iam::mint(&db(srv), &t, &iam::By::system(), now).unwrap();
    (t.id, secret)
}

fn owner_key(srv: &Server, role: Option<&str>) -> (i64, String) {
    mint(
        srv,
        iam::NewToken {
            principal: iam::OWNER.into(),
            kind: iam::API_KEY.into(),
            role_override: role.map(String::from),
            ..Default::default()
        },
    )
}

fn node_key(srv: &Server, id: &str) -> String {
    mint(
        srv,
        iam::NewToken {
            principal: format!("node:{id}"),
            kind: iam::API_KEY.into(),
            node: Some(format!("node:{id}")),
            ..Default::default()
        },
    )
    .1
}

fn text(ws: &mut Ws) -> Value {
    loop {
        match ws.read().unwrap() {
            Message::Text(t) => return serde_json::from_str(&t).unwrap(),
            Message::Ping(_) | Message::Pong(_) => {}
            m => panic!("{m:?}"),
        }
    }
}

/// The error frame a session ends with, then its close.
fn ending(ws: &mut Ws) -> String {
    let v = text(ws);
    assert_eq!(v["type"], "error", "{v}");
    assert!(v["message"].as_str().is_some_and(|m| !m.is_empty()), "{v}");
    assert!(matches!(ws.read(), Ok(Message::Close(_))));
    v["code"].as_str().unwrap().to_string()
}

/// (protocol, node, principal, end_reason, bytes_in, bytes_out) of the ended
/// sessions, oldest first.
type Row = (String, String, String, String, i64, i64);

fn ended(srv: &Server, n: usize) -> Vec<Row> {
    let c = db(srv);
    let read = || -> Vec<Row> {
        c.prepare(
            "SELECT protocol, node, principal, end_reason, bytes_in, bytes_out
             FROM tunnel_sessions WHERE ended_at >= started_at ORDER BY rowid",
        )
        .unwrap()
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    };
    until("the session is logged", || read().len() >= n);
    read()
}

fn metrics(srv: &Server) -> String {
    ureq::get(&format!("{}/metrics", srv.url))
        .call()
        .unwrap()
        .into_string()
        .unwrap()
}

#[test]
fn an_owner_key_opens_a_session_and_only_its_shape_is_logged() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let node = Node::start(&srv, "n1", on(), Dials::Back);
    // The only connected node is the one.
    let mut client = dial(&srv, "protocol=shell").unwrap();
    let mut far = node.shell().0;
    let ready = json!({"type": "ready"}).to_string();
    far.send(Message::text(ready)).unwrap();
    assert_eq!(text(&mut client)["type"], "ready");
    let resize = json!({"type": "resize", "cols": 80, "rows": 24});
    client.send(Message::text(resize.to_string())).unwrap();
    assert_eq!(text(&mut far), resize);
    client
        .send(Message::binary(b"typed-secret".to_vec()))
        .unwrap();
    assert_eq!(far.read().unwrap().into_data(), &b"typed-secret"[..]);
    far.send(Message::binary(b"shown-secret-too".to_vec()))
        .unwrap();
    assert_eq!(client.read().unwrap().into_data(), &b"shown-secret-too"[..]);
    assert!(metrics(&srv).contains("\naxe_tunnel_connections 1\n"));
    // The node's end finishes: its last bytes, then a plain close.
    far.send(Message::binary(b"bye".to_vec())).unwrap();
    far.close(None).unwrap();
    assert_eq!(client.read().unwrap().into_data(), &b"bye"[..]);
    assert!(matches!(client.read(), Ok(Message::Close(_))));
    let row = |reason: &str, i, o| -> Row {
        let s = String::from;
        (s("shell"), s("node:n1"), s("owner"), s(reason), i, o)
    };
    assert_eq!(ended(&srv, 1), [row("finished", 12, 19)]);

    // A tcp session by the node's name, which its client leaves.
    let mut client = dial(&srv, "protocol=tcp&node=n1&target=22").unwrap();
    let mut far = node.stream();
    client.close(None).unwrap();
    assert!(matches!(far.read(), Ok(Message::Close(_))));
    let rows = ended(&srv, 2);
    assert_eq!((rows[1].0.as_str(), rows[1].3.as_str()), ("tcp", "closed"));

    let m = metrics(&srv);
    for line in [
        "axe_tunnel_bytes_total{direction=\"in\",protocol=\"shell\"} 12",
        "axe_tunnel_bytes_total{direction=\"out\",protocol=\"shell\"} 19",
        "axe_tunnel_bytes_total{direction=\"out\",protocol=\"tcp\"} 0",
        "axe_tunnel_connections 0",
    ] {
        assert!(m.contains(line), "{line}\n{m}");
    }
    let audited: i64 = db(&srv)
        .query_row(
            "SELECT count(*) FROM iam_events WHERE kind='tunnel_session' AND actor='owner'
              AND target='node:n1' AND token_id IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(audited, 2);
    // Neither the server's output nor any file it wrote has the content.
    assert!(!m.contains("secret"));
    let log = srv.wait_stop();
    assert!(!log.contains("-secret"), "{log}");
    for file in files(dir.path()) {
        let bytes = std::fs::read(&file).unwrap_or_default();
        assert!(
            !bytes.windows(7).any(|w| w == b"-secret"),
            "{}",
            file.display()
        );
    }
}

fn files(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        if e.file_type().unwrap().is_dir() {
            out.extend(files(&e.path()));
        } else {
            out.push(e.path());
        }
    }
    out
}

#[test]
fn only_an_owner_api_key_opens_a_session() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let _node = Node::start(&srv, "n1", on(), Dials::Back);
    let run = {
        let c = db(&srv);
        c.execute_batch(
            "INSERT INTO tasks (id, title, state, created_at, updated_at)
              VALUES (900, 't', 'in_progress', 'x', 'x');
             INSERT INTO runs (id, task_id, agent, mode, claim, started_at, log_path)
              VALUES (900, 900, 'a', 'run', 'c', 'x', 'x');",
        )
        .unwrap();
        iam::mint_run(&c, 900, Some(900), axe_core::remote::epoch()).unwrap()
    };
    let session = mint(
        &srv,
        iam::NewToken {
            principal: iam::OWNER.into(),
            kind: iam::SESSION.into(),
            ..Default::default()
        },
    )
    .1;
    // The run's token works elsewhere, so it is live.
    let live = ureq::get(&format!("{}/api/tasks", srv.url))
        .set("Authorization", &format!("Bearer {run}"))
        .call();
    assert_eq!(live.unwrap().status(), 200);
    for protocol in ["protocol=shell", "protocol=tcp&target=22"] {
        let path = format!("/api/tunnels/dial?{protocol}");
        let status = |auth| open(&srv, &path, auth).map(|_| ()).unwrap_err().0;
        assert_eq!(status(None), 401);
        assert_eq!(status(Some(("cookie", format!("axe_read={session}")))), 401);
        assert_eq!(status(bearer(&session)), 401);
        assert_eq!(status(bearer(&run)), 403);
        assert_eq!(status(bearer(&srv_key(&srv, "bot:ops"))), 403);
        assert_eq!(status(bearer(&srv_key(&srv, "agent"))), 403);
        assert_eq!(status(bearer(&node_key(&srv, "n1"))), 403);
        let narrowed = owner_key(&srv, Some(iam::ROLE_STATS)).1;
        assert_eq!(status(bearer(&narrowed)), 403);
        assert!(open(&srv, &path, bearer(TOKEN)).is_ok());
    }
    // Not even with everything granted to it: a session is the owner's.
    db(&srv)
        .execute(
            "INSERT INTO iam_bindings(principal, grant_kind, grant_name, resource, created_by,
              created_at) VALUES('bot:ops','perm','*','*','test',0)",
            [],
        )
        .unwrap();
    let ops = bearer(&srv_key(&srv, "bot:ops"));
    let refused = open(&srv, "/api/tunnels/dial?protocol=shell", ops);
    assert_eq!(refused.map(|_| ()).unwrap_err().0, 403);
}

fn srv_key(srv: &Server, principal: &str) -> String {
    common::key_for(&srv.db, principal)
}

#[test]
fn revoking_the_key_ends_its_sessions_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let node = Node::start(&srv, "n1", on(), Dials::Back);
    let (id, secret) = owner_key(&srv, None);
    let path = "/api/tunnels/dial?protocol=shell";
    let mut mine = open(&srv, path, bearer(&secret)).unwrap();
    let mut far = node.shell().0;
    let mut other = dial(&srv, "protocol=shell").unwrap();
    let mut other_far = node.shell().0;
    let at = Instant::now();
    srv.ok(&["token", "revoke", &id.to_string()]);
    assert_eq!(ending(&mut mine), "key_revoked");
    assert!(at.elapsed() < Duration::from_secs(3), "{:?}", at.elapsed());
    assert!(matches!(far.read(), Ok(Message::Close(_))));
    assert_eq!(ended(&srv, 1)[0].3, "key_revoked");
    let again = open(&srv, path, bearer(&secret));
    assert_eq!(again.map(|_| ()).unwrap_err().0, 401);
    // Another key's session goes on.
    other.send(Message::binary(vec![1])).unwrap();
    assert_eq!(other_far.read().unwrap().into_data(), &[1][..]);
}

#[test]
fn sessions_are_limited_and_a_slow_reader_holds_its_sender() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let node = Node::start(&srv, "n1", on(), Dials::Back);
    let mut open: Vec<(Ws, Ws)> = (0..4)
        .map(|_| (dial(&srv, "protocol=shell").unwrap(), node.shell().0))
        .collect();
    let (status, why) = refused(&srv, "protocol=shell");
    assert_eq!(status, 503, "{why}");
    assert!(why.contains("4 per node and 16 in all"), "{why}");

    // The client reads nothing: the node's writes stop once the sockets on
    // the way are full, far below what it wants to send.
    let (client, far) = &mut open[0];
    tcp(far)
        .set_write_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    let mut chunk = vec![7u8; 32 * 1024];
    let mut sent = 0u32;
    while sent < 4096 {
        chunk[..4].copy_from_slice(&sent.to_be_bytes());
        match far.send(Message::binary(chunk.clone())) {
            Ok(()) => sent += 1,
            Err(tungstenite::Error::Io(_)) => break,
            Err(e) => panic!("{e}"),
        }
    }
    let mib = sent as usize * chunk.len() / (1024 * 1024);
    assert!(sent < 4096 && mib < 64, "{mib} MiB went out unread");
    // It reads on: every frame is there, in order.
    for n in 0..sent {
        let data = client.read().unwrap().into_data();
        assert_eq!(
            (data.len(), &data[..4]),
            (chunk.len(), &n.to_be_bytes()[..])
        );
    }
    // A frame over the limit ends only its own session.
    let _ = open[1].0.send(Message::binary(vec![0; 65 * 1024]));
    assert_eq!(ended(&srv, 1)[0].3, "closed");
    // Its slot is free again.
    until("a slot is free", || dial(&srv, "protocol=shell").is_ok());
}

#[test]
fn an_idle_session_ends() {
    let dir = tempfile::tempdir().unwrap();
    let extra = "[tunnels]\ntcp_idle_seconds = 1\nshell_idle_seconds = 60\n";
    let (srv, _) = start(dir.path(), extra);
    let node = Node::start(&srv, "n1", on(), Dials::Back);
    let mut shell = dial(&srv, "protocol=shell").unwrap();
    let mut shell_far = node.shell().0;
    let mut client = dial(&srv, "protocol=tcp&target=22").unwrap();
    let mut far = node.stream();
    // Bytes keep it open past the limit.
    let at = Instant::now();
    while at.elapsed() < Duration::from_millis(1800) {
        far.send(Message::binary(vec![1])).unwrap();
        assert_eq!(client.read().unwrap().into_data(), &[1][..]);
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(ending(&mut client), "idle");
    assert_eq!(ended(&srv, 1)[0].3, "idle");
    // A shell has its own limit.
    shell_far.send(Message::binary(vec![2])).unwrap();
    assert_eq!(shell.read().unwrap().into_data(), &[2][..]);
}

#[test]
fn a_lost_node_ends_its_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let node = Node::start(&srv, "n1", on(), Dials::Back);
    // Its stream breaks without a close.
    let mut client = dial(&srv, "protocol=shell").unwrap();
    drop(node.shell().0);
    assert_eq!(ending(&mut client), "node_lost");
    // The whole node is gone, with a stream that says nothing.
    let mut client = dial(&srv, "protocol=shell").unwrap();
    let _silent = node.shell().0;
    drop(node);
    assert_eq!(ending(&mut client), "node_lost");
    let rows = ended(&srv, 2);
    assert!(rows.iter().all(|r| r.3 == "node_lost"), "{rows:?}");
}

/// A server that starts while another connection writes serves at once, and
/// ends the sessions a crash left open once it can.
#[test]
fn sessions_left_open_never_hold_up_a_start() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, config) = start(dir.path(), "");
    let c = db(&srv);
    drop(srv);
    axe_core::tunnel_session::begin(
        &c,
        "crashed",
        axe_core::tunnel_session::Protocol::Tcp,
        "node:n1",
        &iam::By {
            token_id: Some(1),
            actor: iam::OWNER.into(),
        },
        false,
        1000,
    )
    .unwrap();
    c.execute_batch("BEGIN IMMEDIATE").unwrap();
    // No token: seeding its key would wait for the lock.
    let srv = Server::start_with(dir.path(), &config, None, &[], &[]);
    let health = ureq::get(&format!("{}/healthz", srv.url))
        .timeout(WAIT)
        .call()
        .unwrap();
    assert_eq!(health.status(), 200);
    c.execute_batch("COMMIT").unwrap();
    assert_eq!(ended(&srv, 1)[0].3, "server_stopped");
}

#[test]
fn a_session_opens_on_the_node_it_names_and_no_other() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "");
    let (status, why) = refused(&srv, "protocol=shell");
    assert_eq!((status, why.contains("no node")), (503, true), "{why}");
    let _one = Node::start(&srv, "n1", on(), Dials::Back);
    let two = Node::start(&srv, "n2", on(), Dials::Back);
    let (status, why) = refused(&srv, "protocol=shell");
    assert_eq!((status, why.contains("n1, n2")), (400, true), "{why}");
    let (status, why) = refused(&srv, "protocol=shell&node=n3");
    assert_eq!((status, why.contains("no node is called n3")), (400, true));
    let _client = dial(&srv, "protocol=shell&node=n2").unwrap();
    two.stream();
    for query in ["", "protocol=http", "protocol=tcp", "protocol=tcp&target=x"] {
        assert_eq!(refused(&srv, &format!("{query}&node=n1")).0, 400, "{query}");
    }
    // Asked of n4, dialled back with another node's key.
    let four = Node::start(&srv, "n4", on(), Dials::AsAnother);
    let (status, why) = refused(&srv, "protocol=shell&node=n4");
    assert_eq!((status, why.contains("another node")), (502, true), "{why}");
    let dialled = four.streams.recv_timeout(WAIT).unwrap();
    assert_eq!(dialled.map(|_| ()).unwrap_err(), 403);
    // A node from before sessions.
    let _old = Node::start(&srv, "n5", Value::Null, Dials::Back);
    let (status, why) = refused(&srv, "protocol=shell&node=n5");
    assert_eq!((status, why.contains("upgrade it")), (501, true), "{why}");
}

/// A real node with `[tunnels]` `extra`.
fn real(extra: &str) -> (tempfile::TempDir, Server, axe::node_link::Store) {
    let dir = tempfile::tempdir().unwrap();
    let (srv, config) = start(dir.path(), &format!("[tunnels]\n{extra}"));
    let text = std::fs::read_to_string(config).unwrap();
    let cfg = axe::config::Config::parse(&text).unwrap();
    let client = axe::client::Client::at(srv.url.clone(), "dispatcher".into());
    let client = client.with_token(srv.node_key());
    let node = axe::node_link::Store::open_with(&cfg, client, Default::default(), None).unwrap();
    node.start_control(&cfg).unwrap();
    (dir, srv, node)
}

#[test]
fn a_node_refuses_what_its_config_or_policy_does_not_allow() {
    let (_dir, srv, _node) = real("allow = [\"0.0.0.0/0\"]\n");
    let port = srv.url.rsplit_once(':').unwrap().1;
    for (target, why) in [
        (format!("127.0.0.1:{port}"), "server's own port"),
        (port.to_string(), "server's own port"),
        ("169.254.169.254:80".into(), "metadata"),
    ] {
        let (status, body) = refused(&srv, &format!("protocol=tcp&target={target}"));
        assert_eq!(
            (status, body.contains(why)),
            (403, true),
            "{target}: {body}"
        );
    }
    let (_dir, srv, _node) = real("tcp = false\nshell = false\n");
    for (query, why) in [
        ("protocol=tcp&target=22", "[tunnels] tcp = false"),
        ("protocol=shell", "[tunnels] shell = false"),
    ] {
        let (status, body) = refused(&srv, query);
        assert_eq!((status, body.contains(why)), (403, true), "{query}: {body}");
    }
}

/// An app on `ip` that answers what it read, once its client sent its last
/// byte.
fn echo_at_end(ip: &str) -> u16 {
    let app = TcpListener::bind((ip, 0)).unwrap();
    let port = app.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for s in app.incoming() {
            std::thread::spawn(move || {
                let mut s = s.unwrap();
                let mut all = Vec::new();
                s.read_to_end(&mut all).unwrap();
                s.write_all(&all).unwrap();
            });
        }
    });
    port
}

/// Bytes that no other `seed` gives.
fn content(seed: u8, len: usize) -> Vec<u8> {
    (0..len).map(|i| (i / 251) as u8 ^ i as u8 ^ seed).collect()
}

/// `axe tunnel tcp ARGS --stdio` with `input`, then the end of its stdin.
fn stdio(mut cmd: std::process::Command, input: Vec<u8>) -> std::process::Output {
    use std::process::Stdio;
    let mut child = cmd
        .args(["--stdio"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let feed = std::thread::spawn(move || drop(stdin.write_all(&input)));
    let out = child.wait_with_output().unwrap();
    feed.join().unwrap();
    out
}

/// The error a refused `axe tunnel tcp TARGET ARGS --stdio` prints.
fn tcp_error(srv: &Server, target: &str, args: &[&str]) -> String {
    let out = stdio(
        srv.cli(&[&["tunnel", "tcp", target], args].concat()),
        vec![],
    );
    assert!(!out.status.success() && out.stdout.is_empty(), "{out:?}");
    String::from_utf8(out.stderr).unwrap()
}

#[test]
fn stdio_sends_the_end_of_its_input_and_still_gets_the_answer() {
    let (_dir, srv, _node) = real("");
    let port = echo_at_end("127.0.0.1").to_string();
    let sent = content(1, 3 << 20);
    let out = stdio(srv.cli(&["tunnel", "tcp", &port]), sent.clone());
    assert!(out.status.success(), "{:?}", out.stderr);
    assert!(out.stdout == sent, "{} bytes came back", out.stdout.len());
    let row = &ended(&srv, 1)[0];
    assert_eq!((row.0.as_str(), row.3.as_str()), ("tcp", "finished"));
    assert_eq!((row.4, row.5), (3 << 20, 3 << 20));
}

#[test]
fn listen_forwards_several_connections_at_once() {
    let (_dir, srv, _node) = real("");
    let port = echo_at_end("127.0.0.1").to_string();
    let mut child = common::ChildGuard::new(
        srv.cli(&["tunnel", "tcp", &port, "--listen", "0"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    std::io::BufRead::read_line(&mut BufReader::new(child.stdout.take().unwrap()), &mut line)
        .unwrap();
    let (local, to) = line.trim().split_once(" -> ").unwrap();
    assert!(local.starts_with("127.0.0.1:"), "{line}");
    assert_eq!(to, format!("127.0.0.1:{port}"));
    let mut open: Vec<TcpStream> = (0..4).map(|_| TcpStream::connect(local).unwrap()).collect();
    // All four are open before one ends.
    for (n, s) in open.iter_mut().enumerate() {
        s.set_read_timeout(Some(WAIT)).unwrap();
        s.write_all(&content(n as u8, 200_000)).unwrap();
    }
    until("four sessions are open", || {
        metrics(&srv).contains("\naxe_tunnel_connections 4\n")
    });
    for (n, s) in open.iter_mut().enumerate() {
        s.shutdown(std::net::Shutdown::Write).unwrap();
        let mut back = Vec::new();
        s.read_to_end(&mut back).unwrap();
        assert!(back == content(n as u8, 200_000), "connection {n}");
    }
}

#[test]
fn a_lan_target_needs_the_nodes_allow_list() {
    // This machine's own address on its network; no packet is sent.
    let probe = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
    probe.connect("192.0.2.1:9").unwrap();
    let ip = probe.local_addr().unwrap().ip().to_string();
    let target = format!("{ip}:{}", echo_at_end(&ip));
    let (_dir, srv, _node) = real("");
    let e = tcp_error(&srv, &target, &[]);
    assert!(e.contains("not in this node's [tunnels] allow"), "{e}");
    let (_dir, srv, _node) = real(&format!("allow = [\"{target}\"]\n"));
    let out = stdio(srv.cli(&["tunnel", "tcp", &target]), b"hi".to_vec());
    assert_eq!(out.stdout, b"hi", "{:?}", out.stderr);
}

#[test]
fn a_refused_tcp_tunnel_says_why() {
    let (_dir, srv, _node) = real("");
    let closed = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port().to_string();
    drop(closed);
    let own = srv.url.rsplit_once(':').unwrap().1.to_string();
    for (target, args, why) in [
        (port.as_str(), &[][..], "Connection refused"),
        (&own, &[], "axe server's own port"),
        ("169.254.169.254:80", &[], "metadata address"),
        ("[::1]:1", &[], "cannot connect to [::1]:1"),
        ("22", &["--node", "nobody"], "no node is called nobody"),
        ("x", &[], "want <port> or <host>:<port>"),
    ] {
        let e = tcp_error(&srv, target, args);
        assert!(e.contains(why), "{target}: {e}");
    }
    for bot in ["bot:ops", "agent"] {
        let out = stdio(srv.cli_as(bot, &["tunnel", "tcp", &port]), vec![]);
        let e = String::from_utf8(out.stderr).unwrap();
        assert!(!out.status.success(), "{bot}");
        assert!(e.contains("needs an API key of the owner"), "{e}");
    }
    drop(Node::start(&srv, "away", on(), Dials::Back));
    until("the node is offline", || {
        tcp_error(&srv, &port, &["--node", "away"]).contains("node away is offline")
    });
}

/// Nodes up to v0.17 dial back with `Upgrade: axe-tunnel` and send the
/// app's bytes as they are.
#[test]
fn a_released_nodes_raw_dial_back_still_serves_a_tunnel() {
    let dir = tempfile::tempdir().unwrap();
    let (srv, _) = start(dir.path(), "[server]\ndomain = \"axe.lan\"\n");
    let addr = srv.url.trim_start_matches("http://").to_string();
    let app = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = app.local_addr().unwrap().port().to_string();
    let reg: Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(json!({"id": "n1", "generation": "", "relay_ids": true}))
        .unwrap()
        .into_json()
        .unwrap();
    let generation = reg["generation"].as_str().unwrap();
    let path = format!("/api/dispatcher/connect?id=n1&generation={generation}");
    let mut link = open(&srv, &path, bearer(TOKEN)).unwrap();
    let out = srv.ok(&[
        "tunnel",
        "add",
        &port,
        "--public",
        "--owner",
        common::OWNER,
        "--json",
    ]);
    let id = serde_json::from_str::<Value>(&out).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let browser = {
        let addr = addr.clone();
        std::thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            s.set_read_timeout(Some(WAIT)).unwrap();
            write!(s, "GET /hello HTTP/1.1\r\nHost: t-{id}.axe.lan\r\n\r\n").unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        })
    };
    let q = loop {
        let q: Value = serde_json::from_str(link.read().unwrap().to_text().unwrap()).unwrap();
        let reply = json!({"ok": true, "rid": q["rid"]});
        link.send(Message::text(reply.to_string())).unwrap();
        if q["kind"] == "tunnel_open" {
            break q;
        }
    };
    assert_eq!(q["tunnel"]["target"], format!("http://127.0.0.1:{port}"));
    let mut s = TcpStream::connect(&addr).unwrap();
    write!(
        s,
        "GET /api/dispatcher/tunnel/{} HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {TOKEN}\r\nConnection: Upgrade\r\nUpgrade: axe-tunnel\r\nContent-Length: 0\r\n\r\n",
        q["stream"].as_str().unwrap()
    )
    .unwrap();
    let act = axe::tunnel_wire::Activity::new(WAIT);
    let mut r = BufReader::new(s.try_clone().unwrap());
    let head = axe::tunnel_wire::read_head(&mut r, &act).unwrap().unwrap();
    assert_eq!(head.status(), Some(101));
    assert_eq!(head.get("upgrade"), Some("axe-tunnel"));
    let asked = axe::tunnel_wire::read_head(&mut r, &act).unwrap().unwrap();
    assert!(asked.line.starts_with("GET /hello "), "{}", asked.line);
    s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi")
        .unwrap();
    let reply = browser.join().unwrap();
    assert!(
        reply.starts_with("HTTP/1.1 200") && reply.ends_with("hi"),
        "{reply}"
    );
}
