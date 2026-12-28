//! Identity and access end to end (store doc
//! harvis/docs/decisions/axe-chat-channel.md §3, phase P1, task 3275): a real
//! server, node and CLI. A run's own token: its actor, no node routes, dead
//! after the run. The boot ops token: login links and what is bound to `ops`. Role-scoped login
//! links and their sessions, API keys and their revocation, no instance
//! token and no self-declared actor (step 9 of
//! harvis/docs/decisions/axe-principal-isolation.md, task 3322), and
//! attribution without auth.
mod common;
use common::{Server, BIN, TOKEN};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn wait(what: &str, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(30);
    while !f() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A request with `bearer` (and a JSON body for writes): its status and body.
fn call(srv: &Server, method: &str, path: &str, bearer: &str, body: Option<Value>) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {bearer}"));
    let r = match body {
        Some(b) => r.send_json(b),
        None => r.call(),
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

/// The CLI with `token` as `AXE_TOKEN` and `actor` as `AXE_ACTOR`.
fn cli_as(srv: &Server, token: &str, actor: Option<&str>, args: &[&str]) -> std::process::Output {
    let mut c = srv.cli(args);
    c.env("AXE_TOKEN", token).env("AXE_RETRY_SECS", "0");
    if let Some(a) = actor {
        c.env("AXE_ACTOR", a);
    }
    c.output().unwrap()
}

fn no_redirects() -> ureq::Agent {
    ureq::AgentBuilder::new().redirects(0).build()
}

/// Opens login link `path`: its session cookie (`name=value`).
fn sign_in(srv: &Server, path: &str) -> String {
    let r = no_redirects()
        .get(&format!("{}{path}", srv.url))
        .call()
        .unwrap();
    assert_eq!(r.status(), 303);
    let set = r.header("set-cookie").unwrap();
    set.split(';').next().unwrap().to_string()
}

fn events(srv: &Server, task: i64) -> Vec<Value> {
    srv.get(&format!("/api/tasks/{task}/events"))
        .as_array()
        .unwrap()
        .clone()
}

/// A task run gets its own `AXE_TOKEN` in place of the node's: it writes
/// only as `agent` (naming the owner is refused), cannot call the node's
/// routes or the IAM ones, and stops working when the run ends.
#[test]
fn a_task_run_token_is_its_own_and_dies_with_the_run() {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("run");
    std::fs::create_dir_all(&out).unwrap();
    let gate = dir.path().join("finish");
    let script = dir.path().join("agent.sh");
    std::fs::write(
        &script,
        format!(
            "printf %s \"$AXE_TOKEN\" > {o}/token.tmp && mv {o}/token.tmp {o}/token\n\
             echo \"file=${{AXE_TOKEN_FILE:-none}}\" > {o}/env\n\
             {bin} task note \"$AXE_TASK\" 'from the run' > {o}/note.out 2>&1\n\
             AXE_ACTOR=owner {bin} task note \"$AXE_TASK\" 'as the owner' > {o}/spoof.out 2>&1\n\
             echo $? > {o}/spoof.code\n\
             while [ ! -e {g} ]; do sleep 0.1; done\n",
            o = out.display(),
            g = gate.display(),
            bin = BIN,
        ),
    )
    .unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={ws:?}
log_dir={logs:?}
poll_seconds=1
[agents.fixture]
harness = "claude-code"
cmd=["sh",{script:?}]
"#,
            ws = dir.path().join("ws").to_str().unwrap(),
            logs = dir.path().join("logs").to_str().unwrap(),
            script = script.to_str().unwrap(),
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "run tokens",
    ]);
    let _node = srv.dispatcher(&[], &[]);
    let token_file = out.join("token");
    wait("the run's token", || token_file.exists());
    wait("the spoofed note", || out.join("spoof.code").exists());
    let token = std::fs::read_to_string(&token_file).unwrap();
    assert!(token.starts_with("axe_r_"), "{token}");
    assert_ne!(token, TOKEN);
    assert_eq!(
        std::fs::read_to_string(out.join("env")).unwrap().trim(),
        "file=none",
        "the node's token file is not passed on"
    );
    // The run's own note is the agent's; the one naming the owner is refused.
    assert_eq!(
        std::fs::read_to_string(out.join("spoof.code"))
            .unwrap()
            .trim(),
        "1"
    );
    let spoof = std::fs::read_to_string(out.join("spoof.out")).unwrap();
    assert!(spoof.contains("does not match"), "{spoof}");
    let notes: Vec<(String, String)> = events(&srv, 1)
        .iter()
        .filter(|e| e["kind"] == "note")
        .map(|e| {
            (
                e["actor"].as_str().unwrap().into(),
                e["body"].as_str().unwrap_or("").into(),
            )
        })
        .collect();
    assert!(
        notes.contains(&("agent".into(), "from the run".into())),
        "{notes:?}"
    );
    assert!(!notes.iter().any(|(_, b)| b == "as the owner"), "{notes:?}");
    // Reads work; the node's and the IAM routes do not.
    assert_eq!(call(&srv, "GET", "/api/tasks", &token, None).0, 200);
    for (m, p) in [
        ("POST", "/api/dispatcher/operation"),
        ("POST", "/api/dispatcher/register"),
        ("POST", "/api/dispatcher/recovery"),
        ("GET", "/api/tokens"),
        ("POST", "/api/tokens"),
    ] {
        let body = (m == "POST").then(|| json!({}));
        let (status, v) = call(&srv, m, p, &token, body);
        assert_eq!(status, 403, "{m} {p}: {v}");
    }
    // The run ends: its token stops working.
    std::fs::write(&gate, "").unwrap();
    wait("the run to finish", || {
        srv.get("/api/runs")[0]["ended_at"].is_string()
    });
    assert_eq!(call(&srv, "GET", "/api/tasks", &token, None).0, 401);
    let listed = srv.get("/api/tokens?kind=run&all=1");
    let t = &listed["tokens"][0];
    assert_eq!(t["principal"], "agent");
    assert_eq!(t["context_id"], "task:1");
    assert!(t["revoked_at"].is_string(), "{listed}");
}

