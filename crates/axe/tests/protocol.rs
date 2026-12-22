//! The node and CLI protocol level (design: node/server skew, 1.2-1.3): the
//! server publishes its build and levels, the node sends its own on
//! `register`, and a client below `min_protocol` gets HTTP 426
//! `upgrade_required` for work but keeps its liveness operations.
mod common;

use axe::version::{self, PROTOCOL, PROTOCOL_HEADER};
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// `(status, body)` of a request with the token and, when given, a level.
fn send(srv: &Server, method: &str, path: &str, level: Option<&str>, body: Value) -> (u16, Value) {
    let mut req = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"));
    if let Some(l) = level {
        req = req.set(PROTOCOL_HEADER, l);
    }
    let r = if method == "GET" {
        req.call()
    } else {
        req.send_json(body)
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(code, r)) => (code, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

fn start(dir: &std::path::Path, min: Option<u32>) -> Server {
    let config = dir.join("config.toml");
    // The node's journal and runs stay in the test's folder.
    std::fs::write(
        &config,
        format!(
            "workspace_root = {:?}\nlog_dir = {:?}\n",
            dir.display().to_string(),
            dir.join("logs").display().to_string()
        ),
    )
    .unwrap();
    let min = min.map(|m| m.to_string());
    let env: Vec<(&str, &str)> = min
        .as_deref()
        .map(|m| vec![("AXE_MIN_PROTOCOL", m)])
        .unwrap_or_default();
    Server::start_with(dir, &config, Some(TOKEN), &[], &env)
}

fn assert_upgrade(status: u16, body: &Value, client: u32, min: u32) {
    assert_eq!(status, 426, "{body}");
    assert_eq!(body["code"], "upgrade_required", "{body}");
    assert_eq!(body["min_protocol"], min, "{body}");
    assert_eq!(body["protocol"], PROTOCOL, "{body}");
    assert_eq!(body["client_protocol"], client, "{body}");
    assert_eq!(body["build"], json!(version::build()), "{body}");
}

/// Expand-only (`min_protocol` 0): a request with no level is level 0 and is
/// served, and `/api/version` publishes the build, its release artifact and
/// both levels.
#[test]
fn the_server_publishes_its_build_and_serves_level_zero() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), None);
    let (status, v) = send(&srv, "GET", "/api/version", None, Value::Null);
    assert_eq!(status, 200);
    assert_eq!(v["protocol"], PROTOCOL);
    assert_eq!(v["min_protocol"], version::MIN_PROTOCOL);
    assert_eq!(v["build"], json!(version::build()));
    let artifact = v["build"]["artifact"].as_str().unwrap();
    assert!(
        artifact.starts_with("sha-") || artifact.starts_with('v'),
        "{artifact}"
    );
    let (status, tasks) = send(&srv, "GET", "/api/tasks", None, Value::Null);
    assert_eq!((status, tasks), (200, json!([])));
    // A header that is not a level is refused, not read as 0.
    let (status, body) = send(&srv, "GET", "/api/tasks", Some("one"), Value::Null);
    assert_eq!(status, 400, "{body}");
    // A node that asks for work the server no longer lists (here: by
    // project) is told to upgrade, typed.
    let (_, reg) = send(
        &srv,
        "POST",
        "/api/dispatcher/register",
        None,
        json!({"id":"old","generation":""}),
    );
    let (status, body) = send(
        &srv,
        "POST",
        "/api/dispatcher/operation",
        None,
        json!({"dispatcher":"old","generation":reg["generation"],"operation_id":"p",
            "op":"pending","body":{}}),
    );
    assert_upgrade(status, &body, 0, version::MIN_NODE_PROTOCOL);
}

/// The node sends its level and build on `register`; the server keeps them
/// (`GET /api/node`) and answers with its own.
#[test]
fn the_node_registers_its_level_and_build() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), None);
    assert_eq!(srv.get("/api/node"), Value::Null);
    let out = srv.dispatcher(&["--once"], &[]).wait();
    assert!(out.status.success(), "{out:?}");
    let node = srv.get("/api/node");
    assert_eq!(node["protocol"], PROTOCOL, "{node}");
    assert_eq!(node["build"], json!(version::build()), "{node}");
    assert!(node["id"].is_string() && node["registered_at"].is_string());
    // A register with no level (a node from before it) is level 0.
    let (status, _) = send(
        &srv,
        "POST",
        "/api/dispatcher/register",
        None,
        json!({"id":node["id"],"generation":""}),
    );
    assert_eq!(status, 200);
    let node = srv.get("/api/node");
    assert_eq!(
        (node["protocol"].clone(), node["build"].clone()),
        (json!(0), Value::Null)
    );
}

