//! Gzipped JSON replies end to end: which replies are compressed and for
//! whom, that both forms hold the same bytes, and that a client and a server
//! from before compression still work with today's.
mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::time::Duration;

use axe::client::Client;
use common::{Server, TOKEN};
use serde_json::{json, Value};

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn all(&self, name: &str) -> Vec<&str> {
        let of = self.headers.iter().filter(|(k, _)| k == name);
        of.map(|(_, v)| v.as_str()).collect()
    }

    fn gzipped(&self) -> bool {
        self.all("content-encoding") == ["gzip"]
    }

    fn unzipped(&self) -> Vec<u8> {
        assert!(self.gzipped(), "{:?}", self.headers);
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&self.body[..])
            .read_to_end(&mut out)
            .unwrap();
        out
    }
}

/// One request as given, with the owner's key; its body as sent.
fn raw(srv: &Server, method: &str, path: &str, headers: &str, body: &str) -> Reply {
    let mut s = TcpStream::connect(srv.url.strip_prefix("http://").unwrap()).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\n{headers}Content-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut r = BufReader::new(s);
    let mut line = String::new();
    r.read_line(&mut line).unwrap();
    let status = line.split(' ').nth(1).unwrap().parse().unwrap();
    let mut headers = Vec::new();
    loop {
        line.clear();
        r.read_line(&mut line).unwrap();
        let Some((k, v)) = line.trim_end().split_once(": ") else {
            break;
        };
        headers.push((k.to_lowercase(), v.to_string()));
    }
    let mut out = Reply {
        status,
        headers,
        body: Vec::new(),
    };
    // A stream has no length and no end: its head is enough.
    if let Some(n) = out.all("content-length").first() {
        out.body = vec![0; n.parse().unwrap()];
        r.read_exact(&mut out.body).unwrap();
    }
    out
}

const GZIP: &str = "Accept-Encoding: gzip, deflate\r\n";

fn get(srv: &Server, path: &str, headers: &str) -> Reply {
    raw(srv, "GET", path, headers, "")
}

/// A server with one task of about 40 kB.
fn server(dir: &std::path::Path) -> Server {
    let srv = Server::start(dir);
    let detail = "A line of the spec, much like the last one.\n".repeat(900);
    let title = "Compress me";
    #[rustfmt::skip]
    srv.ok(&["task", "add", "--owner", common::OWNER, "--title", title, "--detail", &detail]);
    srv
}

#[test]
fn a_listed_read_is_gzipped_only_for_a_client_that_takes_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = server(dir.path());
    for path in ["/api/tasks", "/api/tasks/1", "/api/meta/ops"] {
        let plain = get(&srv, path, "");
        assert_eq!(plain.status, 200, "{path}");
        assert!(plain.all("content-encoding").is_empty(), "{path}");
        assert_eq!(plain.all("vary"), ["Accept-Encoding"], "{path}");

        let small = get(&srv, path, GZIP);
        assert_eq!(small.status, 200, "{path}");
        assert_eq!(small.all("vary"), ["Accept-Encoding"], "{path}");
        assert_eq!(small.all("content-type"), ["application/json"], "{path}");
        assert!(small.body.len() * 4 < plain.body.len(), "{path}");
        assert!(small.unzipped() == plain.body, "{path}: other bytes");

        for refused in ["identity", "br", "gzip;q=0", "gzip;q=0, *"] {
            let r = get(&srv, path, &format!("Accept-Encoding: {refused}\r\n"));
            assert!(r.all("content-encoding").is_empty(), "{path}: {refused}");
            assert!(r.body == plain.body, "{path}: {refused}");
        }
    }
    // The node's run catalog, the one listed reply that is not an operation:
    // too short here to be worth it, but it may vary.
    let node = json!({"id": "n1", "generation": "", "protocol": axe::version::PROTOCOL});
    let r = raw(
        &srv,
        "POST",
        "/api/dispatcher/register",
        GZIP,
        &node.to_string(),
    );
    assert!(r.all("vary").is_empty());
    let reg: Value = serde_json::from_slice(&r.body).unwrap();
    let body = json!({"id": "n1", "generation": reg["generation"]}).to_string();
    let r = raw(&srv, "POST", "/api/dispatcher/log-catalog", GZIP, &body);
    assert_eq!((r.status, &r.body[..]), (200, &b"[]"[..]));
    assert_eq!(r.all("vary"), ["Accept-Encoding"]);
}