/// The boot ops token (made 0600 beside the database on first start) mints
/// login links and nothing else: every data, bot, node and IAM route is 403.
/// Its mints are audited.
#[test]
fn the_ops_token_only_mints_login_links() {
    use std::os::unix::fs::PermissionsExt as _;
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let path = dir.path().join("ops.token");
    let ops = std::fs::read_to_string(&path).unwrap().trim().to_string();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    srv.ok(&["task", "add", "--owner", common::OWNER, "--title", "t"]);
    for (m, p) in [
        ("GET", "/api/tasks"),
        ("GET", "/api/tasks/1"),
        ("POST", "/api/tasks"),
        ("GET", "/api/bots"),
        ("POST", "/api/bots/cos/wakes"),
        ("GET", "/api/docs"),
        ("GET", "/api/blobs"),
        ("GET", "/api/tokens"),
        ("POST", "/api/tokens"),
        ("DELETE", "/api/tokens/1"),
        ("POST", "/api/dispatcher/operation"),
        ("GET", "/api/runs"),
        ("POST", "/api/backup"),
        ("GET", "/api/stats/cost"),
        ("POST", "/api/session"),
    ] {
        let body = (m != "GET").then(|| json!({}));
        let (status, v) = call(&srv, m, p, &ops, body);
        assert_eq!(status, 403, "{m} {p}: {v}");
    }
    assert_eq!(call(&srv, "GET", "/api/version", &ops, None).0, 200);
    let (status, v) = call(&srv, "POST", "/api/login-links", &ops, Some(json!({})));
    assert_eq!(status, 201, "{v}");
    // The ops CLI works the same (`axe web login-link` with AXE_TOKEN).
    let out = cli_as(&srv, &ops, None, &["web", "login-link"]);
    assert!(out.status.success(), "{out:?}");
    // The owner sees the mints in the audit log.
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let by_ops: i64 = c
        .query_row(
            "SELECT count(*) FROM iam_events WHERE kind='login_mint' AND actor='ops'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(by_ops, 2);
}

/// A permission bound to `ops` applies to the boot ops token (task 3490):
/// with `axe iam grant ops --perm node.manage` it enrolls and removes a node
/// (an orchestrator such as axe-cloud's provisioner needs nothing else),
/// and every permission not bound to it stays 403: data, IAM, backups.
#[test]
fn the_ops_token_uses_permissions_bound_to_ops() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let ops = std::fs::read_to_string(dir.path().join("ops.token"))
        .unwrap()
        .trim()
        .to_string();
    let enroll = || call(&srv, "POST", "/api/nodes", &ops, Some(json!({"name": "a"})));
    let (s, v) = enroll();
    assert_eq!(s, 403, "{v}");
    assert_eq!(v["missing_perm"], "node.manage", "{v}");
    srv.ok(&[
        "iam",
        "grant",
        "ops",
        "--perm",
        "node.manage",
        "--why",
        "orchestrator",
    ]);
    let (s, v) = enroll();
    assert_eq!(s, 201, "{v}");
    let (s, v) = call(
        &srv,
        "DELETE",
        "/api/nodes/a",
        &ops,
        Some(json!({"force": true})),
    );
    assert!((200..300).contains(&s), "{s} {v}");
    // Unbound permissions stay refused.
    for (m, p, body) in [
        ("GET", "/api/tasks", None),
        ("POST", "/api/tasks", Some(json!({}))),
        ("GET", "/api/tokens", None),
        ("POST", "/api/tokens", Some(json!({"principal": "owner"}))),
        (
            "POST",
            "/api/iam/bindings",
            Some(json!({"principal": "ops", "perm": "iam.admin", "resource": "*"})),
        ),
        ("POST", "/api/backup", Some(json!({}))),
    ] {
        let (status, v) = call(&srv, m, p, &ops, body);
        assert_eq!(status, 403, "{m} {p}: {v}");
    }
    // Login links still work; without the binding node.manage is gone again.
    assert_eq!(
        call(&srv, "POST", "/api/login-links", &ops, Some(json!({}))).0,
        201
    );
    srv.ok(&[
        "iam",
        "revoke",
        "ops",
        "--perm",
        "node.manage",
        "--why",
        "done",
    ]);
    assert_eq!(enroll().0, 403);
}

