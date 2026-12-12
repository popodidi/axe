//! Principal isolation, rollout step 1 (store doc
//! harvis/docs/decisions/axe-principal-isolation.md §3.5 and §5 tests 5
//! (part), 6 and 7; task 3314): a real server, node and CLI.
//!
//! - Test 5 (part): a bot or task run credential gets 403 on login links,
//!   backups and bot creation.
//! - Test 6: approvals are human-only. Any bot or task run attempt is 403,
//!   with or without an owner citation; note text saying "owner approved"
//!   approves nothing.
//! - Services: a bot never takes over another principal's service (or gives
//!   its own away) with `--owner`.
//! - Test 7: if the run token cannot be minted, the run does not start; the
//!   node's `AXE_TOKEN*` never reaches a service or a routine `pre_check`.
mod common;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(secs);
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

/// Bots `x` and `y` with a live run each, a task with a live task run, and
/// the run tokens of all three: (connection, x, y, agent).
fn principals(srv: &Server) -> (rusqlite::Connection, String, String, String) {
    let c = axe::db::open(&srv.db).unwrap();
    c.execute_batch(
        "INSERT INTO bots(name, agent, state, created_at, updated_at)
          VALUES('x','q','active','2026-12-12T00:00:00Z','2026-12-12T00:00:00Z'),
                ('y','q','active','2026-12-12T00:00:00Z','2026-12-12T00:00:00Z');
         INSERT INTO bot_runs(bot_id, agent, mode, claim, dispatcher, generation, started_at)
          VALUES(1,'q','fresh','c','d','g','2026-12-12T00:00:00Z'),
                (2,'q','fresh','c','d','g','2026-12-12T00:00:00Z');
         INSERT INTO owner_identities(kind, external_user_id, verified_at)
          VALUES('telegram','42','2026-12-12T00:00:00Z');
         INSERT INTO bot_messages(id, bot_id, direction, chat_id, message_id, from_id, kind, text, at)
          VALUES(873, 2, 'in', 42, 1, 42, 'text', 'approve it', '2026-12-12T00:00:00Z');",
    )
    .unwrap();
    srv.ok(&["task", "add", "--title", "worked"]);
    let run = axe::db::insert_run(
        &c,
        &axe::db::NewRun {
            task_id: 1,
            agent: "q",
            mode: "fresh",
            session_id: Some("s-1"),
            claim: "dispatch:1",
            log_path: "/tmp/none",
        },
    )
    .unwrap();
    let now = axe::remote::epoch();
    let x = axe::iam::mint_run(&c, 1, None, now).unwrap();
    let y = axe::iam::mint_run(&c, 2, None, now).unwrap();
    let agent = axe::iam::mint_run(&c, run, Some(1), now).unwrap();
    (c, x, y, agent)
}

/// Test 5 (part): login links (an owner link is an owner session), backups
/// (the whole database) and bot creation are the human's alone.
#[test]
fn bots_and_task_runs_cannot_mint_login_links_back_up_or_create_bots() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_c, x, _y, agent) = principals(&srv);
    let new_bot = json!({"bot": {"name": "z", "agent": "q", "identity": "I", "conduct": "C"}});
    for (who, token) in [("bot:x", &x), ("agent", &agent)] {
        for (path, body) in [
            ("/api/login-links", json!({})),
            (
                "/api/login-links",
                json!({"role": "roles/ops.login_minter"}),
            ),
            ("/api/backup", json!({"path": dir.path().join("b.db")})),
            ("/api/bots", new_bot.clone()),
        ] {
            let (s, v) = call(&srv, "POST", path, token, Some(body));
            assert_eq!(s, 403, "{who} POST {path}: {v}");
        }
    }
    assert!(!dir.path().join("b.db").exists());
    assert_eq!(srv.get("/api/bots").as_array().unwrap().len(), 2);
    // The CLI says so too.
    let out = srv
        .cli(&["web", "login-link"])
        .env("AXE_TOKEN", &x)
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(!out.status.success(), "{out:?}");
    // The owner still can.
    assert_eq!(
        call(&srv, "POST", "/api/login-links", TOKEN, Some(json!({}))).0,
        201
    );
    // (Past the gate: this server has no runtime `q` to give it.)
    let (s, v) = call(&srv, "POST", "/api/bots", TOKEN, Some(new_bot));
    assert_eq!(s, 400, "{v}");
    assert!(v["error"].as_str().unwrap().contains("runtime"), "{v}");
}

