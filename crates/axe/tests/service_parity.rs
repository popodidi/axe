//! Adapter parity for the service layer: an operation called over HTTP and
//! the same operation called through `Service::dispatch` with the same
//! `Caller` answer the same status and JSON, and refuse the same way. The
//! dispatch side runs on the server's own database file.
mod common;

use std::sync::{Mutex, MutexGuard};

use axe_core::iam;
use axe_service::{Caller, Host, Reply, Request, Service, ServiceError};
use serde_json::{json, Value};

/// The service layer over the started server's database and stores.
struct Db {
    conn: Mutex<axe_core::Connection>,
    docs: axe_core::doc::Store,
    blobs: axe_core::blob::Store,
    tunnels_domain: Option<String>,
}

impl Db {
    fn open(srv: &common::Server) -> Db {
        Self::open_with(srv, None)
    }

    fn open_with(srv: &common::Server, tunnels_domain: Option<&str>) -> Db {
        let c = rusqlite::Connection::open(&srv.db).unwrap();
        c.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
        let docs = axe_core::doc::Store::open(&Default::default(), &srv.db).unwrap();
        let blobs = axe_core::blob::Store::open(&Default::default(), &srv.db).unwrap();
        Db {
            conn: Mutex::new(c),
            docs,
            blobs,
            tunnels_domain: tunnels_domain.map(String::from),
        }
    }
}

impl Host for Db {
    fn conn(&self, _read: bool) -> MutexGuard<'_, axe_core::Connection> {
        self.conn.lock().unwrap()
    }
    fn owned_work_enforced(&self) -> bool {
        true
    }
    fn rule_runtimes_ok(&self, _: &str, _: &axe_core::rule::NewRule) -> Result<(), ServiceError> {
        Ok(())
    }
    fn runtime_config(&self, _: Option<i64>, _: Option<&str>) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn check_agent(&self, _: Option<&str>) -> Result<(), ServiceError> {
        Ok(())
    }
    fn node_stt(&self, _: &str) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn node_stt_supports(&self, _: &str, _: &str) -> Result<(), ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn node_connected(&self, _: &str) -> bool {
        false
    }
    fn node_relay(&self, _: &str, _: Value) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn docs(&self) -> &axe_core::doc::Store {
        &self.docs
    }
    fn doc_url(&self, path: &str) -> Option<String> {
        self.tunnels_domain
            .as_deref()
            .map(|d| format!("http://{d}/d/{path}"))
    }
    fn blobs(&self) -> &axe_core::blob::Store {
        &self.blobs
    }
    fn blob_refs_list(&self) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn blob_resolve(&self, _: &str) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn blob_link_url(&self, path: &str) -> Option<String> {
        self.tunnels_domain
            .as_deref()
            .map(|d| format!("http://b.{d}{path}"))
    }
    fn service_tunnels(&self) -> Option<axe_core::service::Tunnels> {
        self.tunnels_domain
            .as_ref()
            .map(|_| axe_core::service::Tunnels {
                ttl: 86_400,
                caps: axe_core::tunnel::Caps {
                    per_owner: 5,
                    open: 50,
                },
                node: None,
            })
    }
    fn service_log(&self, _: Option<String>, _: &str, _: &str, _: u64) -> Value {
        json!({"unavailable": "not in this test"})
    }
    fn tunnels_enabled(&self) -> bool {
        self.tunnels_domain.is_some()
    }
    fn tunnel_url(&self, id: &str) -> Option<String> {
        self.tunnels_domain
            .as_deref()
            .map(|d| format!("http://t-{id}.{d}/"))
    }
    fn tunnel_settle(&self) {}
    fn tunnel_config(&self) -> (i64, axe_core::tunnel::Caps) {
        (
            86_400,
            axe_core::tunnel::Caps {
                per_owner: 5,
                open: 50,
            },
        )
    }
    fn node_for_work(&self, _: &str) -> Option<String> {
        None
    }
    fn changed(&self) {}
    fn chat_changed(&self, _: i64) {}
    fn rc_clients(&self) -> Vec<Value> {
        Vec::new()
    }
    fn rc_request(&self, _: &str, _: Value, _: std::time::Duration) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
}

/// The caller the server builds for `principal`'s API key
/// (`access::caller_of`), recording `actor_of`'s actor.
fn caller(principal: &str, actor_of: fn(Option<String>) -> String) -> Caller {
    let ctx = iam::Ctx {
        principal: principal.into(),
        ..Default::default()
    };
    Caller {
        checked: Some(ctx.clone()),
        bot: principal.starts_with("bot:").then_some(ctx),
        by: iam::By {
            token_id: None,
            actor: principal.into(),
        },
        actor_of,
        node: false,
        owner: principal == iam::OWNER,
        portal_session: false,
    }
}