/// A login link may carry a narrower role: its session gets only that
/// role's routes. A default link's session is the owner's, sees the API
/// keys and sessions, and revoking a session signs that browser out.
#[test]
fn role_scoped_links_and_revocable_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["task", "add", "--owner", common::OWNER, "--title", "t"]);
    let mint = |role: Option<&str>| -> String {
        let (s, v) = call(
            &srv,
            "POST",
            "/api/login-links",
            TOKEN,
            Some(json!({"role": role})),
        );
        assert_eq!(s, 201, "{v}");
        v["path"].as_str().unwrap().to_string()
    };
    let get = |path: &str, cookie: &str| -> u16 {
        match ureq::get(&format!("{}{path}", srv.url))
            .set("Cookie", cookie)
            .call()
        {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        }
    };
    let (s, v) = call(
        &srv,
        "POST",
        "/api/login-links",
        TOKEN,
        Some(json!({"role": "roles/nope"})),
    );
    assert_eq!(s, 400, "{v}");
    let narrow = sign_in(&srv, &mint(Some("roles/ops.login_minter")));
    assert_eq!(get("/api/tasks", &narrow), 403);
    assert_eq!(get("/api/tokens", &narrow), 403);
    let session: Value = ureq::get(&format!("{}/api/session", srv.url))
        .set("Cookie", &narrow)
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(session["role"], "roles/ops.login_minter", "{session}");
    let owner = sign_in(&srv, &mint(None));
    assert_eq!(get("/api/tasks", &owner), 200);
    let listed: Value = ureq::get(&format!("{}/api/tokens", srv.url))
        .set("Cookie", &owner)
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    let sessions: Vec<&Value> = listed["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["kind"] == "session")
        .collect();
    assert_eq!(sessions.len(), 2, "{listed}");
    let mine = listed["current"].as_i64().unwrap();
    // The owner's page mints a key (same origin) and revokes the narrow session.
    let host = srv.url.trim_start_matches("http://").to_string();
    let created: Value = ureq::post(&format!("{}/api/tokens", srv.url))
        .set("Cookie", &owner)
        .set("Origin", &srv.url)
        .set("Host", &host)
        .send_json(json!({"label": "laptop"}))
        .unwrap()
        .into_json()
        .unwrap();
    let secret = created["secret"].as_str().unwrap().to_string();
    assert!(secret.starts_with("axe_k_"));
    assert_eq!(call(&srv, "GET", "/api/tasks", &secret, None).0, 200);
    let other = sessions
        .iter()
        .find(|t| t["id"].as_i64() != Some(mine))
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let revoked = ureq::delete(&format!("{}/api/tokens/{other}", srv.url))
        .set("Cookie", &owner)
        .set("Origin", &srv.url)
        .call()
        .unwrap();
    assert_eq!(revoked.status(), 200);
    assert_eq!(
        get("/api/version", &narrow),
        401,
        "a revoked session is out"
    );
    // Signing out revokes the session itself.
    let end = ureq::post(&format!("{}/api/session-end", srv.url))
        .set("Cookie", &owner)
        .call()
        .unwrap();
    assert_eq!(end.status(), 200);
    assert_eq!(get("/api/tasks", &owner), 401);
    // A narrow session never mints keys, even from the portal.
    let narrow2 = sign_in(&srv, &mint(Some("roles/bot.default")));
    let refused = ureq::post(&format!("{}/api/tokens", srv.url))
        .set("Cookie", &narrow2)
        .set("Origin", &srv.url)
        .send_json(json!({"label": "x"}));
    assert!(
        matches!(refused, Err(ureq::Error::Status(403, _))),
        "{refused:?}"
    );
}

