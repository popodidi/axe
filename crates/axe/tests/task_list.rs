//! `axe task list`: what the table, `--json`, `--no-detail` and `--search`
//! print, what they download, and the same against older servers.

mod common;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use common::{Server, OWNER};
use serde_json::Value;

/// In every spec of the fixture, and in nothing else.
const SPEC: &str = "spec-marker";

/// Which server the [`Proxy`] in front of the real one stands for.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Era {
    /// This build.
    Now,
    /// v0.15 to v0.17: `q` only with `fields=id`.
    IdSearch,
    /// Before `fields`: it and `q` are ignored, every list is full.
    Full,
}

/// Records each task list request (its query) and reply, answering as `era`.
struct Proxy {
    url: String,
    seen: Arc<Mutex<Vec<(String, String)>>>,
}

impl Proxy {
    fn start(srv: &Server, era: Era) -> Proxy {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (upstream, token) = (srv.url.clone(), srv.token().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let mut conn = conn.unwrap();
                let mut reader = BufReader::new(conn.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap() > 2 {
                    line.clear();
                }
                let target = first.split(' ').nth(1).unwrap_or("/").to_string();
                let (path, query) = target.split_once('?').unwrap_or((&target, ""));
                let tasks = path == "/api/tasks";
                let has = |p: &str| query.split('&').any(|kv| kv.starts_with(p));
                let (status, body) = if path == "/api/admission" {
                    // Held, so the table says why ready work does not start.
                    let held = r#"{"hold":{},"admitting":false,"reason":"admission hold"}"#;
                    (200, held.to_string())
                } else if tasks && era == Era::IdSearch && has("q=") && !has("fields=id") {
                    (400, r#"{"error":"q needs fields=id"}"#.to_string())
                } else {
                    let query: Vec<&str> = query
                        .split('&')
                        .filter(|kv| {
                            era != Era::Full || !(kv.starts_with("fields=") || kv.starts_with("q="))
                        })
                        .collect();
                    let r = ureq::get(&format!("{upstream}{path}?{}", query.join("&")))
                        .set("Authorization", &format!("Bearer {token}"))
                        .call();
                    let r = match r {
                        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
                        Err(e) => panic!("{e}"),
                    };
                    let mut body = String::new();
                    let status = r.status();
                    r.into_reader().read_to_string(&mut body).unwrap();
                    (status, body)
                };
                if tasks {
                    log.lock().unwrap().push((query.into(), body.clone()));
                }
                write!(
                    conn,
                    "HTTP/1.1 {status} x\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        Proxy { url, seen }
    }

    /// `axe task list <args>` through the proxy: its output and the replies
    /// it read.
    fn list(&self, srv: &Server, args: &[&str]) -> (String, Vec<(String, String)>) {
        self.seen.lock().unwrap().clear();
        let mut all = vec!["task", "list"];
        all.extend_from_slice(args);
        let out = srv.cli(&all).env("AXE_SERVER", &self.url).output().unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        let seen = self.seen.lock().unwrap().clone();
        (String::from_utf8(out.stdout).unwrap(), seen)
    }
}

/// Tasks in every state the table words differently, with labels, repos and
/// nodes, each with a spec of `spec` bytes or more.
fn fixture(dir: &std::path::Path, spec: usize) -> Server {
    let srv = Server::start(dir);
    let detail = format!("{SPEC} {}", "word ".repeat(spec / 5));
    let add = |title: &str, extra: &[&str]| -> String {
        let detail = format!("{detail}\nabout {title}, ÜBER-{}", title.len());
        let mut args = vec![
            "task", "add", "--owner", OWNER, "--title", title, "--detail", &detail,
        ];
        args.extend_from_slice(extra);
        srv.ok(&args).trim().to_string()
    };
    let first = add("ready one", &["--label", "web,ops", "--repo", "app"]);
    add(
        "waits on a task",
        &["--label", "web", "--blocked-by", &first],
    );
    let id = add("held", &["--label", "ops"]);
    let other = id.clone();
    srv.ok(&["task", "set", &id, "--state", "blocked", "--note", "why"]);
    let id = add("held and waits", &["--blocked-by", &first]);
    srv.ok(&["task", "set", &id, "--state", "blocked", "--note", "why"]);
    let id = add("sleeps", &["--repo", "app"]);
    srv.ok(&["task", "wait", &id, "--for", "3h", "--note", "later"]);
    let id = add("finished long ago", &["--label", "web"]);
    srv.ok(&["task", "done", &id, "--note", "ok"]);
    let id = add("on a node", &[]);
    common::seed_owner_bot(&srv.db, "bot:other");
    let c = axe::db::open(&srv.db).unwrap();
    c.execute("UPDATE tasks SET owner='bot:other' WHERE id=?1", [&other])
        .unwrap();
    c.execute(
        "UPDATE tasks SET requested_node='node:n1' WHERE id=?1",
        [&id],
    )
    .unwrap();
    srv
}

const FILTERS: &[&[&str]] = &[
    &[],
    &["--all"],
    &["--state", "pending"],
    &["--state", "blocked"],
    &["--state", "done"],
    &["--label", "web"],
    &["--label", "web", "--label", "ops"],
    &["--label", "web", "--all"],
    &["--owner", "bot:other"],
    &["--repo", "app"],
    &["--node", "n1"],
    &["--node", "n2", "--all"],
];

/// The table is the one full rows give (what a server before `fields` sends),
/// for every filter, and never downloads a spec.
#[test]
fn the_table_is_unchanged_and_reads_no_specs() {
    let dir = tempfile::tempdir().unwrap();
    let srv = fixture(dir.path(), 20_000);
    let (now, full) = (Proxy::start(&srv, Era::Now), Proxy::start(&srv, Era::Full));
    for f in FILTERS {
        let (table, replies) = now.list(&srv, f);
        let (before, whole) = full.list(&srv, f);
        assert_eq!(table, before, "{f:?}");
        assert_eq!(replies.len(), 1, "{f:?}");
        assert!(!replies[0].1.contains(SPEC), "{f:?}");
        assert!(!replies[0].1.contains("\"detail\""), "{f:?}");
        // The rows are the ones --json lists.
        let json: Vec<Value> =
            serde_json::from_str(&now.list(&srv, &[f, &["--json"][..]].concat()).0).unwrap();
        let rows = table.split("\n\n").next().unwrap().trim_end().lines();
        assert_eq!(rows.count(), json.len() + 1, "{f:?}\n{table}");
        if f == &["--all"] {
            let (slim, whole) = (replies[0].1.len(), whole[0].1.len());
            assert!(slim * 20 < whole, "{slim} of {whole} bytes");
            for part in [
                "blocked (deps #1)",
                "blocked (hold+deps #1)",
                "waiting until ",
                "pending not starting: ",
            ] {
                assert!(table.contains(part), "{part}: {table}");
            }
        }
    }
}

/// `--json` is the server's full array; `--no-detail` the same without
/// `detail`, which it does not download either.
#[test]
fn json_keeps_the_spec_unless_told_not_to() {
    let dir = tempfile::tempdir().unwrap();
    let srv = fixture(dir.path(), 200);
    let now = Proxy::start(&srv, Era::Now);
    let (json, replies) = now.list(&srv, &["--all", "--json"]);
    assert_eq!(replies[0].0, "all=1");
    let json: Vec<Value> = serde_json::from_str(&json).unwrap();
    assert_eq!(Value::from(json.clone()), srv.get("/api/tasks?all=1"));
    assert!(json
        .iter()
        .all(|t| t["detail"].as_str().unwrap().contains(SPEC)));

    let mut want = json;
    for t in &mut want {
        t.as_object_mut().unwrap().remove("detail");
    }
    for era in [Era::Now, Era::IdSearch, Era::Full] {
        let proxy = Proxy::start(&srv, era);
        let (slim, replies) = proxy.list(&srv, &["--all", "--json", "--no-detail"]);
        let slim: Vec<Value> = serde_json::from_str(&slim).unwrap();
        assert_eq!(slim, want, "{era:?}");
        assert_eq!(replies[0].1.contains(SPEC), era == Era::Full, "{era:?}");
    }
    let refused = srv.run(&["task", "list", "--no-detail"]);
    assert!(!refused.status.success());
}

/// `--search` looks in id, title and spec within the other filters, and gives
/// the same rows with servers that only search for ids, or not at all.
#[test]
fn search_finds_the_same_tasks_on_every_server() {
    let dir = tempfile::tempdir().unwrap();
    let srv = fixture(dir.path(), 200);
    let proxies = [Era::Now, Era::IdSearch, Era::Full].map(|e| (e, Proxy::start(&srv, e)));
    let cases: &[(&[&str], &[i64])] = &[
        (&["--search", "LONG ago"], &[]),
        (&["--search", "LONG ago", "--all"], &[6]),
        // Only in a spec, with characters that need escaping in a query.
        (&["--search", "about held, über-4"], &[3]),
        (&["--search", "held"], &[3, 4]),
        (&["--search", "held", "--label", "ops"], &[3]),
        (&["--search", SPEC, "--node", "n1"], &[7]),
        (&["--search", "a&b=#nothing"], &[]),
    ];
    for (args, want) in cases {
        let mut tables = Vec::new();
        for (era, proxy) in &proxies {
            let (json, _) = proxy.list(&srv, &[args, &["--json"][..]].concat());
            let json: Vec<Value> = serde_json::from_str(&json).unwrap();
            let ids: Vec<i64> = json.iter().map(|t| t["id"].as_i64().unwrap()).collect();
            assert_eq!(&ids, want, "{era:?} {args:?}");
            assert!(json.iter().all(|t| t["detail"] != ""), "{era:?} {args:?}");
            let (table, replies) = proxy.list(&srv, args);
            if *era != Era::Full {
                assert!(replies.iter().all(|r| !r.1.contains(SPEC)), "{era:?}");
            }
            tables.push(table);
        }
        assert!(tables.iter().all(|t| t == &tables[0]), "{tables:?}");
    }
}
