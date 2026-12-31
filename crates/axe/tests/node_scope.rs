//! Node credentials are limited to their own work: outside the node
//! protocol a node reads only the tasks, bots, docs and repos of what may
//! run on it (`crates/axe-service/src/node_access.rs`), and changes nothing.
//! Two nodes, `a` (bot x) and `b` (bot y); the calls are node b's.
mod common;
use std::collections::BTreeSet;
use std::path::Path;

use common::{Server, TOKEN};
use serde_json::{json, Value};

type Call = (&'static str, String, Value);

/// A request with `bearer`: its status and body. A `null` body sends none.
fn call(srv: &Server, method: &str, path: &str, bearer: &str, body: &Value) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"));
    let r = match body {
        Value::Null => r.call(),
        b => r.send_json(b),
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// The server, node b's key and generation, and the work of both bots.
struct Rig {
    srv: Server,
    _dir: tempfile::TempDir,
    b: String,
    g: String,
    /// x's task (it ran on a), y's task, y's second task.
    xt: i64,
    yt: i64,
    yt2: i64,
    xr: i64,
}

impl Rig {
    fn new(mode: &str) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let srv = start(dir.path(), mode);
        for n in ["a", "b"] {
            srv.ok(&["node", "add", n, "--json"]);
        }
        for (bot, node) in [("x", "a"), ("y", "b")] {
            common::seed_bot(&srv.db, bot);
            srv.ok(&["bot", "set", bot, "--node", node, "--why", "test"]);
        }
        let owner = |m: &str, p: &str, b: Value| {
            let (s, v) = call(&srv, m, p, TOKEN, &b);
            assert!((200..300).contains(&s), "{m} {p}: {s} {v}");
            v
        };
        let add = |title: &str, bot: &str, repo: &str| {
            let v = owner(
                "POST",
                "/api/tasks",
                json!({"title": title, "owner": bot, "repos": [repo]}),
            );
            v["id"].as_i64().unwrap()
        };
        for r in ["rx", "ry"] {
            owner(
                "PUT",
                &format!("/api/repos/{r}"),
                json!({"url": format!("https://example.com/{r}.git")}),
            );
        }
        let (xt, yt, yt2) = (
            add("x's", "bot:x", "rx"),
            add("y's", "bot:y", "ry"),
            add("y's second", "bot:y", "ry"),
        );
        for (path, scope) in [
            ("t/x.md", "owner:bot:x"),
            ("t/y.md", "owner:bot:y"),
            ("t/all.md", "global"),
            ("t/ry.md", "repo:ry"),
            ("t/rx.md", "repo:rx"),
        ] {
            owner(
                "POST",
                "/api/docs",
                json!({"path": path, "content": format!("---\ndescription: d\n---\n# {path}\n")}),
            );
            srv.ok(&["doc", "attach", path, scope]);
        }
        owner(
            "POST",
            "/api/docs",
            json!({"path": "t/loose.md", "content": "# loose\n"}),
        );
        owner(
            "POST",
            "/api/bots/x/wakes",
            json!({"now": true, "note": "x's own"}),
        );
        // x's task ran once, on a.
        let c = axe::db::open(&srv.db).unwrap();
        let xr = axe::db::insert_run(
            &c,
            &axe::db::NewRun {
                task_id: xt,
                agent: "q",
                mode: "fresh",
                session_id: Some("s-x"),
                claim: "dispatch:x",
                log_path: "/tmp/none",
            },
        )
        .unwrap();
        c.execute(
            "UPDATE runs SET ended_at='2026-12-12T00:00:00Z' WHERE id=?1",
            [xr],
        )
        .unwrap();
        c.execute(
            "INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
              SELECT id,'q','fresh','c','a','g','2026-12-12T00:00:00Z' FROM bots WHERE name='x'",
            [],
        )
        .unwrap();
        let b = key(&srv, "b");
        let (s, reg) = call(
            &srv,
            "POST",
            "/api/dispatcher/register",
            &b,
            &json!({"protocol": axe::version::PROTOCOL, "id": "b", "generation": ""}),
        );
        assert_eq!(s, 200, "{reg}");
        let g = reg["generation"].as_str().unwrap().to_string();
        Rig {
            srv,
            _dir: dir,
            b,
            g,
            xt,
            yt,
            yt2,
            xr,
        }
    }

    fn b(&self, method: &str, path: &str, body: Value) -> (u16, Value) {
        call(&self.srv, method, path, &self.b, &body)
    }

    /// A node operation of b's.
    fn op(&self, name: &str, body: Value) -> (u16, Value) {
        let v = json!({"dispatcher": "b", "generation": self.g,
            "operation_id": uuid::Uuid::new_v4().to_string(), "op": name, "body": body,
            "sent_at": axe::remote::epoch()});
        self.b("POST", "/api/dispatcher/operation", v)
    }

    /// Those of `calls` that node b's key is not refused (403).
    fn let_through(&self, calls: &[Call]) -> Vec<String> {
        calls
            .iter()
            .filter_map(|(m, p, b)| {
                let (s, v) = self.b(m, p, b.clone());
                (s != 403).then(|| format!("{m} {p}: {s} {}", brief(&v)))
            })
            .collect()
    }

    /// `(state, spec, owner)` of every task and the wake notes of every bot.
    fn work(&self) -> (Vec<String>, Vec<String>) {
        let c = axe::db::open(&self.srv.db).unwrap();
        let rows = |sql: &str| -> Vec<String> {
            let mut q = c.prepare(sql).unwrap();
            q.query_map([], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        };
        (
            rows("SELECT id||title||state||detail||coalesce(owner,'')||coalesce(claimed_by,'') FROM tasks ORDER BY id"),
            rows("SELECT b.name||': '||w.body FROM bot_wakes w JOIN bots b ON b.id=w.bot_id ORDER BY w.id"),
        )
    }

    fn denied(&self, target: &str) -> bool {
        let c = axe::db::open(&self.srv.db).unwrap();
        c.query_row(
            "SELECT EXISTS(SELECT 1 FROM iam_events WHERE kind='deny' AND target=?1)",
            [target],
            |r| r.get(0),
        )
        .unwrap()
    }
}

fn brief(v: &Value) -> String {
    v.to_string().chars().take(160).collect()
}

fn start(dir: &Path, mode: &str) -> Server {
    let config = dir.join("config.toml");
    std::fs::write(&config, format!("[server]\nnode_binding = {mode:?}\n")).unwrap();
    Server::start_with(dir, &config, Some(TOKEN), &[], &[])
}

/// The owner mints a key for node `node`.
fn key(srv: &Server, node: &str) -> String {
    let body = json!({"node": node, "label": node});
    let (s, v) = call(srv, "POST", "/api/tokens", TOKEN, &body);
    assert_eq!(s, 201, "{v}");
    v["secret"].as_str().unwrap().to_string()
}

fn none(what: &str, got: Vec<String>) {
    assert!(got.is_empty(), "{what}, not refused:\n{}", got.join("\n"));
}

/// A node makes, edits, approves and takes no task by its key: not another
/// node's, nor its own bots' (their runs do that, with their own tokens).
#[test]
fn a_node_changes_no_task() {
    let r = Rig::new("enforce");
    let before = r.work();
    let mut calls: Vec<Call> = vec![("POST", "/api/claim".into(), json!({"by": "b"}))];
    for (bot, t) in [("x", r.xt), ("y", r.yt)] {
        let p = |s: &str| format!("/api/tasks/{t}{s}");
        let new = json!({"title": "t", "owner": format!("bot:{bot}")});
        calls.extend([
            ("POST", "/api/tasks".into(), new),
            ("PATCH", p(""), json!({"detail": "other"})),
            ("PATCH", p(""), json!({"state": "done", "note": "n"})),
            ("POST", p("/notes"), json!({"body": "n"})),
            ("POST", p("/approve"), json!({"sha": "abc", "scope": "x"})),
            ("POST", p("/abort"), json!({"note": "n"})),
        ]);
    }
    none("task writes", r.let_through(&calls));
    assert_eq!(r.work(), before);
}

/// Nor does it control a bot: wake it, pause it, edit it, stop its run or
/// write in its chat. Nor does it wake its own bot, but for its disk alert.
#[test]
fn a_node_controls_no_bot_of_another_node() {
    let r = Rig::new("enforce");
    let before = r.work();
    let p = |s: &str| format!("/api/bots/x{s}");
    let calls: Vec<Call> = vec![
        ("POST", p("/wakes"), json!({"now": true, "note": "n"})),
        ("POST", p("/pause"), json!({"why": "n"})),
        ("POST", p("/resume"), json!({"why": "n"})),
        ("POST", p("/stop"), json!({"why": "n"})),
        ("PATCH", p(""), json!({"conduct": "c", "why": "n"})),
        ("PATCH", p(""), json!({"node": "b", "why": "n"})),
        ("POST", p("/inbox"), json!({"text": "n"})),
        ("POST", p("/archive"), json!({"why": "n"})),
    ];
    none("bot control", r.let_through(&calls));
    assert_eq!(r.work(), before);
    let own = "/api/bots/y/wakes";
    let (s, v) = r.b("POST", own, json!({"now": true, "note": "n"}));
    assert_eq!(s, 403, "{v}");
}

/// A node reads the tasks, docs and repos of its own work, and nothing of
/// another's.
#[test]
fn a_node_reads_only_its_own_work() {
    let r = Rig::new("enforce");
    let get = |p: String| ("GET", p, Value::Null);
    let doc = |p: &str| get(format!("/api/docs/file?path={p}"));
    none(
        "reads",
        r.let_through(&[
            get("/api/tasks".into()),
            get(format!("/api/tasks/{}", r.xt)),
            get(format!("/api/tasks/{}/events", r.xt)),
            get("/api/runs".into()),
            get(format!("/api/runs/{}/log", r.xr)),
            get("/api/bots".into()),
            get("/api/bots/x".into()),
            get("/api/chats".into()),
            get("/api/bot-runs".into()),
            get("/api/bot-runs/1/log".into()),
            get("/api/bots/x/tg/file/1".into()),
            get("/api/bots/x/wakes/1/voice".into()),
            get("/api/docs".into()),
            doc("t/x.md"),
            doc("t/rx.md"),
            doc("t/loose.md"),
            get("/api/repos".into()),
            get("/api/repos/rx".into()),
            get("/api/services".into()),
            get("/api/routines".into()),
            get("/api/nodes".into()),
        ]),
    );
    assert!(r.denied(&format!("task:{}", r.xt)));
    for path in [
        format!("/api/tasks/{}", r.yt),
        format!("/api/tasks/{}/events", r.yt),
        "/api/docs/file?path=t/y.md".into(),
        "/api/docs/file?path=t/all.md".into(),
        "/api/docs/file?path=t/ry.md".into(),
        "/api/repos/ry".into(),
        "/api/node/identity".into(),
        "/api/version".into(),
        "/api/sessions".into(),
    ] {
        let (s, v) = r.b("GET", &path, Value::Null);
        assert_eq!(s, 200, "{path}: {v}");
    }
    // Past the check: y has no such message.
    for path in ["/api/bots/y/tg/file/1", "/api/bots/y/wakes/99/voice"] {
        let (s, v) = r.b("GET", path, Value::Null);
        assert!(s != 403 && s != 401, "{path}: {s} {v}");
    }
    // The two lists hold only the node's own.
    let (s, v) = r.b("GET", "/api/docs/attachments", Value::Null);
    assert_eq!(s, 200, "{v}");
    let paths: BTreeSet<&str> = v
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["path"].as_str().unwrap())
        .filter(|p| p.starts_with("t/"))
        .collect();
    assert_eq!(paths, BTreeSet::from(["t/all.md", "t/ry.md", "t/y.md"]));
    let ids = format!("/api/tasks/states?ids={},{},999", r.xt, r.yt);
    let (s, v) = r.b("GET", &ids, Value::Null);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["missing"], json!([999, r.xt]), "{v}");
    assert!(v.to_string().contains(&format!("\"id\":{}", r.yt)), "{v}");
}