/// The batch read of a node's cleanup, with the ids of many tasks.
#[test]
fn task_states_are_gzipped_only_for_a_client_that_takes_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    for _ in 0..10 {
        srv.ok(&["task", "add", "--owner", common::OWNER, "--title", "t"]);
    }
    let path = "/api/tasks/states?ids=1,2,3,4,5,6,7,8,9,10,11";
    let plain = get(&srv, path, "");
    assert_eq!(plain.status, 200);
    assert!(plain.all("content-encoding").is_empty());
    let small = get(&srv, path, GZIP);
    assert_eq!(small.status, 200);
    assert!(small.unzipped() == plain.body, "other bytes");
    assert!(small.body.len() < plain.body.len());

    // The node's client reads the same from it.
    let want: Value = serde_json::from_slice(&plain.body).unwrap();
    assert_eq!(want["tasks"].as_array().unwrap().len(), 10);
    let client = Client::at(srv.url.clone(), "test".into()).with_token(TOKEN);
    let read: Value = client
        .get("/api/tasks/states", &[("ids", "1,2,3,4,5,6,7,8,9,10,11")])
        .unwrap();
    assert_eq!(read, want);
}

#[test]
fn short_replies_and_errors_stay_plain() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let r = get(&srv, "/api/tasks", GZIP);
    assert_eq!((r.status, &r.body[..]), (200, &b"[]"[..]));
    assert!(!r.gzipped());
    assert_eq!(r.all("vary"), ["Accept-Encoding"]);
    let r = get(&srv, "/api/tasks/99", GZIP);
    assert_eq!(r.status, 404);
    assert!(!r.gzipped());
}

/// API replies are `no-store` and have no validator, so a conditional
/// request gets the whole reply in either form, never a 304.
#[test]
fn a_conditional_request_gets_the_whole_reply() {
    let dir = tempfile::tempdir().unwrap();
    let srv = server(dir.path());
    let plain = get(&srv, "/api/tasks", "");
    let r = get(&srv, "/api/tasks", &format!("{GZIP}If-None-Match: *\r\n"));
    assert_eq!(r.status, 200);
    assert!(r.unzipped() == plain.body);
    for r in [&plain, &r] {
        assert!(r.all("etag").is_empty());
        assert_eq!(r.all("cache-control"), ["no-store"]);
    }
}

#[test]
fn a_cross_origin_reply_varies_on_both() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        "[server]\ncors_origins = [\"https://board.example\"]\n",
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let headers = format!("{GZIP}Origin: https://board.example\r\n");
    let r = get(&srv, "/api/meta/ops", &headers);
    assert!(r.gzipped());
    assert_eq!(r.all("vary"), ["Origin", "Accept-Encoding"]);
}