/// A GET records its token's last use, also when the use falls due only
/// inside the handler: a session is looked up by the gate and again by the
/// handler, which runs on a read-only connection. A trigger ages the gate's
/// record by `TOUCH_SECS`, as if that time passed between the two.
#[test]
fn a_read_records_its_tokens_last_use() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (s, link) = call(&srv, "POST", "/api/login-links", TOKEN, Some(json!({})));
    assert_eq!(s, 201, "{link}");
    let cookie = sign_in(&srv, link["path"].as_str().unwrap());
    let (_, session) = cookie.split_once('=').unwrap();
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c.execute_batch(&format!(
        "CREATE TRIGGER aged AFTER UPDATE OF last_used_at ON tokens WHEN OLD.last_used_at=1
         BEGIN UPDATE tokens SET last_used_at=NEW.last_used_at-{} WHERE id=NEW.id; END;",
        axe::iam::TOUCH_SECS
    ))
    .unwrap();
    let last_use = |secret: &str| {
        let now = axe::remote::epoch();
        let t = axe::iam::resolve(&c, secret, now).unwrap().unwrap();
        (t.id, t.last_used_at)
    };
    let (id, _) = last_use(session);
    c.execute("UPDATE tokens SET last_used_at=1 WHERE id=?1", [id])
        .unwrap();
    let before = axe::remote::epoch();
    let r = ureq::get(&format!("{}/api/tasks", srv.url))
        .set("Cookie", &cookie)
        .call()
        .unwrap();
    assert_eq!(r.status(), 200);
    let used = last_use(session).1;
    let log = srv.wait_stop();
    assert!(used.is_some_and(|at| at >= before), "{used:?} < {before}");
    assert!(!log.contains("last use:"), "{log}");
}