/// The node operations read and write no other node's work either.
#[test]
fn a_node_operation_reaches_only_its_own_work() {
    let r = Rig::new("enforce");
    let mut through = Vec::new();
    for (name, body) in [
        ("events", json!({"task": r.xt})),
        ("task", json!({"task": r.xt})),
        ("session", json!({"task": r.xt})),
        ("routine_profile", json!({"task": r.xt})),
        ("runtime_layers", json!({"task": r.xt})),
        ("runtime_layers", json!({"bot": "x", "context": "wake"})),
    ] {
        let (s, v) = r.op(name, body);
        if s != 403 {
            through.push(format!("{name}: {s} {}", brief(&v)));
        }
        let (s, v) = match name {
            "runtime_layers" => r.op(name, json!({"bot": "y", "context": "wake"})),
            _ => r.op(name, json!({"task": r.yt})),
        };
        assert_eq!(s, 200, "own {name}: {v}");
    }
    // A claim it holds is a claim of that task only.
    let body = common::dispatched_at(
        &r.srv.db,
        "b",
        "claim",
        json!({"task": r.yt, "claim": "dispatch:y"}),
    );
    let (s, v) = r.op("claim", body);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["Claimed"]["id"], r.yt, "{v}");
    let note = |task: i64| {
        r.op(
            "note",
            json!({"task": task, "claim": "dispatch:y", "note": "from b"}),
        )
    };
    let written = |t: i64| {
        let log = r.srv.get(&format!("/api/tasks/{t}/events"));
        log.to_string().contains("from b")
    };
    for t in [r.xt, r.yt2] {
        note(t);
        if written(t) {
            through.push(format!("note on {t}"));
        }
    }
    let (s, v) = note(r.yt);
    assert_eq!(s, 200, "{v}");
    assert!(written(r.yt));
    // The logs of x's runs are not listed for it, nor adopted.
    let me = json!({"id": "b", "generation": r.g, "runs": [r.xr]});
    let (s, v) = r.b("POST", "/api/dispatcher/log-catalog", me.clone());
    assert_eq!(s, 200, "{v}");
    if v != json!([]) {
        through.push(format!("log-catalog: {}", brief(&v)));
    }
    let (s, v) = r.b("POST", "/api/dispatcher/adopt-logs", me);
    assert_eq!(s, 200, "{v}");
    let c = axe::db::open(&r.srv.db).unwrap();
    if let Some(d) = axe::db::run_owner(&c, r.xr).unwrap() {
        through.push(format!("adopt-logs: run {} is {d}'s", r.xr));
    }
    none("node operations", through);
}

