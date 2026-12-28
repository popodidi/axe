//! `axe shell`: a shell on a real node through a real server, each a process
//! of its own, and the owner's token of `--owner`: what it may do, and that
//! no end of its session leaves it working.
mod common;

use std::io::Read as _;
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use axe_core::iam;
use axe_node::pty::{write_bytes, In};
use common::terminal::{gone, Shell};
use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

type Ws = tungstenite::WebSocket<MaybeTlsStream<TcpStream>>;

const WAIT: Duration = Duration::from_secs(20);

fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let end = Instant::now() + WAIT;
    while !ok() {
        assert!(Instant::now() < end, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn start(dir: &Path, tunnels: &str) -> Server {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let config = dir.join("config.toml");
    let text = format!(
        "workspace_root = \"{}\"\nlog_dir = \"{}\"\n[forms]\nkey_file = \"{}\"\n[tunnels]\n{tunnels}",
        ws.display(),
        dir.join("logs").display(),
        dir.join("node.key").display(),
    );
    std::fs::write(&config, text).unwrap();
    Server::start_with(dir, &config, Some(TOKEN), &[], &[])
}

/// A real node, whose shells have their home in `dir`.
fn real_node(srv: &Server, dir: &Path) -> Worker {
    let home = dir.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let node = srv.dispatcher(
        &[],
        &[
            ("HOME", home.to_str().unwrap()),
            ("SHELL", "/bin/sh"),
            ("AXE_TOKEN_EXTRA", "node-secret"),
            ("AXE_OPS_TOKEN", "node-secret"),
        ],
    );
    let ready = || {
        let nodes = srv.get("/api/nodes");
        nodes.to_string().contains("\"connected\":true")
    };
    until("the node connects", ready);
    node
}

/// A terminal of the owner's, on which `axe` reaches `srv`.
fn terminal(srv: &Server) -> Shell {
    let path = Path::new(common::BIN).parent().unwrap().display();
    let path = format!("{path}:{}", std::env::var("PATH").unwrap());
    Shell::open(&[
        ("PATH", &path),
        ("AXE_SERVER", &srv.url),
        ("AXE_CONFIG", "/nonexistent/config.toml"),
        ("PS1", "$ "),
    ])
}

/// Types `axe shell ARGS` with `key` and waits for the shell on the node.
fn enter(t: &mut Shell, key: &str, args: &str) {
    // The terminal's own shell has no token but the one typed here.
    t.run(&format!("AXE_TOKEN={key} axe shell {args}; echo ended=$?;"));
    std::thread::sleep(Duration::from_millis(500));
    // Only the node's shells have this home.
    t.run("case $HOME in */home) echo inside=1; esac");
    assert_eq!(t.number("inside"), 1);
}

fn db(srv: &Server) -> rusqlite::Connection {
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c
}

/// The status of a request with `token`.
fn call(url: &str, token: &str, method: &str, path: &str, body: Value) -> (u16, String) {
    let r = ureq::request(method, &format!("{url}{path}"))
        .timeout(WAIT)
        .set("Authorization", &format!("Bearer {token}"));
    let r = match method {
        "GET" => r.call(),
        _ => r.send_json(body),
    };
    match r {
        Ok(r) | Err(ureq::Error::Status(_, r)) => (r.status(), r.into_string().unwrap()),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

fn works(srv: &Server, token: &str) -> bool {
    match call(&srv.url, token, "GET", "/api/tasks", Value::Null).0 {
        200 => true,
        401 => false,
        s => panic!("{s}"),
    }
}

#[test]
fn a_shell_has_the_terminals_size_keys_and_exit_code_and_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    let _node = real_node(&srv, dir.path());
    let mut t = terminal(&srv);
    let nodes = srv.get("/api/nodes");
    let node = nodes[0]["name"].as_str().unwrap();
    enter(&mut t, TOKEN, &format!("--node {node}"));
    t.run("stty size; echo home=$HOME;");
    t.until("17 91");
    t.until(&format!("home={}", dir.path().join("home").display()));
    t.control(In::Resize { cols: 70, rows: 33 });
    t.run("sleep 1; stty size");
    t.until("33 70");
    t.run("echo now$((1+1)); sleep 600");
    t.until("now2");
    std::thread::sleep(Duration::from_millis(500));
    write_bytes(t.stdin.as_mut().unwrap(), &[3]).unwrap();
    t.run("echo back=$((3+4))");
    assert_eq!(t.number("back"), 7);
    t.run("env; echo listed=$((5+4))");
    assert_eq!(t.number("listed"), 9);
    assert!(!t.screen.contains("AXE_TOKEN_") && !t.screen.contains("node-secret"));
    t.run("echo tokens=$(env | grep -c '^AXE_TOKEN\\|^AXE_OPS_TOKEN')");
    assert_eq!(t.number("tokens"), 0);
    t.run("exit 7");
    assert_eq!(t.number("ended"), 7);
    // The terminal is as it was: it echoes, and gives whole lines.
    t.run("stty -a | grep -c ' echo ' | sed s/^/echoes=/");
    assert_eq!(t.number("echoes"), 1);
    t.screen.clear();
    enter(&mut t, TOKEN, "");
    t.run("kill -9 $$");
    assert_eq!(t.number("ended"), 137);
}

#[test]
fn a_lost_client_or_node_leaves_no_process() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "max_shell_sessions = 1\n");
    for lost in ["client", "node"] {
        let node = real_node(&srv, dir.path());
        let mut t = terminal(&srv);
        enter(&mut t, TOKEN, "");
        t.run("echo shell=$$");
        let shell = t.number("shell");
        t.run("(trap '' HUP; exec sleep 600) & echo job=$!");
        let job = t.number("job");
        if lost == "client" {
            let mut second = terminal(&srv);
            second.run(&format!("AXE_TOKEN={TOKEN} axe shell; echo ended=$?;"));
            assert_eq!(second.number("ended"), 1);
            assert!(second.screen.contains("1 shells are open on it"));
            t.helper.kill().unwrap();
        } else {
            // A crash: the node ends nothing itself.
            let mut node = node;
            node.0.kill().unwrap();
        }
        assert!(gone(shell) && gone(job), "{lost}: a process is still there");
        if lost == "node" {
            assert_eq!(t.number("ended"), 1);
            assert!(t.screen.contains("the node disconnected"), "{}", t.screen);
        }
    }
}

#[test]
fn only_the_owners_key_opens_a_shell() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    let _node = real_node(&srv, dir.path());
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
    let bot = common::key_for(&srv.db, "bot:ops");
    for key in [run, bot] {
        for owner in ["", "&owner=1"] {
            let path = format!("/api/tunnels/dial?protocol=shell{owner}");
            let (status, why) = call(&srv.url, &key, "GET", &path, Value::Null);
            assert_eq!((status, why.contains("the owner")), (403, true), "{why}");
        }
    }
    let path = "/api/tunnels/dial?protocol=tcp&target=22&owner=1";
    assert_eq!(call(&srv.url, TOKEN, "GET", path, Value::Null).0, 400);
}