/// §5 test 8 of store doc harvis/docs/decisions/axe-principal-isolation.md
/// (step 9, task 3322): the legacy instance token and an open server are
/// refused. A server given a token file (`AXE_TOKEN_FILE`, as the old
/// image set) ignores it and says so: that secret is no credential, and
/// with no credential nothing but the probes is open, on loopback too.
#[test]
fn the_legacy_token_and_an_open_server_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(&cfg, "").unwrap();
    let legacy = "legacy-instance-token-0123456789abcdef";
    let srv = Server::start_with(dir.path(), &cfg, Some(legacy), &[], &[]);
    assert_eq!(srv.token().as_deref(), Some(legacy));
    let none = |m: &str, p: &str| -> u16 {
        let r = ureq::request(m, &format!("{}{p}", srv.url));
        let r = match m {
            "GET" => r.call(),
            _ => r.send_json(json!({"title": "anon"})),
        };
        match r {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        }
    };
    for (m, p) in [
        ("GET", "/api/tasks"),
        ("POST", "/api/tasks"),
        ("GET", "/api/tokens"),
        ("POST", "/api/login-links"),
        ("POST", "/api/dispatcher/register"),
    ] {
        let body = (m != "GET").then(|| json!({"title": "legacy", "actor": "bot:cos"}));
        let (status, v) = call(&srv, m, p, legacy, body);
        assert_eq!(status, 401, "legacy token, {m} {p}: {v}");
        assert_eq!(none(m, p), 401, "no credential, {m} {p}");
    }
    // The CLI with the old token file says what to use instead.
    let out = srv.run(&["task", "list"]);
    assert!(!out.status.success(), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("API key"),
        "{out:?}"
    );
    // The probes stay open; a signed-out browser gets the sign-in page.
    assert_eq!(none("GET", "/healthz"), 200);
    let form =
        ureq::post(&format!("{}/login", srv.url)).send_form(&[("token", legacy), ("next", "/")]);
    assert!(
        matches!(form, Err(ureq::Error::Status(401, _))),
        "the legacy token signs no browser in: {form:?}"
    );
    // A real key works, and nothing was written as the legacy token.
    common::seed_keys(&srv.db, Some(TOKEN));
    let out = cli_as(
        &srv,
        TOKEN,
        None,
        &["task", "add", "--owner", common::OWNER, "--title", "by key"],
    );
    assert!(out.status.success(), "{out:?}");
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let tasks: i64 = c
        .query_row("SELECT count(*) FROM tasks", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tasks, 1);
    drop(c);
    let out = srv.wait_stop();
    assert!(
        out.contains("AXE_TOKEN_FILE is ignored"),
        "the server says the token file is ignored: {out}"
    );
}