/// Below `min_protocol`: work gets 426 `upgrade_required` and the CLI prints
/// what to do; register, heartbeats, run bookkeeping and `/api/version`
/// still answer, so an old node finishes what it runs.
#[test]
fn below_min_protocol_work_gets_426_and_liveness_answers() {
    let dir = tempfile::tempdir().unwrap();
    let min = PROTOCOL + 1;
    let srv = start(dir.path(), Some(min));
    let (status, v) = send(&srv, "GET", "/api/version", None, Value::Null);
    assert_eq!((status, v["min_protocol"].clone()), (200, json!(min)));
    // No level is 0; this build's level is below the raised minimum too.
    let (status, body) = send(&srv, "GET", "/api/tasks", None, Value::Null);
    assert_upgrade(status, &body, 0, min);
    let (status, body) = send(
        &srv,
        "GET",
        "/api/tasks",
        Some(&PROTOCOL.to_string()),
        Value::Null,
    );
    assert_upgrade(status, &body, PROTOCOL, min);
    let (status, _) = send(
        &srv,
        "GET",
        "/api/tasks",
        Some(&min.to_string()),
        Value::Null,
    );
    assert_eq!(status, 200);
    // The CLI shows the server's message and fails.
    let out = srv.run(&["task", "list"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains(&format!("server needs protocol >= {min}")) && err.contains("axe upgrade"),
        "{err}"
    );

    // Liveness: register, the admission report (heartbeat), log catalog.
    let (status, reg) = send(
        &srv,
        "POST",
        "/api/dispatcher/register",
        None,
        json!({"protocol":axe::version::PROTOCOL,"id":"n1","generation":""}),
    );
    assert_eq!(status, 200, "{reg}");
    assert_eq!(reg["server"]["min_protocol"], min);
    assert_eq!(reg["server"]["protocol"], PROTOCOL);
    let g = reg["generation"].clone();
    for path in [
        "/api/dispatcher/admission",
        "/api/dispatcher/log-catalog",
        "/api/dispatcher/adopt-logs",
    ] {
        let (status, body) = send(
            &srv,
            "POST",
            path,
            None,
            json!({"id":"n1","generation":g,"runs":[]}),
        );
        assert_eq!(status, 200, "{path}: {body}");
    }
    let op = |name: &str, body: Value| {
        send(
            &srv,
            "POST",
            "/api/dispatcher/operation",
            None,
            json!({"dispatcher":"n1","generation":g,"operation_id":name,"op":name,"body":body}),
        )
    };
    // Work operations: 426.
    for name in ["claim", "prepare", "bot_claim"] {
        let (status, body) = op(name, json!({"claim":"dispatch:x"}));
        assert_upgrade(status, &body, 0, min);
    }
    // Liveness operations reach the operation itself (here: no such run).
    for name in ["started", "activity", "finish", "drain_abort", "bot_finish"] {
        let (status, body) = op(name, json!({"run": 999}));
        assert_ne!(status, 426, "{name}: {body}");
        assert!(
            body["error"]
                .as_str()
                .unwrap_or("")
                .contains("does not belong"),
            "{name}: {body}"
        );
    }
    // The portal ships with the server: a browser request is never gated.
    let r = ureq::get(&format!("{}/api/tasks", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .set("Sec-Fetch-Site", "same-origin")
        .call()
        .unwrap();
    assert_eq!(r.status(), 200);
}

/// A node resend older than the replay cache's guard, with no stored reply,
/// is refused with 409 (`remote::OperationExpired`), not applied.
#[test]
fn an_expired_resend_gets_409() {
    let dir = tempfile::tempdir().unwrap();
    let srv = start(dir.path(), None);
    let (_, reg) = send(
        &srv,
        "POST",
        "/api/dispatcher/register",
        None,
        json!({"id":"n","generation":"","protocol":PROTOCOL}),
    );
    let sent = axe::remote::epoch() - axe::remote::REPLAY_GUARD_SECS - 60;
    let (status, body) = send(
        &srv,
        "POST",
        "/api/dispatcher/operation",
        None,
        json!({"dispatcher":"n","generation":reg["generation"],"operation_id":"o",
            "op":"claim","body":{"task":1,"fence":1,"claim":"dispatch:c"},"sent_at":sent}),
    );
    assert_eq!(status, 409, "{body}");
    assert!(body.to_string().contains("reconcile"), "{body}");
}