#[test]
fn an_owner_shell_acts_as_the_owner_but_makes_no_access() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    let node = real_node(&srv, dir.path());
    let mut t = terminal(&srv);
    enter(&mut t, TOKEN, "--owner");
    t.run("echo tok=$AXE_TOKEN=");
    until("the token shows", || {
        t.run("echo on=$((1))");
        t.number("on");
        t.screen.contains("tok=axe_t_")
    });
    let at = t.screen.find("tok=axe_t_").unwrap() + 4;
    let token = t.screen[at..].split('=').next().unwrap().to_string();
    assert!(works(&srv, &token));

    common::seed_owner_bot(&srv.db, common::OWNER);
    let bin = common::BIN;
    t.run(&format!(
        "{bin} task add --title 'from the shell' --owner {}; echo added=$?;",
        common::OWNER
    ));
    assert_eq!(t.number("added"), 0, "{}", t.screen);
    let (actor, session): (String, String) = db(&srv)
        .query_row(
            "SELECT e.actor, e.session FROM events e JOIN tasks t ON t.id=e.task_id
             WHERE t.title='from the shell' ORDER BY e.id LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let open: String = db(&srv)
        .query_row(
            "SELECT id FROM tunnel_sessions WHERE owner_access=1 AND ended_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        (actor.as_str(), session),
        ("human", format!("shell:{open}"))
    );

    // Through the CLI in that shell, and for every way in the API has.
    for (n, command) in [
        "token create",
        "token pair",
        "web login-link",
        "shell --owner",
    ]
    .iter()
    .enumerate()
    {
        t.run(&format!("{bin} {command}; echo no{n}=$?;"));
        assert_ne!(t.number(&format!("no{n}")), 0, "{command}");
    }
    let bot = common::OWNER.trim_start_matches("bot:");
    let grant = json!({"principal": "bot:x", "perm": "*"});
    for (method, path, body) in [
        ("POST", "/api/tokens", json!({})),
        ("POST", "/api/tokens/pairing", json!({})),
        ("DELETE", "/api/tokens/1", json!({})),
        ("POST", "/api/login-links", json!({})),
        ("POST", "/api/session", json!({})),
        ("POST", "/api/iam/bindings", grant.clone()),
        ("DELETE", "/api/iam/bindings", grant),
        ("POST", "/api/bots", json!({"name": "new"})),
        ("POST", "/api/nodes", json!({"name": "new"})),
        ("DELETE", "/api/nodes/default", json!({})),
        (
            "POST",
            &format!("/api/bots/{bot}/access"),
            json!({"principal": "bot:x"}),
        ),
        (
            "POST",
            &format!("/api/bots/{bot}/channels/telegram/pair"),
            json!({}),
        ),
        // Replies kept for a retry hold new keys, and so does a copy of them.
        ("POST", "/api/backup", json!({})),
        ("POST", "/api/claim", json!({"by": "human"})),
        (
            "PUT",
            "/api/services/s",
            json!({"service": {"command": "true", "api_token": true}}),
        ),
        ("POST", "/api/dispatcher/register", json!({"id": "x"})),
        ("POST", "/api/dispatcher/operation", json!({"op": "x"})),
        ("GET", "/api/dispatcher/connect?id=x", Value::Null),
        (
            "GET",
            "/api/tunnels/dial?protocol=shell&owner=1",
            Value::Null,
        ),
    ] {
        let (status, body) = call(&srv.url, &token, method, path, body);
        assert_eq!(status, 403, "{method} {path}: {body}");
    }
    // Reads of the same things are the owner's.
    assert_eq!(
        call(&srv.url, &token, "GET", "/api/tokens", Value::Null).0,
        200
    );
    let minted: i64 = db(&srv)
        .query_row(
            "SELECT count(*) FROM tokens WHERE created_by IN
              (SELECT id FROM tokens WHERE kind='shell')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(minted, 0);

    t.run("exit");
    assert_eq!(t.number("ended"), 0, "{}", t.screen);
    assert!(!works(&srv, &token));
    // The secret is in no file and no output, of the server or the node.
    let logs = [srv.wait_stop(), {
        let out = node.stop();
        String::from_utf8_lossy(&[out.stdout, out.stderr].concat()).into_owned()
    }];
    assert!(logs.iter().all(|l| !l.contains(&token)), "{logs:?}");
    no_file_has(dir.path(), &token);
}

fn no_file_has(dir: &Path, secret: &str) {
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let path = e.path();
        if e.file_type().unwrap().is_dir() {
            no_file_has(&path, secret);
        } else if let Ok(bytes) = std::fs::read(&path) {
            let found = bytes.windows(secret.len()).any(|w| w == secret.as_bytes());
            assert!(!found, "{}", path.display());
        }
    }
}