/// §5 test 9: a body `actor` is always ignored on authenticated requests:
/// the recorded actor is the credential's principal. An owner API key
/// writes as the owner (`human`/`owner`) and naming anyone else is refused
/// (400), so is a node key naming the owner; the ops token's actor is
/// always `ops`. A revoked key is out.
#[test]
fn a_body_actor_never_chooses_the_recorded_actor() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let out = srv.run(&["token", "create", "--label", "laptop", "--json"]);
    assert!(out.status.success(), "{out:?}");
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    let key = v["secret"].as_str().unwrap().to_string();
    let id = v["token"]["id"].as_i64().unwrap();
    assert!(cli_as(
        &srv,
        &key,
        None,
        &["task", "add", "--owner", common::OWNER, "--title", "by key"]
    )
    .status
    .success());
    assert!(
        cli_as(&srv, &key, Some("owner"), &["task", "note", "1", "ok"])
            .status
            .success()
    );
    let node = srv.node_key();
    for (bearer, actor) in [
        (key.as_str(), "bot:cos"),
        (key.as_str(), "dispatcher"),
        (TOKEN, "bot:cos"),
        (node, "human"),
        (node, "bot:cos"),
    ] {
        let (s, v) = call(
            &srv,
            "POST",
            "/api/tasks/1/notes",
            bearer,
            Some(json!({"body": "spoof", "actor": actor})),
        );
        assert!(matches!(s, 400 | 403), "{actor}: {s} {v}");
    }
    let spoof = cli_as(
        &srv,
        &key,
        Some("bot:cos"),
        &["task", "note", "1", "as cos"],
    );
    assert!(!spoof.status.success());
    assert!(
        String::from_utf8_lossy(&spoof.stderr).contains("does not match"),
        "{spoof:?}"
    );
    let actors: Vec<String> = events(&srv, 1)
        .iter()
        .map(|e| e["actor"].as_str().unwrap().to_string())
        .collect();
    assert!(
        actors.iter().all(|a| a == "human" || a == "owner"),
        "only the owner's own actors: {actors:?}"
    );
    // The ops token: whatever the body says, `ops` is recorded.
    let ops = std::fs::read_to_string(dir.path().join("ops.token"))
        .unwrap()
        .trim()
        .to_string();
    let (s, v) = call(
        &srv,
        "POST",
        "/api/login-links",
        &ops,
        Some(json!({"actor": "human"})),
    );
    assert_eq!(s, 201, "{v}");
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let minted_by: Vec<String> = c
        .prepare("SELECT actor FROM iam_events WHERE kind='login_mint'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(minted_by, ["ops"]);
    let list = srv.ok(&["token", "list"]);
    assert!(
        list.contains("laptop") && list.contains("api_key"),
        "{list}"
    );
    srv.ok(&["token", "revoke", &id.to_string(), "--why", "lost"]);
    let out = cli_as(&srv, &key, None, &["task", "list"]);
    assert!(!out.status.success(), "{out:?}");
    assert!(!srv.ok(&["token", "list"]).contains("laptop"));
    assert!(srv.ok(&["token", "list", "--all"]).contains("revoked"));
}

/// The owner's first credential on a fresh server (no instance token): the
/// ops token mints a login link, its session creates an owner API key from
/// the portal (as `scripts/owner_key.py` does), and that key is the owner.
#[test]
fn the_ops_token_bootstraps_the_first_owner_key() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(&cfg, "").unwrap();
    let srv = Server::start_with(dir.path(), &cfg, None, &[], &[]);
    let ops = std::fs::read_to_string(dir.path().join("ops.token"))
        .unwrap()
        .trim()
        .to_string();
    let out = cli_as(&srv, &ops, None, &["web", "login-link", "--json"]);
    assert!(out.status.success(), "{out:?}");
    let link: Value = serde_json::from_slice(&out.stdout).unwrap();
    let cookie = sign_in(&srv, link["path"].as_str().unwrap());
    let created: Value = ureq::post(&format!("{}/api/tokens", srv.url))
        .set("Cookie", &cookie)
        .set("Origin", &srv.url)
        .send_json(json!({"label": "first"}))
        .unwrap()
        .into_json()
        .unwrap();
    let key = created["secret"].as_str().unwrap();
    assert_eq!(created["token"]["principal"], "owner", "{created}");
    let out = cli_as(
        &srv,
        key,
        None,
        &["task", "add", "--owner", common::OWNER, "--title", "first"],
    );
    assert!(out.status.success(), "{out:?}");
    let (s, ev) = call(&srv, "GET", "/api/tasks/1/events", key, None);
    assert_eq!(s, 200, "{ev}");
    assert_eq!(ev[0]["actor"], "human", "{ev}");
    // The same, scripted (the release smoke checks).
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/owner_key.py");
    let out = std::process::Command::new("python3")
        .arg(&script)
        .arg(&srv.url)
        .arg(dir.path().join("ops.token"))
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let scripted = String::from_utf8(out.stdout).unwrap().trim().to_string();
    assert!(axe::iam::looks_like_token(&scripted), "{scripted}");
    assert_eq!(call(&srv, "GET", "/api/tokens", &scripted, None).0, 200);
}

