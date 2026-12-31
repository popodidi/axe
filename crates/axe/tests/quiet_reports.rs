//! Rule R2 (docs/user/guides/development.md): what a node repeats (services,
//! admission, its open runs, its room, a run's activity) announces only what
//! it changed: an identical one moves no topic and writes no service row, yet
//! keeps the node's lease and its service leases; a visible change announces
//! at once; host samples have their own topic.
mod common;

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::time::Duration;

use axe::{db, lease, node_bind, remote, service};
use common::{Server, TOKEN};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

fn post(srv: &Server, path: &str, body: Value) -> Value {
    ureq::post(&format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
        .unwrap_or_else(|e| panic!("{path}: {e}"))
        .into_json()
        .unwrap()
}

type Link = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

/// Node `id`'s link.
fn connect(srv: &Server, id: &str, generation: &str) -> Link {
    use tungstenite::client::IntoClientRequest;
    let host = srv.url.trim_start_matches("http://");
    let url = format!("ws://{host}/api/dispatcher/connect?id={id}&generation={generation}");
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
    tungstenite::connect(request).unwrap().0
}

/// `GET /api/stream`, and a write that closes each look at it.
struct Changes {
    sse: BufReader<std::net::TcpStream>,
    marks: usize,
}

impl Changes {
    fn open(srv: &Server) -> Changes {
        let host = srv.url.trim_start_matches("http://");
        let mut s = std::net::TcpStream::connect(host).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
        write!(
            s,
            "GET /api/stream HTTP/1.1\r\nHost: {host}\r\nAccept: text/event-stream\r\n\
             Authorization: Bearer {TOKEN}\r\n\r\n"
        )
        .unwrap();
        let mut c = Changes {
            sse: BufReader::new(s),
            marks: 0,
        };
        assert_eq!(c.next(), Vec::<String>::new());
        c
    }

    fn next(&mut self) -> Vec<String> {
        let mut line = String::new();
        loop {
            line.clear();
            assert!(self.sse.read_line(&mut line).unwrap() > 0, "stream closed");
            if let Some(data) = line.strip_prefix("data: ") {
                let v: Value = serde_json::from_str(data.trim()).unwrap();
                return serde_json::from_value(v["topics"].clone()).unwrap();
            }
        }
    }

    /// The topics changed since the last look: up to a doc write made now.
    fn seen(&mut self, srv: &Server) -> Vec<String> {
        self.marks += 1;
        post(
            srv,
            "/api/docs",
            json!({"path": "notes/mark.md", "content": format!("{}", self.marks), "message": "m"}),
        );
        let mut out: Vec<String> = Vec::new();
        loop {
            let topics = self.next();
            let done = topics.iter().any(|t| t == "docs");
            out.extend(topics.into_iter().filter(|t| t != "docs"));
            if done {
                out.sort();
                out.dedup();
                return out;
            }
        }
    }

    fn quiet(&mut self, srv: &Server) {
        let seen = self.seen(srv);
        assert!(
            seen.is_empty(),
            "a node repeated what the server knows, and it announced {seen:?}: every open client \
             reads those again. Announce a write only when it changed something."
        );
    }

    fn wait_for(&mut self, topic: &str) {
        while !self.next().iter().any(|t| t == topic) {}
    }
}

fn allow(c: &mut Connection, bot: &str, nodes: &[&str]) {
    let nodes: Vec<String> = nodes.iter().map(|n| n.to_string()).collect();
    let tx = common::write_tx(c);
    node_bind::set_allowed(&tx, bot, &nodes).unwrap();
    tx.commit().unwrap();
}

fn row(c: &Connection) -> String {
    c.query_row("SELECT status FROM services WHERE name='web'", [], |r| {
        r.get(0)
    })
    .unwrap()
}

fn admission(cpu: f64, bots: i64) -> Value {
    json!({"enabled": true, "admitting": true, "reason": null, "checked_at": format!("t{cpu}"),
        "age_seconds": 1, "signals": [{"name": "cpu", "value": cpu}],
        "pools": {"bots": {"used": bots, "total": 4}},
        "runtimes": {"managed": true, "list": []}})
}

#[test]
fn an_unchanged_node_report_is_silent_and_a_change_announces_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    // The watch passes every second (a quarter of `node_silent_seconds`).
    std::fs::write(
        &config,
        "[server]\nnode_silent_seconds = 4\nnode_alerts = false\n",
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let reg = post(
        &srv,
        "/api/dispatcher/register",
        json!({"id": "n1", "generation": "", "protocol": axe::version::PROTOCOL, "relay_ids": true}),
    );
    let generation = reg["generation"].as_str().unwrap().to_string();
    let mut c = db::open(&srv.db).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        remote::epoch(),
    )
    .unwrap();
    allow(&mut c, "b", &["node:n1"]);
    let new: service::NewService = serde_json::from_value(json!({"command":"sleep 30"})).unwrap();
    service::put(&mut c, &db::Actor::new("bot:b"), "b", "web", &new, None).unwrap();

    let mut link = connect(&srv, "n1", &generation);
    // Naming no push it follows (`seq` 0), each report is answered by one
    // of the declarations, once the server took it.
    let mut services = |pid: u32| -> Value {
        let status = json!({"kind": "service_status", "seq": 0, "fences": {}, "statuses":
            {"web": {"state": "running", "pid": pid, "started_at": "2026-12-01T00:00:00Z"}}});
        link.send(tungstenite::Message::text(status.to_string()))
            .unwrap();
        loop {
            let m = link.read().unwrap();
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            let reply = json!({"ok": true, "rid": q["rid"]});
            link.send(tungstenite::Message::text(reply.to_string()))
                .unwrap();
            if q["kind"] == "services" {
                return q["services"].clone();
            }
        }
    };
    let report = |cpu: f64, bots: i64, sample: bool| {
        let mut b =
            json!({"id": "n1", "generation": generation, "admission": admission(cpu, bots)});
        if sample {
            b["sample"] = json!({"cpu": cpu});
        }
        post(&srv, "/api/dispatcher/admission", b)
    };
    let mut changes = Changes::open(&srv);
    // Let the watch take its first look at the new node.
    std::thread::sleep(Duration::from_millis(1500));
    changes.seen(&srv);

    // The first reports are news.
    assert_eq!(services(7)[0]["name"], "web");
    assert_eq!(changes.seen(&srv), ["node", "services"]);
    report(10.0, 0, false);
    assert_eq!(changes.seen(&srv), ["node", "runtimes"]);

    // Identical ones are not, however often: no topic, no row, but the
    // node's lease and the service's are renewed.
    let before = row(&c);
    let old = remote::epoch() - 300;
    c.execute("UPDATE work_leases SET expires_at=?1", [old + 400])
        .unwrap();
    for _ in 0..5 {
        assert_eq!(services(7)[0]["name"], "web");
        report(10.0, 0, false);
    }
    changes.quiet(&srv);
    assert_eq!(row(&c), before);
    let expires = |sql: &str| -> i64 { c.query_row(sql, [], |r| r.get(0)).unwrap() };
    let now = remote::epoch();
    let leases = srv.get("/api/dispatcher")["leases"].clone();
    assert_eq!(leases[0][0], "n1");
    assert!(leases[0][1].as_i64().unwrap() >= now + 55, "{leases}");
    assert!(expires("SELECT expires_at FROM work_leases WHERE work_id='web'") >= now + 55);

    // The status reads as fresh as the node's last report, not as its row.
    let stale: String = serde_json::from_str::<Value>(&before)
        .map(|mut v| {
            v["reported_at"] = json!(axe::bot::ts(old));
            v.to_string()
        })
        .unwrap();
    c.execute("UPDATE services SET status=?1 WHERE name='web'", [&stale])
        .unwrap();
    services(7);
    assert_eq!(row(&c), stale, "still not written");
    let at = srv.get("/api/services/web")["status"]["reported_at"].clone();
    let at = axe::bot::epoch_of(at.as_str().unwrap()).unwrap();
    assert!(at >= now - 5, "{at} vs {now}");

    // Measurements alone reach only the charts' topic, with their sample.
    report(55.0, 0, false);
    changes.quiet(&srv);
    report(60.0, 0, true);
    assert_eq!(changes.seen(&srv), ["node_samples"]);
    // A visible change announces at once: a run started, a new process.
    report(60.0, 1, false);
    assert_eq!(changes.seen(&srv), ["node"]);
    services(8);
    assert_eq!(changes.seen(&srv), ["node", "services"]);
    assert_ne!(row(&c), stale);

    // A node that falls silent says nothing: the server announces it.
    c.execute("UPDATE dispatcher SET expires=?1", [remote::epoch() - 1])
        .unwrap();
    changes.wait_for("node");
    assert_eq!(srv.get("/api/nodes")[0]["leased"], false);
}