/// A stand-in node, whose sessions the test ends as it likes.
struct Node(Ws);

fn socket(srv: &Server, path: &str, token: &str) -> Ws {
    let url = format!("{}{path}", srv.url.replacen("http", "ws", 1));
    let mut request = url.into_client_request().unwrap();
    let auth = format!("Bearer {token}").parse().unwrap();
    request.headers_mut().insert("authorization", auth);
    let (ws, _) = tungstenite::connect(request).unwrap();
    if let MaybeTlsStream::Plain(s) = ws.get_ref() {
        s.set_read_timeout(Some(WAIT)).unwrap();
    }
    ws
}

fn text(ws: &mut Ws) -> Value {
    let end = Instant::now() + WAIT;
    loop {
        assert!(Instant::now() < end, "no text frame");
        if let Message::Text(t) = ws.read().unwrap() {
            return serde_json::from_str(&t).unwrap();
        }
    }
}

impl Node {
    fn start(srv: &Server) -> Node {
        let body = json!({"id": "n1", "generation": "", "relay_ids": true,
            "protocol": axe::version::PROTOCOL, "tunnels": {"tcp": true, "shell": true}});
        let (_, reg) = call(&srv.url, TOKEN, "POST", "/api/dispatcher/register", body);
        let reg: Value = serde_json::from_str(&reg).unwrap();
        let generation = reg["generation"].as_str().unwrap();
        let path = format!("/api/dispatcher/connect?id=n1&generation={generation}");
        Node(socket(srv, &path, TOKEN))
    }

    /// Opens an owner's shell with `key`: its client, the node's end of it
    /// and the token.
    fn open(&mut self, srv: &Server, key: &str) -> (Ws, Ws, String) {
        let (mut far, client) = self.dial(srv, key, "&owner=1");
        let token = text(&mut far)["token"].as_str().unwrap().to_string();
        assert!(works(srv, &token));
        (client, far, token)
    }

    fn dial(&mut self, srv: &Server, key: &str, query: &str) -> (Ws, Ws) {
        std::thread::scope(|s| {
            let path = format!("/api/tunnels/dial?protocol=shell{query}");
            let client = s.spawn(move || socket(srv, &path, key));
            loop {
                let q = text(&mut self.0);
                let reply = json!({"ok": true, "rid": q["rid"]});
                self.0.send(Message::text(reply.to_string())).unwrap();
                if q["kind"] == "tunnel_open" {
                    // The node learns nothing of the token here.
                    assert!(!q.to_string().contains("axe_t_"));
                    let stream = q["stream"].as_str().unwrap();
                    let far = socket(srv, &format!("/api/dispatcher/tunnel/{stream}"), TOKEN);
                    return (far, client.join().unwrap());
                }
            }
        })
    }
}

