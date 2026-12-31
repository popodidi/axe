//! Progressive setup (store doc
//! harvis/docs/decisions/axe-channels-and-cloud-login.md §3.6, task 2996):
//! `GET /api/setup` derives each step from state; `axe setup` prints it; the
//! portal dismisses the start panel with a same-origin session write, and
//! the dismissal outlives a restart. Channel states (`attention` on a
//! channel in error) are in `channels.rs`; every state's rule is unit-tested
//! in `axe-core/src/setup.rs`.

mod common;

use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn states(srv: &Server) -> Vec<(String, String)> {
    srv.get("/api/setup")["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["id"].as_str().unwrap().to_string(),
                s["state"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn state(srv: &Server, id: &str) -> String {
    states(srv)
        .into_iter()
        .find(|(i, _)| i == id)
        .map(|(_, s)| s)
        .unwrap()
}

/// A portal read session's cookie.
fn session_cookie(srv: &Server) -> String {
    let r = ureq::post(&format!("{}/api/session", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    r.header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

fn portal(
    srv: &Server,
    cookie: &str,
    method: &str,
    path: &str,
    origin: bool,
    body: Value,
) -> (u16, Value) {
    let mut r = ureq::request(method, &format!("{}{path}", srv.url)).set("Cookie", cookie);
    if origin {
        r = r.set("Origin", &srv.url);
    }
    match r.send_json(body) {
        Ok(r) => (r.status(), r.into_json().unwrap_or_default()),
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap_or_default()),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

fn stop(mut srv: Server) {
    let _ = srv.child.kill();
    let _ = srv.child.wait();
}

#[test]
fn readiness_follows_state_and_the_start_panel_dismissal_persists() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("ws")).unwrap();
    std::fs::create_dir_all(dir.path().join("runtimes")).unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        format!(
            "workspace_root = \"{ws}\"\nlog_dir = \"{logs}\"\npoll_seconds = 1\n\
             [runtimes]\ndir = \"{reg}\"\n\
             [agents.claude]\ncmd = [\"claude\"]\nharness = \"claude-code\"\nbot_args = []\n",
            ws = dir.path().join("ws").display(),
            logs = dir.path().join("logs").display(),
            reg = dir.path().join("runtimes").display(),
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);

    // No node yet: everything but the first bot waits on it, and nothing
    // is dismissed.
    assert_eq!(
        states(&srv),
        [
            ("node".to_string(), "todo".to_string()),
            ("runtime".into(), "blocked".into()),
            ("bot".into(), "todo".into()),
            ("channel".into(), "blocked".into()),
        ]
    );
    let v = srv.get("/api/setup");
    assert_eq!(v["steps"][1]["needs"], json!(["node"]));
    assert_eq!(v["dismissed"], json!([]));

    // A node with no logged-in runtime: the runtime is the next step.
    let mut node = srv.dispatcher(&[], &[]);
    let online = Instant::now() + Duration::from_secs(30);
    while state(&srv, "node") != "done" {
        if Instant::now() > online {
            let _ = node.0.kill();
            let mut err = String::new();
            std::io::Read::read_to_string(&mut node.0.stderr.take().unwrap(), &mut err).unwrap();
            panic!("node not online: {}\n{err}", srv.get("/api/setup"));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(state(&srv, "runtime"), "todo");
    assert_eq!(state(&srv, "bot"), "todo");
    let out = srv.ok(&["setup"]);
    assert!(out.contains("[x] Node"), "{out}");
    assert!(out.contains("[ ] Connect a runtime"), "{out}");
    assert!(
        out.contains("[ ] Create a bot       todo: create your first bot: `axe bot add atlas`"),
        "{out}"
    );
    let json_out: Value = serde_json::from_str(&srv.ok(&["setup", "--json"])).unwrap();
    assert_eq!(json_out["steps"][0]["id"], "node");

    // A bot (created with no runtime ready: it waits) is done; its channel
    // is the next step.
    let f = dir.path().join("bot.json");
    std::fs::write(
        &f,
        json!({"name": "cos", "labels": ["p"], "agent": "claude"}).to_string(),
    )
    .unwrap();
    srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    srv.ok(&["bot", "pause", "cos"]);
    assert_eq!(state(&srv, "bot"), "done");
    assert_eq!(state(&srv, "channel"), "todo");

    // The portal dismisses the start panel: a same-origin session write
    // only; an unknown item is refused.
    let cookie = session_cookie(&srv);
    let body = json!({"id": "start_panel"});
    let (s, _) = portal(
        &srv,
        &cookie,
        "POST",
        "/api/setup/dismissals",
        false,
        body.clone(),
    );
    assert!(s == 401 || s == 403, "no Origin: {s}");
    assert_eq!(srv.get("/api/setup")["dismissed"], json!([]));
    let (s, v) = portal(
        &srv,
        &cookie,
        "POST",
        "/api/setup/dismissals",
        true,
        json!({"id": "wizard"}),
    );
    assert_eq!(s, 400, "{v}");
    let (s, v) = portal(&srv, &cookie, "POST", "/api/setup/dismissals", true, body);
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["dismissed"], json!(["start_panel"]));

    // It outlives a restart (`setup.json` next to the db).
    let _ = node.0.kill();
    let _ = node.0.wait();
    stop(srv);
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    assert_eq!(srv.get("/api/setup")["dismissed"], json!(["start_panel"]));
    // The node registered before and is gone: attention.
    assert_eq!(state(&srv, "node"), "attention");
    let cookie = session_cookie(&srv);
    let (s, v) = portal(
        &srv,
        &cookie,
        "DELETE",
        "/api/setup/dismissals/start_panel",
        true,
        json!({}),
    );
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["dismissed"], json!([]));
    stop(srv);
}
