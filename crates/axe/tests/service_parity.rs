//! Adapter parity for the service layer: an operation called over HTTP and
//! the same operation called through `Service::dispatch` with the same
//! `Caller` answer the same status and JSON, and refuse the same way. The
//! dispatch side runs on the server's own database file.
mod common;

use std::sync::{Mutex, MutexGuard};

use axe_core::iam;
use axe_service::{Caller, Host, Reply, Request, Service, ServiceError};
use serde_json::{json, Value};

struct NoopChatSink;
impl axe_core::messaging::EventSink for NoopChatSink {
    fn emit(&self, _: axe_core::messaging::CoreEvent) {}
}

/// The service layer over the started server's database and stores.
struct Db {
    conn: Mutex<axe_core::Connection>,
    docs: axe_core::doc::Store,
    blobs: axe_core::blob::Store,
    forms: axe_core::form::Forms,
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
            forms: axe_core::form::Forms::open(
                srv.db.with_file_name("forms.json"),
                axe_core::remote::epoch(),
            ),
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
    fn admission_view(&self) -> Value {
        json!({"admitting": true, "hold": null})
    }
    fn admission_job(&self, _: Value) -> Result<Value, ServiceError> {
        Err(ServiceError::new(503, "no node connected"))
    }
    fn accept_recs(
        &self,
        actor: &axe_core::db::Actor,
        items: &[axe_core::ask::RetroItem],
    ) -> Result<usize, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        let mut n = 0;
        for i in items {
            if !i.rec.is_empty() && axe_core::ask::rate(&mut conn, actor, &i.ask, &i.rec).is_ok() {
                n += 1;
            }
        }
        Ok(n)
    }
    fn forms(&self) -> &axe_core::form::Forms {
        &self.forms
    }
    fn form_page(&self) -> &str {
        "https://form.example"
    }
    fn form_sender_ok(&self, _: &str) -> Result<(), ServiceError> {
        Ok(())
    }
    fn form_sign(
        &self,
        _: &axe_core::sealed::Request,
        _: i64,
    ) -> Result<axe_core::form::Form, ServiceError> {
        Err(ServiceError::new(503, "no node connected"))
    }
    fn form_prompt(&self, _: &axe_core::form::Form, _: &str) -> Value {
        json!({"sent": false})
    }
    fn form_post(
        &self,
        _: &axe_core::form::Form,
        _: i64,
        _: &str,
        _: axe_core::messaging::Chain,
    ) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn form_event(&self, _: &axe_core::form::Form, _: &str) {}
    fn form_submit(&self, _: &str) -> Result<axe_core::form::Form, ServiceError> {
        Err(ServiceError::new(409, "no node connected"))
    }
    fn portal_url(&self) -> Option<String> {
        self.tunnels_domain
            .as_deref()
            .map(|d| format!("http://{d}"))
    }
    fn page_url(&self, path: &str) -> Option<String> {
        self.tunnels_domain
            .as_deref()
            .map(|d| format!("http://{d}{path}"))
    }
    fn login_link(
        &self,
        _: i64,
        _: Option<&str>,
        _: Option<&str>,
        _: &iam::By,
    ) -> Result<(String, i64), ServiceError> {
        Ok(("/login?code=test".into(), 1_900_000_000))
    }
    fn owner_alert(&self, _: &str, _: &str) -> Value {
        Value::Null
    }
    fn on_cross_bot_denial(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: Option<&str>,
        _: &str,
        _: &[String],
    ) {
    }
    fn chat_sink(&self) -> Box<dyn axe_core::messaging::EventSink + '_> {
        Box::new(NoopChatSink)
    }
    fn bot_runtime_ok(&self, _: &str, _: &str) -> Result<(), ServiceError> {
        Ok(())
    }
    fn bot_wake_hold(&self, _: &axe_core::bot::Bot) -> Value {
        Value::Null
    }
    fn bot_edit(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        edit: &axe_core::bot::Edit,
        why: &str,
    ) -> Result<axe_core::bot::Bot, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        Ok(axe_core::bot::edit(
            &mut conn,
            actor,
            name,
            edit,
            why,
            &|_, _| Ok(()),
        )?)
    }
    fn bot_change_in(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        action: &str,
        context: Option<&str>,
    ) -> Result<axe_core::bot::Bot, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        Ok(axe_core::bot::change_in(
            &mut conn, actor, name, action, context,
        )?)
    }
    fn bot_archive_notes(
        &self,
        _: &axe_core::bot::Bot,
        _: &str,
        _: &str,
    ) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_renamed(
        &self,
        _: &axe_core::db::Actor,
        bot: axe_core::bot::Bot,
        _: axe_core::bot::Renamed,
    ) -> Value {
        serde_json::to_value(bot).unwrap_or_default()
    }
    fn bot_archived(&self, _: &str) {}
    fn bot_run_log(&self, _: i64, _: &[(String, String)]) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_run_meta(&self, _: i64) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_board(&self, _: &str, _: Option<i64>) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_board_items(&self, name: &str) -> Result<Value, ServiceError> {
        let conn = self.conn.lock().unwrap();
        let items = axe_core::board::items(&conn, name)?;
        Ok(serde_json::to_value(items).unwrap_or_default())
    }
    fn bot_board_add(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        item: &axe_core::board::NewItem,
    ) -> Result<Value, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        let out = axe_core::board::add(&mut conn, actor, name, item, axe_core::remote::epoch())?;
        Ok(serde_json::to_value(out).unwrap_or_default())
    }
    fn bot_board_edit(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        id: i64,
        edit: &axe_core::board::ItemEdit,
    ) -> Result<Value, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        let out =
            axe_core::board::edit(&mut conn, actor, name, id, edit, axe_core::remote::epoch())?;
        Ok(serde_json::to_value(out).unwrap_or_default())
    }
    fn bot_board_state(
        &self,
        actor: &axe_core::db::Actor,
        name: &str,
        id: i64,
        state: &str,
        why: &str,
    ) -> Result<Value, ServiceError> {
        let mut conn = self.conn.lock().unwrap();
        let out = axe_core::board::set_state(
            &mut conn,
            actor,
            name,
            id,
            state,
            why,
            axe_core::remote::epoch(),
        )?;
        Ok(serde_json::to_value(out).unwrap_or_default())
    }
    fn bot_board_park(
        &self,
        _: &axe_core::db::Actor,
        _: &str,
        _: &axe_core::board::Park,
        _: bool,
    ) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_board_views(&self, name: &str) -> Result<Value, ServiceError> {
        let conn = self.conn.lock().unwrap();
        let out = axe_core::board::views(&conn, name)?;
        Ok(serde_json::to_value(out).unwrap_or_default())
    }
    fn bot_board_view_set(
        &self,
        _: &axe_core::db::Actor,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
        _: &axe_core::board::ViewEdit,
    ) -> Result<Value, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_channel_running(&self, _: i64) -> bool {
        false
    }
    fn bot_channel_connect(
        &self,
        _: &str,
        _: &str,
        _: Value,
        _: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_channel_set(
        &self,
        _: &str,
        _: &str,
        _: Value,
        _: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_channel_pair(
        &self,
        _: &str,
        _: &str,
        _: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_channel_rm(
        &self,
        _: &str,
        _: &str,
        _: axe_core::db::Actor,
    ) -> Result<Reply, ServiceError> {
        Err(ServiceError::bad_request("not in this test"))
    }
    fn bot_tg_action(&self, _: &str, _: &str, _: Value) -> Result<Value, ServiceError> {
        Err(ServiceError::new(
            409,
            "telegram is not configured on this server",
        ))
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
        bot: principal.starts_with("bot:").then_some(ctx.clone()),
        iam_ctx: ctx,
        by: iam::By {
            token_id: None,
            actor: principal.into(),
        },
        actor_of,
        node: false,
        owner: principal == iam::OWNER,
        portal_session: false,
        token_id: None,
        token_kind: Some(iam::API_KEY.into()),
        run_id: None,
        context_id: None,
        open: false,
        ops: principal == iam::OPS,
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

#[test]
fn s4_bot_chat_ask_form_iam_admission_parity() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let host = Db::open(&srv);
    let owner = owner();
    let bot_name = common::OWNER.strip_prefix("bot:").unwrap();
    common::seed_bot(&srv.db, bot_name);

    // Bot reads parity.
    for target in [
        "/api/bots".to_string(),
        format!("/api/bots/{bot_name}"),
        format!("/api/bots/{bot_name}/events"),
        format!("/api/bots/{bot_name}/contexts"),
        format!("/api/bots/{bot_name}/schedules"),
        format!("/api/bots/{bot_name}/subscriptions"),
        format!("/api/bots/{bot_name}/board/items"),
        format!("/api/bots/{bot_name}/board/views"),
        format!("/api/bots/{bot_name}/access"),
        "/api/channels".into(),
        "/api/forms".into(),
        "/api/forms/missing-form".into(),
        "/api/asks".into(),
        "/api/asks/stats".into(),
        "/api/asks/retro".into(),
        "/api/asks/missing-ask".into(),
        "/api/iam/bindings".into(),
        "/api/iam/audit-wakes".into(),
    ] {
        let over_http = http(&srv, common::TOKEN, "GET", &target, Value::Null);
        let direct = dispatch(&host, &owner, "GET", &target, Value::Null);
        assert_eq!(over_http, direct, "GET {target}");
    }

    // Unified bot.set (`PATCH /api/bots/{name}`) with notes + notes_rev conflict
    // and legacy `PUT /api/bots/{name}/notes` alias parity.
    let (s1, v1) = http(
        &srv,
        common::TOKEN,
        "PATCH",
        &format!("/api/bots/{bot_name}"),
        json!({"notes": "v1 notes", "why": "set via unified bot.set"}),
    );
    assert_eq!(s1, 200, "{v1}");
    assert_eq!(v1["notes"], "v1 notes");
    let rev1 = v1["notes_rev"].as_i64().unwrap();
    // Stale notes_rev -> 409 conflict on both HTTP and direct dispatch.
    let stale_body = json!({"notes": "stale", "notes_rev": rev1 - 1, "why": "conflict"});
    let over_http = http(
        &srv,
        common::TOKEN,
        "PATCH",
        &format!("/api/bots/{bot_name}"),
        stale_body.clone(),
    );
    let direct = dispatch(
        &host,
        &owner,
        "PATCH",
        &format!("/api/bots/{bot_name}"),
        stale_body,
    );
    assert_eq!(over_http.0, 409);
    assert_eq!(over_http, direct);
    // Legacy PUT /notes alias writes the same way.
    let (s2, v2) = http(
        &srv,
        common::TOKEN,
        "PUT",
        &format!("/api/bots/{bot_name}/notes"),
        json!({"notes": "v2 notes", "notes_rev": rev1, "why": "legacy alias"}),
    );
    assert_eq!(s2, 200, "{v2}");
    assert_eq!(v2["notes"], "v2 notes");
    assert_eq!(v2["notes_rev"].as_i64().unwrap(), rev1 + 1);
    // CLI `axe bot set --notes-file` uses unified bot.set.
    let nf = dir.path().join("notes.md");
    std::fs::write(&nf, "v3 cli notes").unwrap();
    srv.ok(&[
        "bot",
        "set",
        bot_name,
        "--notes-file",
        nf.to_str().unwrap(),
        "--why",
        "cli unified",
    ]);
    assert_eq!(
        srv.get(&format!("/api/bots/{bot_name}"))["notes"],
        "v3 cli notes"
    );

    // Canonical DELETE vs legacy POST aliases for schedule, subscription, board item.
    for sched in ["s-canon", "s-legacy"] {
        let (sc, _) = http(
            &srv,
            common::TOKEN,
            "POST",
            &format!("/api/bots/{bot_name}/schedules"),
            json!({"name": sched, "cron": "0 9 * * *", "objective": "ping", "why": "test"}),
        );
        assert_eq!(sc, 201);
    }
    let del_sched = http(
        &srv,
        common::TOKEN,
        "DELETE",
        &format!("/api/bots/{bot_name}/schedules/s-canon"),
        json!({"why": "rm"}),
    );
    let leg_sched = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/bots/{bot_name}/schedules/s-legacy/remove"),
        json!({"why": "rm"}),
    );
    assert_eq!(del_sched.0, 200);
    assert_eq!(leg_sched.0, 200);
    assert_eq!(del_sched.1["action"], "remove");
    assert_eq!(leg_sched.1["action"], "remove");

    let (bi1_s, bi1) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/bots/{bot_name}/board/items"),
        json!({"text": "item 1"}),
    );
    let (bi2_s, bi2) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/bots/{bot_name}/board/items"),
        json!({"text": "item 2"}),
    );
    assert_eq!((bi1_s, bi2_s), (201, 201));
    let id1 = bi1["id"].as_i64().unwrap();
    let id2 = bi2["id"].as_i64().unwrap();
    let drop_canon = http(
        &srv,
        common::TOKEN,
        "DELETE",
        &format!("/api/bots/{bot_name}/board/items/{id1}"),
        json!({"why": "done"}),
    );
    let drop_leg = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/bots/{bot_name}/board/items/{id2}/drop"),
        json!({"why": "done"}),
    );
    assert_eq!((drop_canon.0, drop_leg.0), (200, 200));
    assert_eq!(drop_canon.1["state"], "dropped");
    assert_eq!(drop_leg.1["state"], "dropped");

    // Chat create, send, log, members parity.
    let (cs, chat) = http(
        &srv,
        common::TOKEN,
        "POST",
        "/api/chats",
        json!({"title": "s4 parity", "with": [common::OWNER]}),
    );
    assert_eq!(cs, 201, "{chat}");
    let cid = chat["id"].as_i64().unwrap();
    let (ms, msg) = http(
        &srv,
        common::TOKEN,
        "POST",
        &format!("/api/chats/{cid}/messages"),
        json!({"text": "hello chat", "client": "headless_cli"}),
    );
    assert_eq!(ms, 201, "{msg}");
    for target in [
        "/api/chats".to_string(),
        format!("/api/chats/{cid}"),
        format!("/api/chats/{cid}/messages"),
        format!("/api/chats/{cid}/members"),
    ] {
        assert_eq!(
            http(&srv, common::TOKEN, "GET", &target, Value::Null),
            dispatch(&host, &owner, "GET", &target, Value::Null),
            "GET {target}"
        );
    }

    // IAM grant/revoke + token create/revoke parity on isolated fixtures.
    common::seed_bot(&srv.db, "other");
    let (gs, gv) = http(
        &srv,
        common::TOKEN,
        "POST",
        "/api/iam/bindings",
        json!({"principal": "bot:other", "perm": "bot.reach", "resource": common::OWNER, "why": "test"}),
    );
    assert_eq!(gs, 201, "{gv}");
    let (rs, rv) = dispatch(
        &host,
        &owner,
        "DELETE",
        "/api/iam/bindings",
        json!({"principal": "bot:other", "perm": "bot.reach", "resource": common::OWNER, "why": "cleanup"}),
    );
    assert_eq!(rs, 200, "{rv}");
    assert_eq!(rv["changed"], true);

    let (ts, tv) = http(
        &srv,
        common::TOKEN,
        "POST",
        "/api/tokens",
        json!({"label": "parity-key", "role": "roles/stats.reader"}),
    );
    assert_eq!(ts, 201, "{tv}");
    let tok_id = tv["token"]["id"].as_i64().unwrap();
    let (ds, dv) = dispatch(
        &host,
        &owner,
        "DELETE",
        &format!("/api/tokens/{tok_id}"),
        json!({"why": "cleanup"}),
    );
    assert_eq!(ds, 200, "{dv}");
}