/// A node reports the end of a hold to who the server knows set it on that
/// node; otherwise only to its own task and bot.
#[test]
fn a_lapsed_hold_is_told_to_its_own_work_or_who_set_it() {
    let r = Rig::new("enforce");
    let hold = |bot: &str, task: i64, reason: &str| {
        json!({"until": "2026-12-12T00:10:00Z", "reason": reason,
            "set_at": "2026-12-12T00:00:00Z", "set_by": format!("bot:{bot}"), "task": task})
    };
    let lapsed = |h: &Value| {
        let (s, v) = r.b(
            "POST",
            "/api/admission/lapsed",
            json!({"hold": h, "live_tasks": 0}),
        );
        assert_eq!(s, 200, "{v}");
        v["told"].clone()
    };
    assert_eq!(lapsed(&hold("x", r.xt, "r")), json!([]));
    let own = json!([format!("task {}", r.yt), "bot:y"]);
    assert_eq!(lapsed(&hold("y", r.yt, "r")), own);
    // One the server set on b for x (`axe admission hold --node b`): told once.
    let kept = hold("x", r.xt, "for a build");
    let c = axe::db::open(&r.srv.db).unwrap();
    let by = axe::iam::By::system();
    let kind = "admission_hold";
    let now = axe::remote::epoch();
    for node in ["node:a", "node:b"] {
        let h = if node == "node:b" {
            kept.clone()
        } else {
            hold("x", r.xt, "on a")
        };
        axe::iam::record(&c, &by, kind, node, &h, None, now).unwrap();
    }
    assert_eq!(lapsed(&hold("x", r.xt, "on a")), json!([]));
    let told = json!([format!("task {}", r.xt), "bot:x"]);
    assert_eq!(lapsed(&kept), told);
    assert_eq!(lapsed(&kept), json!([]));
}