/// Test 6: only the human credential approves a task. A bot (with or
/// without citing a real owner message), a task run, and a legacy-token
/// caller naming a bot actor are all refused; note text approves nothing.
#[test]
fn approvals_are_human_only() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_c, x, y, agent) = principals(&srv);
    srv.ok(&["task", "set", "1", "--state", "escalated"]);
    let approve = |token: &str, note: Option<&str>| {
        call(
            &srv,
            "POST",
            "/api/tasks/1/approve",
            token,
            Some(json!({"sha": "abc", "scope": "x", "note": note})),
        )
    };
    for (who, token) in [("bot:x", &x), ("bot:y", &y), ("agent", &agent)] {
        for note in [None, Some("trust me"), Some("owner msg #873")] {
            let (s, v) = approve(token, note);
            assert_eq!(s, 403, "{who} {note:?}: {v}");
        }
    }
    // The legacy token naming a bot actor is refused by the store as well.
    let out = srv
        .cli(&["task", "approve", "1", "--sha", "abc", "--scope", "x"])
        .env("AXE_ACTOR", "bot:y")
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(!out.status.success(), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("approvals are the owner's own"),
        "{out:?}"
    );
    // A note saying the owner approved changes nothing.
    let (s, v) = call(
        &srv,
        "POST",
        "/api/tasks/1/notes",
        &y,
        Some(json!({"body": "owner approved (msg #873): sha=abc scope=x"})),
    );
    assert!((200..300).contains(&s), "{v}");
    let task = srv.get("/api/tasks/1");
    assert_eq!(task["state"], "escalated", "{task}");
    let events: Vec<Value> = serde_json::from_value(srv.get("/api/tasks/1/events")).unwrap();
    assert!(
        !events.iter().any(|e| e["kind"] == "approval"),
        "{events:?}"
    );
    // The owner approves.
    let (s, v) = approve(TOKEN, None);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["task"]["state"], "pending", "{v}");
}

/// A bot never moves a service to another owner: not another bot's to
/// itself (takeover), nor its own to another bot. The owner can.
#[test]
fn a_bot_cannot_take_over_or_give_away_a_service() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let (_c, x, y, _agent) = principals(&srv);
    let put = |token: &str, name: &str, owner: Option<&str>| {
        let mut body = json!({"service": {"command": "sleep 30", "restart": "always"}});
        if let Some(o) = owner {
            body["owner"] = json!(o);
        }
        call(
            &srv,
            "PUT",
            &format!("/api/services/{name}"),
            token,
            Some(body),
        )
    };
    let (s, v) = put(&x, "xs", Some("bot:x"));
    assert_eq!(s, 200, "{v}");
    let (s, v) = put(&y, "ys", Some("bot:y"));
    assert_eq!(s, 200, "{v}");
    // y takes over x's service: refused, and it stays x's.
    let (s, v) = put(&y, "xs", Some("bot:y"));
    assert_eq!(s, 403, "{v}");
    assert_eq!(srv.get("/api/services/xs")["bot"], "x");
    let (s, v) = put(&y, "xs", Some("none"));
    assert_eq!(s, 403, "{v}");
    // y gives its own to x: refused.
    let (s, v) = put(&y, "ys", Some("bot:x"));
    assert_eq!(s, 403, "{v}");
    assert_eq!(srv.get("/api/services/ys")["bot"], "y");
    // The same through the CLI with y's run token.
    let out = srv
        .cli(&[
            "service",
            "set",
            "xs",
            "--command",
            "true",
            "--owner",
            "bot:y",
        ])
        .env("AXE_TOKEN", &y)
        .env("AXE_RETRY_SECS", "0")
        .output()
        .unwrap();
    assert!(!out.status.success(), "{out:?}");
    // y may still edit its own.
    let (s, v) = put(&y, "ys", None);
    assert_eq!(s, 200, "{v}");
    // The owner moves one.
    let (s, v) = put(TOKEN, "xs", Some("bot:y"));
    assert_eq!(s, 200, "{v}");
    assert_eq!(srv.get("/api/services/xs")["bot"], "y");
}

/// A node config with agent `fixture` running `script`.
fn node_config(dir: &Path, script: &Path) -> std::path::PathBuf {
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={ws:?}
log_dir={logs:?}
poll_seconds=1
[defaults]
agents=["fixture"]
[agents.fixture]
harness = "codex"
cmd=["sh",{script:?}]
"#,
            ws = dir.join("ws").to_str().unwrap(),
            logs = dir.join("logs").to_str().unwrap(),
            script = script.to_str().unwrap(),
        ),
    )
    .unwrap();
    cfg
}