/// The rest of what a node repeats: its open runs (every five minutes), its
/// room and what a run is doing.
#[test]
fn a_repeated_run_report_is_silent() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\nnode_alerts = false\n").unwrap();
    let env = [("AXE_UNREPORTED_GRACE_SECONDS", "0")];
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &env);
    let reg = post(
        &srv,
        "/api/dispatcher/register",
        json!({"id": "n1", "generation": "", "protocol": axe::version::PROTOCOL, "relay_ids": true}),
    );
    let generation = reg["generation"].as_str().unwrap().to_string();
    let mut c = db::open(&srv.db).unwrap();
    let task = db::NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    common::add_task(&mut c, &db::Actor::new("test"), &task).unwrap();
    common::ensure_bot(&mut c, "b");
    common::ensure_bot(&mut c, "later");
    let op = |op: &str, body: Value| {
        let body = common::dispatched_at(&srv.db, "n1", op, body);
        post(
            &srv,
            "/api/dispatcher/operation",
            json!({"dispatcher": "n1", "generation": generation,
                "operation_id": uuid::Uuid::new_v4().to_string(), "op": op, "body": body}),
        )
    };
    let claimed = op("claim", json!({"task": 1, "claim":"dispatch:c1"}));
    assert!(claimed.get("Claimed").is_some(), "{claimed}");
    let prepare =
        json!({"task": 1, "claim":"dispatch:c1", "agent": "fixture", "mode": "new", "log": "/l"});
    let run = op("prepare", prepare);
    let run = run.as_i64().unwrap_or_else(|| run["run"].as_i64().unwrap());
    // Two bots with a wake each: one runs now, the other at the end.
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, due_at, created_at, actor)
         SELECT id, 'wake', 'k', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 'test'
         FROM bots WHERE name IN ('b', 'later')",
        [],
    )
    .unwrap();
    let bot_run = op(
        "bot_claim",
        json!({"bot": "b", "claim": "bc1", "agent": "fixture"}),
    );
    let bot_run = bot_run["run"]
        .as_i64()
        .unwrap_or_else(|| panic!("{bot_run}"));

    let mut link = connect(&srv, "n1", &generation);
    // What the node sends unasked, and proof that the server took it: the
    // answer to a services report behind it.
    let mut send = |open: &[i64]| {
        let services = json!({"kind": "service_status", "seq": 0, "fences": {}, "statuses": {}});
        for f in [
            json!({"kind": "reattach_runs", "runs": [], "open_tasks": open}),
            json!({"kind": "node_telemetry", "telemetry":
                {"tasks_free": 0, "bots_free": 0, "tasks": false, "bots": false}}),
            services,
        ] {
            link.send(tungstenite::Message::text(f.to_string()))
                .unwrap();
        }
        loop {
            let m = link.read().unwrap();
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            let reply = json!({"ok": true, "rid": q["rid"]});
            link.send(tungstenite::Message::text(reply.to_string()))
                .unwrap();
            if q["kind"] == "services" {
                return;
            }
        }
    };
    let report = |text: &str| {
        op("activity", json!({"run": run, "activity": text}));
        op("bot_activity", json!({"run": bot_run, "activity": text}));
    };
    let mut changes = Changes::open(&srv);
    send(&[run]);
    report("reading");
    // The node's link opened and its runs told what they do.
    let first = changes.seen(&srv);
    assert!(first.iter().any(|t| t == "activity"), "{first:?}");

    for _ in 0..5 {
        send(&[run]);
        report("reading");
    }
    changes.quiet(&srv);

    // News announces at once: another line, a run the node lost.
    report("testing");
    assert_eq!(changes.seen(&srv), ["activity"]);
    std::thread::sleep(Duration::from_secs(1));
    send(&[]);
    assert_eq!(changes.seen(&srv), ["node", "tasks"]);

    // The bot list shows a live run: one's end and another's start reach it.
    op(
        "bot_finish",
        json!({"run": bot_run, "code": 0, "reason": "exit"}),
    );
    assert_eq!(changes.seen(&srv), ["bot:2", "bots", "node"]);
    let next = op(
        "bot_claim",
        json!({"bot": "later", "claim": "bc2", "agent": "fixture"}),
    );
    assert!(next["run"].is_i64(), "{next}");
    assert_eq!(changes.seen(&srv), ["bot:3", "bots", "node"]);
}