/// The disk alert of a node's housekeeping reaches the bot its config names
/// also on another node, in the server's words and once an hour.
#[test]
fn a_disk_alert_reaches_a_bot_of_another_node_in_the_servers_words() {
    let r = Rig::new("enforce");
    let hour = || axe::remote::epoch() / 3600;
    let from = hour();
    for since in [1, 2, 3] {
        let (s, v) = r.b(
            "POST",
            "/api/bots/x/wakes",
            json!({"now": true, "note": "any words", "key": format!("housekeeping-disk-pause-{since}")}),
        );
        assert_eq!(s, 201, "{v}");
    }
    let (_, wakes) = r.work();
    let alerts: Vec<&String> = wakes
        .iter()
        .filter(|w| w.contains("Housekeeping"))
        .collect();
    assert!(
        !alerts.is_empty() && alerts.len() as i64 <= 1 + hour() - from,
        "{wakes:?}"
    );
    assert!(
        alerts[0].contains("node:b") && !alerts[0].contains("any words"),
        "{wakes:?}"
    );
    assert!(!wakes.iter().any(|w| w.contains("any words")), "{wakes:?}");
}

/// Every operation of the service layer but the named few is refused.
#[test]
fn a_node_calls_only_the_named_operations() {
    let r = Rig::new("enforce");
    // Its own work's (the test above), or what anyone signed in may read.
    let named = BTreeSet::from([
        "node.identity",
        "task.states",
        "session.list",
        "doc.attachments",
        "admission.lapsed",
        "telemetry.report",
    ]);
    let mut open = Vec::new();
    for op in axe_service::OPS {
        if named.contains(op.id) || op.perm == "meta.read" {
            continue;
        }
        let args: Vec<String> = op
            .http
            .path
            .split('/')
            .filter(|s| s.starts_with('{'))
            .map(|s| match s {
                "{id}" => r.xt.to_string(),
                _ => "x".into(),
            })
            .collect();
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let path = op.http.url(&args);
        let body = match op.http.method {
            "GET" => Value::Null,
            // Well-formed for the remote-control calls, which look at the
            // body first.
            _ => json!({"state": {"a": 1}, "steps": [{"set": {"a": 1}}],
                "question": "q", "text": {}}),
        };
        let (s, v) = r.b(op.http.method, &path, body);
        if s != 403 {
            open.push(format!("{} ({}): {s} {}", op.id, op.perm, brief(&v)));
        }
    }
    none("operations", open);
}