/// The owner's key: a write that names no actor records `human`.
fn owner() -> Caller {
    caller(iam::OWNER, |given| {
        given
            .filter(|a| !a.is_empty())
            .unwrap_or_else(|| "human".into())
    })
}

/// `method path` with `body` through the service layer: status and JSON.
fn dispatch(host: &Db, who: &Caller, method: &str, target: &str, body: Value) -> (u16, Value) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let segs: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let (op, params) = axe_service::route(method, &segs).unwrap_or_else(|| panic!("{target}"));
    let req = Request {
        method: method.into(),
        path: segs.iter().map(|s| s.to_string()).collect(),
        params: params
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        query: query
            .split('&')
            .filter_map(|kv| kv.split_once('='))
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        body,
    };
    match Service::new(host).dispatch(op, who, &req) {
        Ok(r) => (r.status, Reply::json(&r)),
        Err(e) => (e.status, e.body()),
    }
}

/// `method path` with `body` over HTTP with `key`: status and JSON.
fn http(srv: &common::Server, key: &str, method: &str, target: &str, body: Value) -> (u16, Value) {
    let req = ureq::request(method, &format!("{}{target}", srv.url))
        .set("Authorization", &format!("Bearer {key}"));
    let resp = if method == "GET" {
        req.call()
    } else {
        req.send_json(body)
    };
    match resp {
        Ok(r) => (r.status(), r.into_json().unwrap()),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap()),
        Err(e) => panic!("{method} {target}: {e}"),
    }
}

fn add_task(srv: &common::Server, title: &str) -> i64 {
    let out = srv.ok(&["task", "add", "--owner", common::OWNER, "--title", title]);
    out.trim().parse().unwrap()
}

/// The fields of a task that a write sets, without its id and times.
fn written(task: &Value) -> Value {
    json!({"state": task["state"], "owner": task["owner"], "title": task["title"]})
}

/// The last event of task `id`: its kind, actor and body.
fn last_event(srv: &common::Server, id: i64) -> Value {
    let events = srv.get(&format!("/api/tasks/{id}/events"));
    let e = events.as_array().unwrap().last().unwrap().clone();
    json!({"kind": e["kind"], "actor": e["actor"], "body": e["body"]})
}

#[test]
fn reads_answer_the_same_over_http_and_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let id = add_task(&srv, "read me");
    std::fs::write(
        dir.path().join("g.json"),
        r#"{"name": "parity", "intent": "same answers"}"#,
    )
    .unwrap();
    let g = dir.path().join("g.json");
    srv.ok(&[
        "goal",
        "add",
        "--file",
        g.to_str().unwrap(),
        "--owner",
        common::OWNER,
    ]);
    std::fs::write(
        dir.path().join("r.json"),
        r#"{"name": "nightly", "cron": "0 3 * * *", "title": "Nightly", "detail": "d"}"#,
    )
    .unwrap();
    let r = dir.path().join("r.json");
    srv.ok(&[
        "routine",
        "add",
        "--file",
        r.to_str().unwrap(),
        "--owner",
        common::OWNER,
    ]);
    srv.ok(&["routine", "trigger", "1", "--key", "k"]);
    let host = Db::open(&srv);
    let owner = owner();
    for target in [
        "/api/tasks".to_string(),
        "/api/tasks?all=1".into(),
        "/api/tasks?fields=list".into(),
        "/api/tasks?fields=id&q=read".into(),
        format!("/api/tasks/{id}"),
        format!("/api/tasks/{id}/events"),
        format!("/api/tasks/{id}/routine"),
        "/api/goals".into(),
        "/api/goals/parity/events".into(),
        "/api/routines".into(),
        "/api/routines/1".into(),
        "/api/routines/1/tasks".into(),
        "/api/routines/1/history".into(),
        "/api/routines/1/events".into(),
        "/api/tasks?state=nope".into(),
        "/api/tasks/x".into(),
        "/api/routines/9".into(),
    ] {
        let over_http = http(&srv, common::TOKEN, "GET", &target, Value::Null);
        let direct = dispatch(&host, &owner, "GET", &target, Value::Null);
        assert_eq!(over_http, direct, "GET {target}");
    }
    // The canonical routine.tasks and its legacy alias are one answer, and
    // `axe routine tasks` prints it.
    let tasks = srv.get("/api/routines/1/tasks");
    assert_eq!(tasks, srv.get("/api/routines/1/history"));
    assert_eq!(tasks.as_array().unwrap().len(), 1);
    let printed: Value = serde_json::from_str(&srv.ok(&["routine", "tasks", "1"])).unwrap();
    assert_eq!(printed, tasks);
}