/// Reports every 30 s for 10 minutes, all identical: the service's lease
/// (60 s) never lapses, its fence stays and its row is written once.
#[test]
fn identical_reports_keep_a_service_lease_alive() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    c.execute("INSERT INTO dispatcher VALUES('d','g',0)", [])
        .unwrap();
    let new: service::NewService = serde_json::from_value(json!({"command":"sleep 30"})).unwrap();
    service::put(&mut c, &db::Actor::new("bot:b"), "b", "web", &new, None).unwrap();
    let status = service::Status {
        state: "running".into(),
        pid: Some(7),
        ..Default::default()
    };
    let statuses = BTreeMap::from([("web".to_string(), status)]);
    let (start, mut fence, mut written) = (1_800_000_000, None, None);
    for i in 0..20 {
        let now = start + i * 30;
        if i > 0 {
            let l = lease::get(&c, lease::SERVICE, "web").unwrap().unwrap();
            assert!(l.expires_at > now, "alive when report {i} arrives");
        }
        let r = service::sync(
            &mut c,
            "d",
            "g",
            &statuses,
            &service::Leases::default(),
            &node_bind::Scope::unbound("d"),
            None,
            now,
        )
        .unwrap();
        assert_eq!(r.changed, i == 0, "report {i}");
        assert_eq!(r.services.len(), 1);
        let l = lease::get(&c, lease::SERVICE, "web").unwrap().unwrap();
        assert_eq!(l.expires_at, now + lease::run_ttl());
        assert_eq!(*fence.get_or_insert(l.fence), l.fence);
        assert_eq!(*written.get_or_insert_with(|| row(&c)), row(&c));
    }
    // A stale generation is still refused.
    assert!(service::report(&mut c, "d", "old", &statuses, None).is_err());
}