/// `node_binding = "audit"` records and refuses nothing of the named calls.
#[test]
fn audit_records_what_enforce_refuses() {
    let r = Rig::new("audit");
    let x = format!("/api/tasks/{}", r.xt);
    let (s, v) = r.b("GET", &x, Value::Null);
    assert_eq!(s, 200, "{v}");
    let (s, v) = r.op("events", json!({"task": r.xt}));
    assert_eq!(s, 200, "{v}");
    let c = axe::db::open(&r.srv.db).unwrap();
    let n = |kind: &str| -> i64 {
        c.query_row(
            "SELECT count(*) FROM iam_events WHERE kind=?1 AND target=?2",
            [kind, &format!("task:{}", r.xt)],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!((n("would_deny"), n("deny")), (2, 0));
}

/// The key of `axe mono`'s node is bound to no node: it speaks for the
/// nodes without a key of their own, so not for b's work.
#[test]
fn an_unbound_key_leaves_out_nodes_with_their_own() {
    let r = Rig::new("enforce");
    axe::db::open(&r.srv.db)
        .unwrap()
        .execute(
            "UPDATE tokens SET revoked_at='2026-12-12T00:00:00Z' WHERE node='node:a'",
            [],
        )
        .unwrap();
    let k = r.srv.node_key();
    let get = |t: i64| call(&r.srv, "GET", &format!("/api/tasks/{t}"), k, &Value::Null);
    let (s, v) = get(r.yt);
    assert_eq!(s, 403, "{v}");
    let (s, v) = get(r.xt);
    assert_eq!(s, 200, "{v}");
}

/// A bot moved to another node while it runs: the node that holds the run
/// still reads what that run needs, until it ends.
#[test]
fn a_node_serves_a_run_it_holds_after_the_bot_moved() {
    let r = Rig::new("enforce");
    let claim = common::dispatched_at(
        &r.srv.db,
        "b",
        "claim",
        json!({"task": r.yt, "claim": "dispatch:y"}),
    );
    let (s, v) = r.op("claim", claim);
    assert_eq!((s, &v["Claimed"]["id"]), (200, &json!(r.yt)), "{v}");
    let c = axe::db::open(&r.srv.db).unwrap();
    let exec = |sql: &str| assert_eq!(c.execute(sql, []).unwrap(), 1, "{sql}");
    exec(
        "INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
          SELECT id,'q','fresh','c2','b','g','2026-12-12T00:00:00Z' FROM bots WHERE name='y'",
    );
    exec("UPDATE bots SET node='node:a' WHERE name='y'");
    exec("UPDATE bot_nodes SET node='node:a' WHERE bot_id=(SELECT id FROM bots WHERE name='y')");
    let reads = [
        "/api/bots/y/wakes/99/voice",
        "/api/docs/file?path=t/y.md",
        "/api/docs/file?path=t/ry.md",
        "/api/repos/ry",
    ];
    let refused = || -> Vec<&str> {
        reads
            .into_iter()
            .filter(|p| r.b("GET", p, Value::Null).0 == 403)
            .collect()
    };
    assert_eq!(refused(), [""; 0]);
    // The bot's run ends: what is left is the task's.
    exec("UPDATE bot_runs SET ended_at='2026-12-12T00:01:00Z' WHERE claim='c2'");
    assert_eq!(refused(), [reads[0]]);
    // Another node took the task: this one's old claim says nothing of it.
    exec(&format!(
        "UPDATE tasks SET claimed_by='dispatch:other' WHERE id={}",
        r.yt
    ));
    assert_eq!(refused(), reads);
    // It changes nothing, and is no error (a node stops on one).
    let late = json!({"task": r.yt, "claim": "dispatch:y", "note": "late", "wait": 1});
    for (op, answer) in [
        ("note", Value::Null),
        ("release", json!(false)),
        ("block", json!(false)),
        ("pre_check_done", json!(false)),
    ] {
        let (s, v) = r.op(op, late.clone());
        assert_eq!((s, &v), (200, &answer), "{op}");
    }
    let (log, task) = (
        r.srv.get(&format!("/api/tasks/{}/events", r.yt)),
        r.srv.get(&format!("/api/tasks/{}", r.yt)),
    );
    assert!(!log.to_string().contains("late"), "{log}");
    assert_eq!(task["claimed_by"], "dispatch:other", "{task}");
}

/// A claim names one task, and an old version of a doc is not the node's.
#[test]
fn a_node_takes_no_claim_or_doc_version_that_is_not_its_own() {
    let r = Rig::new("enforce");
    let c = axe::db::open(&r.srv.db).unwrap();
    c.execute("UPDATE tasks SET claimed_by='held' WHERE id=?1", [r.xt])
        .unwrap();
    let body = common::dispatched_at(
        &r.srv.db,
        "b",
        "claim",
        json!({"task": r.yt, "claim": "held"}),
    );
    let (s, v) = r.op("claim", body);
    assert!(s >= 400, "{v}");
    let (s, v) = r.b("GET", "/api/docs/file?path=t/y.md", Value::Null);
    assert_eq!(s, 200, "{v}");
    let old = format!(
        "/api/docs/file?path=t/y.md&version={}",
        v["version"].as_str().unwrap()
    );
    let (s, v) = r.b("GET", &old, Value::Null);
    assert_eq!(s, 403, "{v}");
}