#[test]
fn writes_answer_the_same_over_http_and_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let host = Db::open(&srv);
    let owner = owner();
    let (a, b) = (add_task(&srv, "one"), add_task(&srv, "one"));

    // task.done over HTTP and through dispatch.
    let note = json!({"note": "shipped"});
    let (s1, v1) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/tasks/{a}/done"),
        note.clone(),
    );
    let (s2, v2) = dispatch(&host, &owner, "POST", &format!("/api/tasks/{b}/done"), note);
    assert_eq!(
        (s1, &v1["changed"], written(&v1["task"])),
        (s2, &v2["changed"], written(&v2["task"]))
    );
    assert_eq!(v1["task"]["state"], "done");
    assert_eq!(last_event(&srv, a), last_event(&srv, b));

    // The legacy `PATCH state: done` is the same change.
    let (c, d) = (add_task(&srv, "two"), add_task(&srv, "two"));
    let patch = json!({"state": "done", "note": "shipped"});
    let (s3, v3) = http(
        &srv,
        common::TOKEN,
        "PATCH",
        &format!("/api/tasks/{c}"),
        patch,
    );
    let (s4, v4) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/tasks/{d}/done"),
        json!({"note": "shipped"}),
    );
    assert_eq!(
        (s3, &v3["changed"], written(&v3["task"])),
        (s4, &v4["changed"], written(&v4["task"]))
    );
    assert_eq!(last_event(&srv, c), last_event(&srv, d));

    // task.add answers 201 either way.
    let add = json!({"title": "made", "owner": common::OWNER});
    let (s5, v5) = http(&srv, common::TOKEN, "POST", "/api/tasks", add.clone());
    let (s6, v6) = dispatch(&host, &owner, "POST", "/api/tasks", add);
    assert_eq!((s5, written(&v5["task"])), (s6, written(&v6["task"])));
    assert_eq!(s5, 201);

    // A bad body is the same 400.
    let bad = json!({"title": 7});
    assert_eq!(
        http(&srv, common::TOKEN, "POST", "/api/tasks", bad.clone()),
        dispatch(&host, &owner, "POST", "/api/tasks", bad)
    );
}

#[test]
fn another_bots_work_is_refused_the_same_way() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let id = add_task(&srv, "fixture's");
    std::fs::write(
        dir.path().join("g.json"),
        r#"{"name": "theirs", "intent": "not yours"}"#,
    )
    .unwrap();
    let g = dir.path().join("g.json");
    srv.ok(&[
        "goal",
        "add",
        "--file",
        g.to_str().unwrap(),
        "--owner",
        common::OWNER,
    ]);
    common::seed_bot(&srv.db, "other");
    let key = common::key_for(&srv.db, "bot:other");
    let host = Db::open(&srv);
    let other = caller("bot:other", |_| "bot:other".into());
    for (method, target, body) in [
        (
            "POST",
            format!("/api/tasks/{id}/done"),
            json!({"note": "mine now"}),
        ),
        (
            "PATCH",
            format!("/api/tasks/{id}"),
            json!({"state": "done"}),
        ),
        (
            "POST",
            format!("/api/tasks/{id}/notes"),
            json!({"body": "hi"}),
        ),
        (
            "POST",
            "/api/tasks".into(),
            json!({"title": "t", "owner": common::OWNER}),
        ),
        ("DELETE", "/api/goals/theirs".into(), json!({"why": "no"})),
        (
            "POST",
            "/api/goals/theirs/drop".into(),
            json!({"why": "no"}),
        ),
    ] {
        let over_http = http(&srv, &key, method, &target, body.clone());
        let direct = dispatch(&host, &other, method, &target, body);
        assert_eq!(over_http.0, 403, "{method} {target}: {over_http:?}");
        assert_eq!(over_http, direct, "{method} {target}");
        assert_eq!(
            over_http.1["blocked_by"],
            common::OWNER,
            "{method} {target}"
        );
        assert_eq!(over_http.1["missing_perm"], "bot.control");
    }
    // The task and the goal are unchanged.
    assert_eq!(srv.get(&format!("/api/tasks/{id}"))["state"], "pending");
    assert_eq!(srv.get("/api/goals/theirs")["state"], "proposed");
}