/// With no auth (`--no-auth`), a bot run's token still names the bot: a
/// write that names no actor is the bot's, and one naming the owner is
/// refused.
#[test]
fn no_auth_still_attributes_bot_runs() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(&cfg, "").unwrap();
    let srv = Server::start_with(dir.path(), &cfg, None, &["--no-auth"], &[]);
    // A live bot run, as the node's claim leaves it.
    let c = axe::db::open(&srv.db).unwrap();
    c.execute_batch(
        "INSERT INTO bots(name, state, created_at, updated_at, node)
          VALUES('cos','active','2026-12-11T00:00:00Z','2026-12-11T00:00:00Z','node:default');
         INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
          VALUES(1,'x','fresh','c','d','g','2026-12-11T00:00:00Z');",
    )
    .unwrap();
    let token = axe::iam::mint_run(&c, 1, None, axe::remote::epoch()).unwrap();
    let (s, v) = call(
        &srv,
        "POST",
        "/api/tasks",
        &token,
        Some(json!({"title": "from cos"})),
    );
    assert_eq!(s, 201, "{v}");
    let id = v["id"].as_i64().unwrap();
    assert_eq!(v["task"]["owner"], "bot:cos");
    let created = &events(&srv, id)[0];
    assert_eq!(created["actor"], "bot:cos", "{created}");
    let (s, _) = call(
        &srv,
        "POST",
        &format!("/api/tasks/{id}/notes"),
        &token,
        Some(json!({"body": "x", "actor": "owner"})),
    );
    assert_eq!(s, 400);
    // No token at all: as before, the request's own actor.
    let (s, _) = call(
        &srv,
        "POST",
        &format!("/api/tasks/{id}/notes"),
        "",
        Some(json!({"body": "y", "actor": "bot:cos"})),
    );
    assert_eq!(s, 201);
}

/// Redeems pairing code `code` with no credential: status and body.
fn redeem(srv: &Server, code: &str) -> (u16, Value, Option<String>) {
    let r = ureq::post(&format!("{}/api/tokens/pairing/redeem", srv.url))
        .send_json(json!({"code": code, "label": "Axe Desktop (test mac)"}));
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null), None),
        Err(ureq::Error::Status(c, r)) => {
            let retry = r.header("retry-after").map(str::to_string);
            (c, r.into_json().unwrap_or(Value::Null), retry)
        }
        Err(e) => panic!("redeem: {e}"),
    }
}