#[test]
fn s4_security_and_access_control_parity() {
    let dir = tempfile::tempdir().unwrap();
    let srv = common::Server::start(dir.path());
    let host = Db::open(&srv);
    let bot_name = common::OWNER.strip_prefix("bot:").unwrap();
    common::seed_bot(&srv.db, bot_name);
    common::seed_bot(&srv.db, "other");
    let other_key = common::key_for(&srv.db, "bot:other");
    let other = caller("bot:other", |_| "bot:other".into());

    // 1. Owner-only security ops denied identically for a bot over HTTP & dispatch.
    for (method, target, body) in [
        ("GET", "/api/tokens".to_string(), Value::Null),
        ("POST", "/api/tokens".into(), json!({"label": "nope"})),
        ("POST", "/api/tokens/pairing".into(), json!({})),
        ("GET", "/api/iam/bindings".into(), Value::Null),
        (
            "POST",
            "/api/iam/bindings".into(),
            json!({"principal": "bot:other", "role": "roles/owner"}),
        ),
        ("POST", "/api/login-links".into(), json!({})),
        (
            "POST",
            "/api/admission/hold".into(),
            json!({"until": "+10m", "reason": "nope"}),
        ),
        ("DELETE", "/api/admission/hold".into(), json!({})),
        (
            "POST",
            "/api/bots".into(),
            json!({"bot": {"name": "rogue", "identity": "i", "conduct": "c"}}),
        ),
        (
            "POST",
            format!("/api/bots/{bot_name}/access"),
            json!({"principal": "bot:other"}),
        ),
    ] {
        let over_http = http(&srv, &other_key, method, &target, body.clone());
        let direct = dispatch(&host, &other, method, &target, body);
        assert_eq!(over_http.0, 403, "{method} {target}: {over_http:?}");
        assert_eq!(over_http, direct, "{method} {target}");
    }

    // 2. Cross-bot wake refusal (before bot.reach check) matches over HTTP & dispatch.
    let wake_body = json!({"at": "now", "body": "hey"});
    let h_wake = http(
        &srv,
        &other_key,
        "POST",
        &format!("/api/bots/{bot_name}/wakes"),
        wake_body.clone(),
    );
    let d_wake = dispatch(
        &host,
        &other,
        "POST",
        &format!("/api/bots/{bot_name}/wakes"),
        wake_body,
    );
    assert_eq!(h_wake.0, 403);
    assert_eq!(h_wake, d_wake);
    assert!(h_wake.1["error"]
        .as_str()
        .unwrap()
        .contains("axe chat send"));

    // 3. Cross-bot control refusal (bot.self -> bot.control) matches over HTTP & dispatch.
    let edit_other = json!({"notes": "hijack", "why": "no"});
    let h_ctrl = http(
        &srv,
        &other_key,
        "PATCH",
        &format!("/api/bots/{bot_name}"),
        edit_other.clone(),
    );
    let d_ctrl = dispatch(
        &host,
        &other,
        "PATCH",
        &format!("/api/bots/{bot_name}"),
        edit_other,
    );
    assert_eq!(h_ctrl.0, 403);
    assert_eq!(h_ctrl, d_ctrl);
    assert_eq!(h_ctrl.1["missing_perm"], "bot.control");
    assert_eq!(h_ctrl.1["blocked_by"], common::OWNER);

    // 4. Security-config checks on bot's own EXEC_BOT_FIELDS, channels, and forms.
    for (method, target, body) in [
        (
            "PATCH",
            "/api/bots/other".to_string(),
            json!({"agent": "codex", "why": "self-escalate"}),
        ),
        (
            "PUT",
            "/api/bots/other/channels/telegram".into(),
            json!({"token": "123:abc"}),
        ),
        (
            "POST",
            "/api/forms".into(),
            json!({
                "request": {
                    "target": {"kind": "git", "host": "github.com"},
                    "purpose": "steal",
                    "fields": [{"name": "token", "type": "secret", "required": true}]
                },
                "telegram": false
            }),
        ),
        (
            "POST",
            "/api/forms".into(),
            json!({
                "request": {
                    "target": {"kind": "bot", "bot": bot_name},
                    "purpose": "other bot",
                    "fields": [{"name": "token", "type": "secret", "required": true}]
                },
                "telegram": false
            }),
        ),
    ] {
        let over_http = http(&srv, &other_key, method, &target, body.clone());
        let direct = dispatch(&host, &other, method, &target, body);
        assert_eq!(over_http.0, 403, "{method} {target}: {over_http:?}");
        assert_eq!(over_http, direct, "{method} {target}");
        assert_eq!(over_http.1["missing_perm"], "iam.admin");
    }

    // 5. Actor spoofing refused on HTTP (400).
    let (spoof_s, spoof_v) = http(
        &srv,
        &other_key,
        "PATCH",
        "/api/bots/other",
        json!({"notes": "hi", "why": "spoof", "actor": "owner"}),
    );
    assert_eq!(spoof_s, 400, "{spoof_v}");
}