#[test]
fn doc_blob_service_and_tunnel_parity() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("axe.toml");
    std::fs::write(&cfg, "[server]\ndomain = \"axe.example\"\n").unwrap();
    let srv = common::Server::start_with(dir.path(), &cfg, Some(common::TOKEN), &[], &[]);
    let host = Db::open_with(&srv, Some("axe.example"));
    let owner = owner();

    // Doc write, read, comment, canonical DELETE and legacy POST /rm.
    let f = dir.path().join("note.md");
    std::fs::write(&f, "# Hello\n\nworld\n").unwrap();
    srv.ok(&["doc", "set", "notes/a.md", f.to_str().unwrap(), "-m", "v1"]);
    srv.ok(&["doc", "set", "notes/b.md", f.to_str().unwrap(), "-m", "v1"]);
    srv.ok(&["doc", "attach", "notes/a.md", "global"]);

    // Blob add (binary HTTP) + metadata list & link parity.
    let bf = dir.path().join("hello.txt");
    std::fs::write(&bf, "hello blob").unwrap();
    let sha = srv
        .ok(&["blob", "add", bf.to_str().unwrap()])
        .trim()
        .to_string();

    // Service set + list/show parity.
    srv.ok(&[
        "service",
        "set",
        "demo",
        "--owner",
        common::OWNER,
        "--command",
        "echo hi",
    ]);

    // Tunnel add + list/show parity.
    let t_json: Value = serde_json::from_str(&srv.ok(&[
        "tunnel",
        "add",
        "8080",
        "--owner",
        common::OWNER,
        "--json",
    ]))
    .unwrap();
    let tid = t_json["id"].as_str().unwrap().to_string();

    for target in [
        "/api/docs".to_string(),
        "/api/docs/file?path=notes/a.md".into(),
        "/api/docs/log?path=notes/a.md".into(),
        "/api/docs/attachments".into(),
        "/api/docs/comments?path=notes/a.md".into(),
        "/api/blobs".into(),
        "/api/services".into(),
        "/api/services/demo".into(),
        format!(
            "/api/bots/{}/services/demo",
            common::OWNER.strip_prefix("bot:").unwrap()
        ),
        "/api/tunnels".into(),
        format!("/api/tunnels/{tid}"),
    ] {
        let over_http = http(&srv, common::TOKEN, "GET", &target, Value::Null);
        let direct = dispatch(&host, &owner, "GET", &target, Value::Null);
        assert_eq!(over_http, direct, "GET {target}");
    }

    // Canonical DELETE /api/docs/{path} (percent-encoded nested path) vs legacy POST /api/docs/rm.
    let (s_del, v_del) = http(
        &srv,
        common::TOKEN,
        "DELETE",
        "/api/docs/notes%2Fa.md",
        json!({"detach": true}),
    );
    let (s_leg, v_leg) = http(
        &srv,
        common::TOKEN,
        "POST",
        "/api/docs/rm",
        json!({"path": "notes/b.md"}),
    );
    assert_eq!(s_del, 200, "{v_del}");
    assert_eq!(s_leg, 200, "{v_leg}");
    assert_eq!(v_del["path"], "notes/a.md");
    assert_eq!(v_leg["path"], "notes/b.md");

    // Blob link parity (status 201 and path/url shape).
    let (s1, v1) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/blobs/{sha}/link"),
        json!({"ttl": 60, "name": "hello.txt"}),
    );
    let (s2, v2) = dispatch(
        &host,
        &owner,
        "POST",
        &format!("/api/blobs/{sha}/link"),
        json!({"ttl": 60, "name": "hello.txt"}),
    );
    assert_eq!((s1, s2), (201, 201));
    assert!(v1["url"].as_str().unwrap().contains(&sha));
    assert!(v2["url"].as_str().unwrap().contains(&sha));

    // Owned-work 403 parity for service and tunnel.
    common::seed_bot(&srv.db, "other");
    let key = common::key_for(&srv.db, "bot:other");
    let other = caller("bot:other", |_| "bot:other".into());
    for (method, target, body) in [
        ("POST", "/api/services/demo/stop".to_string(), json!({})),
        ("DELETE", "/api/services/demo".into(), json!({})),
        (
            "POST",
            format!("/api/tunnels/{tid}/extend"),
            json!({"ttl_seconds": 60}),
        ),
        ("DELETE", format!("/api/tunnels/{tid}"), json!({})),
        (
            "POST",
            "/api/tunnels".into(),
            json!({"target": "127.0.0.1:9000", "owner": common::OWNER}),
        ),
    ] {
        let over_http = http(&srv, &key, method, &target, body.clone());
        let direct = dispatch(&host, &other, method, &target, body);
        assert_eq!(over_http.0, 403, "{method} {target}: {over_http:?}");
        assert_eq!(over_http, direct, "{method} {target}");
        assert_eq!(over_http.1["blocked_by"], common::OWNER);
        assert_eq!(over_http.1["missing_perm"], "bot.control");
    }
}