#[test]
fn no_end_of_a_session_leaves_its_token_working() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "shell_idle_seconds = 3\n");
    let mut node = Node::start(&srv);
    let refused = |what: &str, token: &str| until(what, || !works(&srv, token));

    // Each in its own block: an ended session waits a while for both sides.
    {
        let (_client, mut far, token) = node.open(&srv, TOKEN);
        far.close(None).unwrap();
        refused("the shell exits", &token);
    }
    {
        let (mut client, _far, token) = node.open(&srv, TOKEN);
        client.close(None).unwrap();
        refused("the client leaves", &token);
    }
    {
        let (client, _far, token) = node.open(&srv, TOKEN);
        drop(client);
        refused("the client is gone", &token);
    }
    {
        let (_client, far, token) = node.open(&srv, TOKEN);
        drop(far);
        refused("the node's stream breaks", &token);
    }
    {
        let (mut client, _far, token) = node.open(&srv, TOKEN);
        assert_eq!(text(&mut client)["code"], "idle");
        assert!(!works(&srv, &token), "refused before the client is told");
    }

    // The key that opened it is revoked, and with it a shell opened in it.
    let key = iam::NewToken {
        principal: iam::OWNER.into(),
        kind: iam::API_KEY.into(),
        ..Default::default()
    };
    let now = axe_core::remote::epoch();
    let (key, secret) = iam::mint(&db(&srv), &key, &iam::By::system(), now).unwrap();
    let (mut client, _far, token) = node.open(&srv, &secret);
    let (mut inner_far, mut inner) = node.dial(&srv, &token, "");
    assert_eq!(text(&mut inner_far)["token"], Value::Null);
    let mut changes = ureq::get(&format!("{}/api/stream", srv.url))
        .timeout(WAIT)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .unwrap()
        .into_reader();
    let mut chats = [
        "/api/chat/ws?topic=changes",
        "/api/chat/ws",
        "/api/chat/ws?rc=1",
    ]
    .map(|p| socket(&srv, p, &token));
    iam::revoke(&db(&srv), key.id, &iam::By::system(), None, now).unwrap();
    // At once, before the session has noticed.
    assert!(!works(&srv, &token));
    srv.ok(&["token", "revoke", &key.id.to_string()]);
    assert_eq!(text(&mut client)["code"], "key_revoked");
    assert_eq!(text(&mut inner)["code"], "key_revoked");
    let mut rest = Vec::new();
    changes.read_to_end(&mut rest).unwrap();
    let told = Instant::now();
    for chat in &mut chats {
        while !matches!(chat.read(), Err(_) | Ok(Message::Close(_))) {}
    }
    assert!(told.elapsed() < Duration::from_secs(5), "a stream went on");

    // The whole node is gone.
    let (_client, _far, token) = node.open(&srv, TOKEN);
    drop(node);
    refused("the node is gone", &token);

    let kept: Vec<(i64, bool)> = {
        let c = db(&srv);
        until("each token is revoked", || {
            let live: i64 = c
                .query_row(
                    "SELECT count(*) FROM tokens WHERE kind='shell' AND revoked_at IS NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            live == 0
        });
        let mut stmt = c
            .prepare("SELECT id, expires_at - created_at = 86400 FROM tokens WHERE kind='shell'")
            .unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)));
        rows.unwrap().map(Result::unwrap).collect()
    };
    assert!(kept.len() == 7 && kept.iter().all(|t| t.1), "{kept:?}");
}

#[test]
fn a_server_that_starts_again_refuses_the_tokens_of_before() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), "");
    let mut node = Node::start(&srv);
    let (_client, _far, token) = node.open(&srv, TOKEN);
    // A crash, and a database that cannot be written yet: nothing revoked it.
    let config = srv.config.clone();
    let c = db(&srv);
    drop(srv);
    c.execute_batch("BEGIN IMMEDIATE").unwrap();
    let srv = Server::start_with(dir.path(), &config, None, &[], &[]);
    let live: i64 = c
        .query_row(
            "SELECT count(*) FROM tokens WHERE kind='shell' AND revoked_at IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(live, 1);
    assert!(!works(&srv, &token));
    c.execute_batch("COMMIT").unwrap();
    until("it is revoked", || {
        c.query_row(
            "SELECT revoked_at IS NOT NULL FROM tokens WHERE kind='shell'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    });
}