/// Replies with secrets, stored files, ranges and streams go out as they
/// are, however long and whatever the client takes.
#[test]
fn everything_not_listed_stays_plain() {
    let dir = tempfile::tempdir().unwrap();
    let srv = server(dir.path());
    let plain = |what: &str, r: &Reply, min: usize| {
        assert!((200..300).contains(&r.status), "{what}: {}", r.status);
        assert!(r.body.len() >= min, "{what}: only {} bytes", r.body.len());
        assert!(r.all("content-encoding").is_empty(), "{what}");
        assert!(!r.all("vary").contains(&"Accept-Encoding"), "{what}");
    };

    // Keys, and a service's environment.
    for i in 0..20 {
        srv.ok(&["token", "create", "--label", &format!("laptop-{i}")]);
    }
    plain("tokens", &get(&srv, "/api/tokens", GZIP), 2000);
    let env = format!("PASSWORD={}", "s".repeat(4000));
    #[rustfmt::skip]
    srv.ok(&["service", "set", "web", "--owner", common::OWNER, "--command", "true", "--env", &env]);
    plain("service", &get(&srv, "/api/services/web", GZIP), 4000);
    plain("services", &get(&srv, "/api/services", GZIP), 4000);
    // A new secret, in a write's reply.
    let r = raw(&srv, "POST", "/api/login-links", GZIP, "{}");
    plain("login link", &r, 1);

    // A stored blob, JSON itself: whole, by range, by its signed link.
    let file = dir.path().join("rows.json");
    std::fs::write(&file, serde_json::to_vec(&vec!["row"; 5000]).unwrap()).unwrap();
    let blob: Value =
        serde_json::from_str(&srv.ok(&["blob", "add", file.to_str().unwrap(), "--json"])).unwrap();
    let sha = blob["sha256"].as_str().unwrap();
    let path = format!("/api/blobs/{sha}");
    plain("blob", &get(&srv, &path, GZIP), 20_000);
    let link: Value = serde_json::from_str(&srv.ok(&["blob", "link", sha, "--json"])).unwrap();
    let link = link["path"].as_str().unwrap();
    plain("signed link", &get(&srv, link, GZIP), 20_000);
    let r = get(&srv, link, &format!("{GZIP}Range: bytes=0-9999\r\n"));
    assert_eq!(r.status, 206);
    plain("range", &r, 10_000);

    // A doc's file (the JSON that shows it is a listed read).
    srv.ok(&["doc", "set", "a.json", file.to_str().unwrap(), "-m", "x"]);
    let shown = get(&srv, "/api/docs/file?path=a.json", GZIP);
    assert!(shown.gzipped());
    let r = get(&srv, "/api/docs/file?path=a.json&download=1", GZIP);
    plain("doc download", &r, 20_000);

    // The event stream, the backup and the metrics.
    let r = get(&srv, "/api/stream", GZIP);
    assert_eq!(r.all("content-type"), ["text/event-stream"]);
    plain("stream", &r, 0);
    plain(
        "backup",
        &raw(&srv, "POST", "/api/backup", GZIP, ""),
        20_000,
    );
    plain("metrics", &get(&srv, "/metrics", GZIP), 2000);
}

/// A server from before compression: it ignores `Accept-Encoding`. Returns
/// its address and the request heads it got.
fn old_server(replies: Vec<String>) -> (String, mpsc::Receiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for body in replies {
            let (mut s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut head = String::new();
            while !head.ends_with("\r\n\r\n") {
                assert!(r.read_line(&mut head).unwrap() > 0);
            }
            tx.send(head.to_lowercase()).unwrap();
            write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    (url, rx)
}

#[test]
fn todays_client_works_with_old_and_new_servers() {
    // New server: the client asks for gzip and reads what it gets, the CLI
    // too. That the reply was gzipped is the test above.
    let dir = tempfile::tempdir().unwrap();
    let srv = server(dir.path());
    let plain: Value = serde_json::from_slice(&get(&srv, "/api/tasks", "").body).unwrap();
    let client = |url: &str| Client::at(url.into(), "test".into()).with_token(TOKEN);
    let read: Value = client(&srv.url).get("/api/tasks", &[]).unwrap();
    assert_eq!(read, plain);
    let cli: Value = serde_json::from_str(&srv.ok(&["task", "list", "--json"])).unwrap();
    assert_eq!(cli[0]["detail"], plain[0]["detail"]);

    // Old server: plain replies read as before, for reads and writes; a
    // file download asks for no encoding.
    let (url, heads) = old_server(vec![plain.to_string(), "{\"ok\":true}".into(), "x".into()]);
    let c = client(&url);
    let read: Value = c.get("/api/tasks", &[]).unwrap();
    assert_eq!(read, plain);
    let sent: Value = c.send("POST", "/api/tasks", json!({})).unwrap();
    assert_eq!(sent, json!({"ok": true}));
    c.download("/api/blobs/x", &mut Vec::new()).unwrap();
    let asks = |h: String| h.contains("\r\naccept-encoding: gzip\r\n");
    assert!(asks(heads.recv().unwrap()));
    assert!(asks(heads.recv().unwrap()));
    assert!(!heads.recv().unwrap().contains("accept-encoding"));
}