/// The node list names the bots `bot::list` says each node has: allowed on
/// several nodes, renamed, archived, or placed on none yet.
#[test]
fn the_node_list_names_each_nodes_bots_as_the_bot_list_does() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    let me = db::Actor::new("test");
    for (name, node) in [("both", "n1"), ("one", "n1"), ("old", "n2"), ("two", "n2")] {
        let new = json!({"name":name,"labels":["a"],"agent":"claude"});
        axe::bot::create(&mut c, &me, &serde_json::from_value(new).unwrap(), 1).unwrap();
        allow(&mut c, name, &[&format!("node:{node}")]);
    }
    for n in ["n1", "n2"] {
        node_bind::enroll(&c, n).unwrap();
    }
    allow(&mut c, "both", &["node:n1", "node:n2"]);
    for (bot, kind) in [("old", "archive"), ("two", "archive"), ("two", "unarchive")] {
        c.execute(
            "INSERT INTO bot_events (bot_id, at, actor, kind, body)
             SELECT id, '2026-12-01T00:00:00Z', 'test', ?2, '' FROM bots WHERE name=?1",
            params![bot, kind],
        )
        .unwrap();
    }
    c.execute("UPDATE bots SET node='node:default' WHERE name='one'", [])
        .unwrap();
    let bots = axe::bot::list(&c).unwrap();
    let nodes = node_bind::list(&c, false).unwrap();
    assert_eq!(nodes.len(), 2);
    for n in nodes {
        let of = |archived: bool| -> Vec<String> {
            bots.iter()
                .filter(|b| b.archived == archived && b.allows(&format!("node:{}", n.name)))
                .map(|b| b.name.clone())
                .collect()
        };
        assert_eq!(
            (n.bots.clone(), n.archived_bots.clone()),
            (of(false), of(true))
        );
        assert_eq!(n, node_bind::get(&c, &n.name).unwrap());
    }
    assert_eq!(node_bind::get(&c, "n2").unwrap().bots, ["both", "two"]);
    assert_eq!(node_bind::get(&c, "n2").unwrap().archived_bots, ["old"]);
}

#[test]
fn an_admission_report_reads_the_same_until_more_than_a_measurement_moves() {
    use axe::admission::same_view;
    let at = |cpu: f64, reason: &str, bots: i64| {
        json!({"admitting": false, "reason": reason, "checked_at": cpu.to_string(),
            "age_seconds": cpu, "signals": [{"name": "cpu", "value": cpu}],
            "pools": {"bots": {"used": bots}}})
    };
    let old = at(91.0, "cpu 91% > 85%", 1);
    assert!(same_view(&old, &at(97.5, "cpu 97% > 85%", 1)));
    assert!(!same_view(&old, &at(91.0, "memory 91% > 85%", 1)));
    assert!(!same_view(&old, &at(91.0, "cpu 91% > 85%", 2)));
    let mut hold = old.clone();
    hold["hold"] = json!({"until": "2026-12-22T00:00:00Z"});
    assert!(!same_view(&old, &hold));
    assert!(!same_view(&hold, &old));
}