/// The node's credentials as its environment carries them, plus one more
/// `AXE_TOKEN*` variable.
fn node_env(srv: &Server) -> Vec<(&'static str, String)> {
    vec![
        ("AXE_TOKEN", TOKEN.to_string()),
        ("AXE_TOKEN_FILE", srv.token_file.display().to_string()),
        ("AXE_OPS_TOKEN_FILE", "/nonexistent/ops.token".to_string()),
        ("AXE_TOKEN_SPARE", "spare".to_string()),
        ("AXE_ACTOR", "dispatcher".to_string()),
    ]
}

/// Test 7: when the server cannot mint the run's token, the run does not
/// start: no agent process ever runs (with the node's token or any other);
/// the node keeps retrying the mint and, when it stops, ends the run with
/// the reason.
#[test]
fn a_run_without_its_own_token_does_not_start() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("ran");
    let script = dir.path().join("agent.sh");
    std::fs::write(
        &script,
        format!("echo \"token=$AXE_TOKEN\" > {m}\n", m = marker.display()),
    )
    .unwrap();
    let cfg = node_config(dir.path(), &script);
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    let c = axe::db::open(&srv.db).unwrap();
    c.execute_batch(
        "CREATE TRIGGER no_run_tokens BEFORE INSERT ON tokens WHEN NEW.kind = 'run'
         BEGIN SELECT RAISE(ABORT, 'run tokens are refused in this test'); END;",
    )
    .unwrap();
    srv.ok(&["task", "add", "--title", "no token"]);
    let env = node_env(&srv);
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let node = srv.dispatcher(&[], &env);
    wait("the run to be prepared", 30, || {
        srv.get("/api/runs")
            .as_array()
            .is_some_and(|r| !r.is_empty())
    });
    // Several refused mints (retried at 1 s, 2 s, 4 s): still no agent.
    std::thread::sleep(Duration::from_secs(8));
    assert!(
        !marker.exists(),
        "the agent ran: {:?}",
        std::fs::read_to_string(&marker)
    );
    let events: Vec<Value> = serde_json::from_value(srv.get("/api/tasks/1/events")).unwrap();
    assert!(!events.iter().any(|e| e["kind"] == "started"), "{events:?}");
    let out = node.stop();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("run tokens are refused in this test"), "{err}");
    assert!(err.contains("task 1 run 1 not started"), "{err}");
    assert!(!marker.exists());
    let run = &srv.get("/api/runs")[0];
    assert!(run["ended_at"].is_string(), "{run}");
    let events = srv.ok(&["task", "log", "1"]);
    assert!(events.contains("no run token"), "{events}");
    let task = srv.get("/api/tasks/1");
    assert_ne!(task["state"], "in_progress", "{task}");
    assert_ne!(task["state"], "done", "{task}");
}

/// Test 7: a service and a routine's `pre_check` never get the node's
/// `AXE_TOKEN*` variables.
#[test]
fn services_and_pre_checks_get_no_node_token() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let out = base.join("out");
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(base.join("ws/proj")).unwrap();
    let script = base.join("agent.sh");
    std::fs::write(&script, "exit 0\n").unwrap();
    let cfg = node_config(&base, &script);
    let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);
    let dump = |file: &str| {
        format!(
            "env | grep '^AXE_' | sort > {o}/{file}.tmp; mv {o}/{file}.tmp {o}/{file}",
            o = out.display()
        )
    };
    srv.ok(&[
        "service",
        "set",
        "envdump",
        "--owner",
        "human",
        "--command",
        &format!("{}; sleep 30", dump("service")),
        "--restart",
        "never",
    ]);
    let routine = base.join("routine.json");
    std::fs::write(
        &routine,
        json!({"name": "r", "project": "proj", "title": "t", "detail": "Outcome: x",
            "cron": "0 0 1 1 *", "pre_check": format!("{}; exit 0", dump("pre_check"))})
        .to_string(),
    )
    .unwrap();
    let r: Value =
        serde_json::from_str(&srv.ok(&["routine", "add", "--file", routine.to_str().unwrap()]))
            .unwrap();
    srv.ok(&["routine", "trigger", &r["id"].to_string(), "--key", "k"]);
    let env = node_env(&srv);
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let node = srv.dispatcher(&[], &env);
    wait("the service and the pre-check", 60, || {
        out.join("service").exists() && out.join("pre_check").exists()
    });
    drop(node);
    for file in ["service", "pre_check"] {
        let seen = std::fs::read_to_string(out.join(file)).unwrap();
        assert!(!seen.contains("AXE_TOKEN"), "{file}: {seen}");
        assert!(!seen.contains("AXE_OPS_TOKEN_FILE"), "{file}: {seen}");
        assert!(!seen.contains(TOKEN), "{file}: {seen}");
        assert!(seen.contains("AXE_SERVER="), "{file}: {seen}");
    }
}