/// Connect Axe Desktop (task 3715): the owner mints a 10-minute,
/// single-use pairing code (`axe token pair`, or the owner's portal
/// session); anyone holding it trades it once, with no credential, for an
/// API key of the owner, as `axe token create` mints one. A used, expired
/// or unknown code gets the same refusal; nobody but the owner mints one;
/// failed redeems are rate-limited; mint and redeem are audited.
#[test]
fn a_pairing_code_trades_once_for_an_owner_key() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let out = cli_as(&srv, TOKEN, None, &["token", "pair", "--json"]);
    assert!(out.status.success(), "{out:?}");
    let minted: Value = serde_json::from_slice(&out.stdout).unwrap();
    let code = minted["code"].as_str().unwrap().to_string();
    assert!(code.starts_with("axe_p_"), "{minted}");
    let link = minted["link"].as_str().unwrap();
    assert!(
        link.starts_with("axe-desktop://connect?server=")
            && link.ends_with(&format!("&pair={code}")),
        "{link}"
    );
    assert!(minted["expires_at"].is_string(), "{minted}");
    // The code is no bearer.
    assert_eq!(call(&srv, "GET", "/api/tasks", &code, None).0, 401);
    let (s, v, _) = redeem(&srv, &code);
    assert_eq!(s, 201, "{v}");
    let key = v["secret"].as_str().unwrap().to_string();
    assert!(key.starts_with("axe_k_"));
    assert_eq!(v["token"]["principal"], "owner", "{v}");
    assert_eq!(v["token"]["kind"], "api_key", "{v}");
    assert_eq!(v["token"]["label"], "Axe Desktop (test mac)", "{v}");
    assert!(v["token"]["role_override"].is_null(), "{v}");
    assert_eq!(call(&srv, "GET", "/api/tasks", &key, None).0, 200);
    // Once: a reuse, an unknown and an expired code read the same.
    let refused = |c: &str| {
        let (s, v, _) = redeem(&srv, c);
        assert_eq!(
            (s, v["error"].as_str()),
            (400, Some("invalid pairing code")),
            "{c}: {v}"
        );
    };
    refused(&code);
    refused("axe_p_not-a-real-code-0123456789abcdefghijklmnopq");
    let (s, late) = call(&srv, "POST", "/api/tokens/pairing", TOKEN, Some(json!({})));
    assert_eq!(s, 201, "{late}");
    rusqlite::Connection::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE tokens SET expires_at = expires_at - 601 WHERE id = ?1",
            [late["id"].as_i64().unwrap()],
        )
        .unwrap();
    refused(late["code"].as_str().unwrap());
    // The owner's portal session mints one too.
    let (_, l) = call(&srv, "POST", "/api/login-links", TOKEN, Some(json!({})));
    let owner = sign_in(&srv, l["path"].as_str().unwrap());
    let host = srv.url.trim_start_matches("http://").to_string();
    let r = ureq::post(&format!("{}/api/tokens/pairing", srv.url))
        .set("Cookie", &owner)
        .set("Origin", &srv.url)
        .set("Host", &host)
        .send_json(json!({}))
        .unwrap();
    assert_eq!(r.status(), 201);
    let fresh = r.into_json::<Value>().unwrap()["code"]
        .as_str()
        .unwrap()
        .to_string();
    // Nobody else mints one: a bot, a task run, the ops token.
    let ops = std::fs::read_to_string(dir.path().join("ops.token"))
        .unwrap()
        .trim()
        .to_string();
    for who in [
        common::key_for(&srv.db, "bot:cos"),
        common::key_for(&srv.db, "agent"),
        ops,
    ] {
        let (s, v) = call(&srv, "POST", "/api/tokens/pairing", &who, Some(json!({})));
        assert_eq!(s, 403, "{v}");
    }
    let out = cli_as(
        &srv,
        &common::key_for(&srv.db, "bot:cos"),
        None,
        &["token", "pair"],
    );
    assert!(!out.status.success(), "{out:?}");
    // Failed redeems are limited server-wide: 3 so far, 7 more, and then
    // every other failure is told to wait. A valid code still works.
    for i in 0..7 {
        refused(&format!("guess-{i}"));
    }
    for i in 0..20 {
        let (s, v, retry) = redeem(&srv, &format!("axe_p_{i:043}"));
        assert_eq!(s, 429, "{v}");
        assert!(retry.is_some_and(|r| r.parse::<i64>().unwrap() > 0), "{v}");
    }
    let (s, v, _) = redeem(&srv, &fresh);
    assert_eq!(s, 201, "{v}");
    assert_eq!(redeem(&srv, &fresh).0, 429, "used");
    // Audited: who minted, each redeem and each refusal.
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let count = |kind: &str| -> i64 {
        c.query_row(
            "SELECT count(*) FROM iam_events WHERE kind=?1",
            [kind],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(count("pair_mint"), 3);
    assert_eq!(count("pair_redeem"), 2);
    // Refusals past the limit leave no row.
    assert_eq!(count("pair_refuse"), 10);
    // Codes are not in the key list; they are by kind.
    let (_, listed) = call(&srv, "GET", "/api/tokens", TOKEN, None);
    assert!(
        listed["tokens"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["kind"] != "pairing"),
        "{listed}"
    );
}
