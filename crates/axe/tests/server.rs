mod common;

use std::io::{BufRead, BufReader};
use std::process::Stdio;
use std::time::Duration;

use axe::db::{self, Actor, Changes, Claim, NewTask};
use axe::dispatch::{format_event, format_show};
use common::{server_cmd, Server, BIN, TOKEN};
use serde_json::Value;

/// Task fields that do not depend on wall-clock time.
fn task_key(
    t: &db::Task,
) -> (
    i64,
    Vec<String>,
    String,
    String,
    String,
    Option<String>,
    i64,
) {
    (
        t.id,
        t.labels.clone(),
        t.title.clone(),
        t.detail.clone(),
        t.state.clone(),
        t.claimed_by.clone(),
        t.runs,
    )
}

type EventKey = (
    i64,
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn event_keys(events: &[db::Event]) -> Vec<EventKey> {
    events
        .iter()
        .map(|e| {
            (
                e.task_id,
                e.actor.clone(),
                e.session.clone(),
                e.kind.clone(),
                e.from_value.clone(),
                e.to_value.clone(),
                e.body.clone(),
            )
        })
        .collect()
}

fn json_of<T: serde::de::DeserializeOwned>(text: &str) -> T {
    serde_json::from_str(text).unwrap()
}

#[test]
fn cli_commands_match_pre_server_behavior() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let spec = dir.path().join("spec.md");
    std::fs::write(&spec, "## Outcome\nold line\n## Verify\nrun tests\n").unwrap();
    let spec2 = dir.path().join("spec2.md");
    std::fs::write(&spec2, "## Outcome\nnew line\n## Verify\nrun tests\n").unwrap();
    let note_file = dir.path().join("note.md");
    std::fs::write(&note_file, "multi\nline note\n").unwrap();

    // Same operations through the library on a reference database (pre-server behavior).
    let mut reference = db::open(&dir.path().join("ref.db")).unwrap();
    let human = Actor::new("human");
    let agent = Actor {
        name: "owner".into(),
        session: Some("s1".into()),
    };
    let ops = Actor::new("owner");

    assert_eq!(
        srv.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "orchid",
            "--title",
            "Fix X",
            "--detail-file",
            spec.to_str().unwrap(),
        ]),
        "1\n"
    );
    common::add_task_full(
        &mut reference,
        &human,
        &NewTask {
            agent: None,
            title: "Fix X",
            detail: "## Outcome\nold line\n## Verify\nrun tests\n",
            state: "pending",
        },
        &[],
        None,
        None,
        &db::Fields {
            labels: vec!["orchid".into()],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        srv.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "fern",
            "--title",
            "Other",
            "--detail",
            "d"
        ]),
        "2\n"
    );
    common::add_task_full(
        &mut reference,
        &human,
        &NewTask {
            agent: None,
            title: "Other",
            detail: "d",
            state: "pending",
        },
        &[],
        None,
        None,
        &db::Fields {
            labels: vec!["fern".into()],
            ..Default::default()
        },
    )
    .unwrap();
    let out = srv
        .cli(&[
            "task", "set", "1", "--state", "blocked", "--note", "waiting",
        ])
        .env("AXE_ACTOR", "owner")
        .env("AXE_SESSION", "s1")
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    db::set_task(
        &mut reference,
        &agent,
        1,
        &Changes {
            state: Some("blocked".into()),
            note: Some("waiting".into()),
            ..Default::default()
        },
    )
    .unwrap();
    srv.ok(&["task", "set", "1", "--state", "pending"]);
    db::set_task(
        &mut reference,
        &human,
        1,
        &Changes {
            state: Some("pending".into()),
            ..Default::default()
        },
    )
    .unwrap();

    srv.ok(&[
        "--actor",
        "owner",
        "task",
        "set",
        "1",
        "--title",
        "Fix Y",
        "--detail-file",
        spec2.to_str().unwrap(),
    ]);
    db::set_task(
        &mut reference,
        &ops,
        1,
        &Changes {
            title: Some("Fix Y".into()),
            detail: Some("## Outcome\nnew line\n## Verify\nrun tests\n".into()),
            ..Default::default()
        },
    )
    .unwrap();

    srv.ok(&["task", "note", "1", "a note"]);
    db::append(&mut reference, &human, 1, "note", "a note").unwrap();
    srv.ok(&["task", "note", "1", "--file", note_file.to_str().unwrap()]);
    db::append(&mut reference, &human, 1, "note", "multi\nline note\n").unwrap();
    srv.ok(&["task", "artifact", "1", "https://github.com/o/r/pull/1"]);
    db::append(
        &mut reference,
        &human,
        1,
        "artifact",
        "https://github.com/o/r/pull/1",
    )
    .unwrap();

    assert_eq!(srv.claim("me"), Some(1));
    assert!(matches!(
        db::claim(&mut reference, &human, "me", None).unwrap(),
        Claim::Claimed(_)
    ));
    // Task 2 is done first, so nothing is left to claim.
    srv.ok(&["task", "set", "2", "--state", "done"]);
    db::set_task(
        &mut reference,
        &human,
        2,
        &Changes {
            state: Some("done".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(srv.claim("me2"), None);
    assert!(matches!(
        db::claim(&mut reference, &human, "me2", None).unwrap(),
        Claim::None
    ));

    // Tasks and events match the reference, field for field (timestamps aside).
    let all: Vec<db::Task> = json_of(&srv.ok(&["task", "list", "--all", "--json"]));
    let ref_all = db::list_tasks(
        &reference,
        &db::Filter {
            include_done: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        all.iter().map(task_key).collect::<Vec<_>>(),
        ref_all.iter().map(task_key).collect::<Vec<_>>()
    );
    for id in [1, 2] {
        let events: Vec<db::Event> = json_of(&srv.ok(&["task", "log", &id.to_string(), "--json"]));
        assert_eq!(
            event_keys(&events),
            event_keys(&db::events(&reference, id).unwrap())
        );
    }

    // List filters.
    let ids = |args: &[&str]| -> Vec<i64> {
        let mut a = vec!["task", "list", "--json"];
        a.extend_from_slice(args);
        json_of::<Vec<db::Task>>(&srv.ok(&a))
            .iter()
            .map(|t| t.id)
            .collect()
    };
    assert_eq!(ids(&[]), [1]);
    assert_eq!(ids(&["--all"]), [1, 2]);
    assert_eq!(ids(&["--state", "done"]), [2]);
    assert_eq!(ids(&["--label", "fern", "--all"]), [2]);
    assert!(ids(&["--label", "fern"]).is_empty());
    let table = srv.ok(&["task", "list", "--all"]);
    let lines: Vec<&str> = table.lines().collect();
    assert_eq!(lines[0], "ID  LABELS  STATE        RUNS  TITLE");
    assert_eq!(lines[1], "1   orchid  in_progress  1     Fix Y");
    assert_eq!(lines[2], "2   fern    done         0     Other");

    // show / log text output uses the same formatting as before.
    let t: db::Task = json_of(&srv.ok(&["task", "show", "1", "--json"]));
    assert_eq!(
        srv.ok(&["task", "show", "1"]),
        format!("{}\n", format_show(&t))
    );
    assert!(srv
        .ok(&["task", "show", "1"])
        .ends_with("\n\n## Outcome\nnew line\n## Verify\nrun tests\n\n"));
    let events: Vec<db::Event> = json_of(&srv.ok(&["task", "log", "1", "--json"]));
    let text: String = events
        .iter()
        .map(|e| format_event(e, Some(300)) + "\n")
        .collect();
    assert_eq!(srv.ok(&["task", "log", "1"]), text);
    let held = &events[3];
    assert_eq!(
        (held.actor.as_str(), held.session.as_deref()),
        ("owner", Some("s1"))
    );

    // Errors surface like before: non-zero exit and the server's message.
    let missing = srv.run(&["task", "show", "99"]);
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("task 99 not found"));
    assert!(!srv.run(&["task", "log", "99"]).status.success());
    assert!(!srv.run(&["task", "note", "99", "x"]).status.success());
    assert!(!srv
        .run(&["task", "set", "1", "--state", "weird"])
        .status
        .success());
}

fn post(url: &str, auth: Option<&str>, body: &str) -> u16 {
    let mut req = ureq::post(url).set("Content-Type", "application/json");
    if let Some(a) = auth {
        req = req.set("Authorization", a);
    }
    match req.send_string(body) {
        Ok(r) => r.status(),
        Err(ureq::Error::Status(code, _)) => code,
        Err(e) => panic!("{e}"),
    }
}

#[test]
fn writes_and_reads_require_the_token() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "t",
    ]);
    let before_tasks = srv.get("/api/tasks?all=1");
    let before_events = srv.get("/api/tasks/1/events");

    let add = r#"{"labels":["p"],"title":"evil","owner":"bot:fixture"}"#;
    let wrong = Some("Bearer not-the-token");
    let url = |p: &str| format!("{}{p}", srv.url);
    for auth in [None, wrong, Some(TOKEN)] {
        assert_eq!(post(&url("/api/tasks"), auth, add), 401, "{auth:?}");
        assert_eq!(
            post(&url("/api/tasks/1/notes"), auth, r#"{"body":"x"}"#),
            401
        );
        assert_eq!(
            post(&url("/api/tasks/1/artifacts"), auth, r#"{"value":"x"}"#),
            401
        );
        assert_eq!(post(&url("/api/claim"), auth, r#"{"by":"x"}"#), 401);
        let patch = ureq::request("PATCH", &url("/api/tasks/1"));
        let patch = match auth {
            Some(a) => patch.set("Authorization", a),
            None => patch,
        };
        assert!(matches!(
            patch.send_string(r#"{"state":"done"}"#),
            Err(ureq::Error::Status(401, _))
        ));
    }
    let bearer = format!("Bearer {TOKEN}");
    let wrong_cli = srv
        .cli(&["task", "note", "1", "x"])
        .env("AXE_TOKEN", "wrong")
        .output()
        .unwrap();
    assert!(!wrong_cli.status.success());
    assert!(String::from_utf8_lossy(&wrong_cli.stderr).contains("unauthorized"));
    let no_token = srv
        .cli(&["task", "note", "1", "x"])
        .env("AXE_TOKEN_FILE", dir.path().join("absent"))
        .output()
        .unwrap();
    assert!(!no_token.status.success());

    // Nothing changed.
    assert_eq!(srv.get("/api/tasks?all=1"), before_tasks);
    assert_eq!(srv.get("/api/tasks/1/events"), before_events);

    // Reads need the token too (task 1350): the API answers 401, a page
    // the login page. Only the health check and the scrape are open.
    for path in [
        "/api/tasks",
        "/api/tasks/1",
        "/api/tasks/1/events",
        "/api/runs",
        "/api/config",
        "/api/version",
        "/api/stream",
        "/api/bots",
        "/api/goals",
        "/api/routines",
    ] {
        for auth in [None, wrong] {
            let mut r = ureq::get(&url(path));
            if let Some(a) = auth {
                r = r.set("Authorization", a);
            }
            match r.call() {
                Err(ureq::Error::Status(401, resp)) => {
                    let body = resp.into_string().unwrap();
                    assert!(body.contains("unauthorized"), "{path}: {body}");
                    assert!(!body.contains("evil") && !body.contains("\"t\""));
                }
                other => panic!("{path} {auth:?}: {other:?}"),
            }
        }
        assert_eq!(srv.request(path).call().unwrap().status(), 200, "{path}");
    }
    for page in ["/", "/tasks", "/goals/g"] {
        match ureq::get(&url(page)).call() {
            Err(ureq::Error::Status(401, resp)) => {
                assert!(resp.content_type().starts_with("text/html"));
                assert!(resp.into_string().unwrap().contains("axe web login-link"));
            }
            other => panic!("{page}: {other:?}"),
        }
    }
    for open in ["/healthz", "/metrics", "/api/session"] {
        assert_eq!(
            ureq::get(&url(open)).call().unwrap().status(),
            200,
            "{open}"
        );
    }
    assert_eq!(post(&url("/api/tasks"), Some(&bearer), add), 201);
    let env_token = srv
        .cli(&["task", "note", "1", "via env"])
        .env("AXE_TOKEN", TOKEN)
        .env("AXE_TOKEN_FILE", dir.path().join("absent"))
        .output()
        .unwrap();
    assert!(env_token.status.success(), "{env_token:?}");

    // The config endpoint never exposes the token.
    let cfg = srv
        .request("/api/config")
        .call()
        .unwrap()
        .into_string()
        .unwrap();
    assert!(!cfg.contains(TOKEN));
    let cfg: Value = serde_json::from_str(&cfg).unwrap();
    assert_eq!(cfg["auth"], true);
    assert_eq!(
        cfg["config"]["server"]["cors_origins"],
        serde_json::json!([])
    );
}

/// `/api/version` reports the running build (task 1791): `axe --version`'s
/// string and, when the build knew it, the whole commit it abbreviates.
#[test]
fn version_endpoint_reports_the_build() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let v = srv.get("/api/version");
    let cli = std::process::Command::new(BIN)
        .arg("--version")
        .output()
        .unwrap();
    let cli = String::from_utf8(cli.stdout).unwrap();
    let version = v["version"].as_str().unwrap();
    assert_eq!(format!("axe {version}\n"), cli);
    assert!(version.starts_with(env!("CARGO_PKG_VERSION")));
    match v["commit"].as_str() {
        Some(c) => {
            assert!(
                !c.is_empty() && c.chars().all(|ch| ch.is_ascii_hexdigit()),
                "{c}"
            );
            let short = &c[..c.len().min(12)];
            assert!(version.ends_with(&format!(" ({short})")), "{version}");
        }
        None => {
            assert!(v["commit"].is_null());
            assert_eq!(version, env!("CARGO_PKG_VERSION"));
        }
    }
}

/// With no instance token (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §7 step 9) a server
/// listens on any address with or without a token file, and every request
/// but the probes needs a credential: nothing is open off loopback.
#[test]
fn non_loopback_listen_needs_no_token_file_and_refuses_anonymous_requests() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(&cfg, "").unwrap();
    let db = dir.path().join("t.db");
    let token = dir.path().join("token");
    let mut child = common::ChildGuard::new(
        server_cmd(&db, &cfg, &token, &["--listen", "0.0.0.0:0"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(
        line.starts_with("axe server listening on http://0.0.0.0:"),
        "{line}"
    );
    let port = line.trim().rsplit(':').next().unwrap().to_string();
    let url = format!("http://127.0.0.1:{port}");
    let anon = ureq::get(&format!("{url}/api/tasks")).call();
    assert!(matches!(anon, Err(ureq::Error::Status(401, _))), "{anon:?}");
    assert_eq!(
        ureq::get(&format!("{url}/healthz"))
            .call()
            .unwrap()
            .status(),
        200
    );
    common::seed_keys(&db, Some(TOKEN));
    let keyed = ureq::get(&format!("{url}/api/tasks"))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    assert_eq!(keyed.status(), 200);
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn concurrent_cli_claims_have_one_winner() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "t",
    ]);
    let claims: Vec<_> = (0..12)
        .map(|i| {
            let url = srv.url.clone();
            std::thread::spawn(move || common::claim(&url, &format!("c{i}")))
        })
        .collect();
    let winners = claims.into_iter().filter_map(|c| c.join().unwrap()).count();
    assert_eq!(winners, 1);
    let t = srv.get("/api/tasks/1");
    assert_eq!(t["runs"], 1);
    assert_eq!(t["state"], "in_progress");
    let kinds: Vec<Value> = srv
        .get("/api/tasks/1/events")
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["kind"].clone())
        .collect();
    assert_eq!(kinds, ["created", "owner", "labels", "claimed"]);
}

#[test]
fn read_api_overview_sessions_cors_and_stream() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        "[server]\ncors_origins = [\"http://dash.example\"]\n",
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "a",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "b",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "q",
        "--title",
        "c",
        "--state",
        "blocked",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "q",
        "--title",
        "d",
    ]);
    srv.ok(&[
        "--actor",
        "owner",
        "task",
        "set",
        "4",
        "--state",
        "blocked",
        "--note",
        "blocked: PR head moved\nresolver: ops\nresume: re-verify",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "q",
        "--title",
        "e",
        "--state",
        "done",
    ]);

    // Task filters select by state.
    let blocked: Vec<db::Task> =
        json_of(&srv.ok(&["task", "list", "--state", "blocked", "--json"]));
    assert_eq!(blocked.iter().map(|t| t.id).collect::<Vec<_>>(), [3, 4]);
    assert_eq!(srv.get("/api/runs?live=1"), serde_json::json!([]));
    assert!(matches!(
        srv.request("/api/sessions/nope").call(),
        Err(ureq::Error::Status(404, _))
    ));
    assert!(matches!(
        srv.request("/api/tasks/9").call(),
        Err(ureq::Error::Status(404, _))
    ));
    assert!(matches!(
        srv.request("/api/tasks?state=weird").call(),
        Err(ureq::Error::Status(400, _))
    ));

    // CORS: configured origins may read; nothing else gets the header.
    let allowed = srv
        .request("/api/tasks")
        .set("Origin", "http://dash.example")
        .call()
        .unwrap();
    assert_eq!(
        allowed.header("Access-Control-Allow-Origin"),
        Some("http://dash.example")
    );
    let other = srv
        .request("/api/tasks")
        .set("Origin", "http://evil.example")
        .call()
        .unwrap();
    assert_eq!(other.header("Access-Control-Allow-Origin"), None);
    let preflight = ureq::request("OPTIONS", &format!("{}/api/tasks", srv.url))
        .set("Origin", "http://dash.example")
        .call()
        .unwrap();
    assert_eq!(
        preflight.header("Access-Control-Allow-Methods"),
        Some("GET")
    );

    // SSE: an initial change event, then one after a write.
    let stream = ureq::AgentBuilder::new()
        .timeout_read(Duration::from_secs(20))
        .build()
        .get(&format!("{}/api/stream", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    assert_eq!(stream.header("Content-Type"), Some("text/event-stream"));
    let mut lines = BufReader::new(stream.into_reader()).lines();
    let mut next_seq = || -> u64 {
        loop {
            let line = lines.next().unwrap().unwrap();
            if let Some(data) = line.strip_prefix("data: ") {
                return serde_json::from_str::<Value>(data).unwrap()["seq"]
                    .as_u64()
                    .unwrap();
            }
        }
    };
    let first = next_seq();
    srv.ok(&["task", "note", "1", "ping"]);
    let noted = next_seq();
    assert!(noted > first);

    // A node's read operations change nothing, so they
    // send no change event: only the durable claim after them does (task 2301).
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let reg = post(
        "/api/dispatcher/register",
        serde_json::json!({"protocol":axe::version::PROTOCOL,"id":"fixture","generation":""}),
    );
    let registered = next_seq();
    let op = |name: &str, body: Value| -> Value {
        post(
            "/api/dispatcher/operation",
            serde_json::json!({"dispatcher":"fixture","generation":reg["generation"],
                "operation_id":uuid::Uuid::new_v4().to_string(),"op":name,
                "body":common::dispatched_at(&srv.db, "fixture", name, body)}),
        )
    };
    for _ in 0..3 {
        op("events", serde_json::json!({"task":1}));
        op("task", serde_json::json!({"task":1}));
    }
    op("claim", serde_json::json!({"claim":"dispatch:c"}));
    // A fresh stream starts at the current counter: no read moved it.
    let now = ureq::get(&format!("{}/api/stream", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    let current = BufReader::new(now.into_reader())
        .lines()
        .map(|l| l.unwrap())
        .find_map(|l| {
            l.strip_prefix("data: ").map(|d| {
                serde_json::from_str::<Value>(d).unwrap()["seq"]
                    .as_u64()
                    .unwrap()
            })
        })
        .unwrap();
    assert_eq!(current, registered + 1);
}

#[test]
fn dispatcher_requires_a_server_without_creating_a_database() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    std::fs::write(&cfg, format!("log_dir={:?}", dir.path().join("logs"))).unwrap();
    let db = dir.path().join("must-not-exist.db");
    let out = std::process::Command::new(BIN)
        .args(["node", "--once"])
        .env("AXE_CONFIG", cfg)
        .env("AXE_DB", &db)
        .env("AXE_SERVER", "http://127.0.0.1:1")
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(!db.exists());
}

#[test]
fn approve_endpoint_resumes_held_tasks_and_refuses_dispatched_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    for (title, state) in [
        ("ship", "blocked"),
        ("escalated", "escalated"),
        ("guarded", "blocked"),
        ("queued", "pending"),
    ] {
        srv.ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "p",
            "--title",
            title,
            "--state",
            state,
        ]);
    }

    let url = |id: i64| format!("{}/api/tasks/{id}/approve", srv.url);
    let auth = format!("Bearer {TOKEN}");
    let post_json = |id: i64, body: Value| -> (u16, Value) {
        let r = ureq::post(&url(id))
            .set("Authorization", &auth)
            .send_json(body);
        match r {
            Ok(r) => (r.status(), r.into_json().unwrap()),
            Err(ureq::Error::Status(code, r)) => (code, r.into_json().unwrap()),
            Err(e) => panic!("{e}"),
        }
    };

    let (code, v) = post_json(
        1,
        serde_json::json!({"sha": "abc", "scope": "prod", "note": "go", "actor": "owner"}),
    );
    assert_eq!(code, 200, "{v}");
    assert_eq!(v["task"]["state"], "pending");
    let ev: Vec<db::Event> = json_of(&srv.ok(&["task", "log", "1", "--json"]));
    let kinds: Vec<&str> = ev.iter().map(|e| e.kind.as_str()).collect();
    assert_eq!(kinds, ["created", "owner", "labels", "approval", "state"]);
    assert_eq!(
        ev[3].body.as_deref(),
        Some("sha=abc scope=prod by=owner\ngo")
    );

    // An escalated task is approved through the CLI.
    srv.ok(&["task", "approve", "2", "--sha", "abc", "--scope", "prod"]);
    assert_eq!(srv.get("/api/tasks/2")["state"], "pending");

    // Pending work, blank fields, unknown task.
    let (code, v) = post_json(4, serde_json::json!({"sha": "abc", "scope": "prod"}));
    assert_eq!(code, 400, "{v}");
    assert!(v["error"]
        .as_str()
        .unwrap()
        .contains("only blocked or escalated tasks"));
    assert_eq!(srv.get("/api/tasks/4")["state"], "pending");
    for body in [
        serde_json::json!({"sha": " ", "scope": "prod"}),
        serde_json::json!({"sha": "abc", "scope": ""}),
    ] {
        assert_eq!(post_json(3, body).0, 400);
    }
    assert_eq!(
        post_json(99, serde_json::json!({"sha": "a", "scope": "b"})).0,
        404
    );

    // The node and dispatched agents are refused, each with its own key.
    let session = post_json(
        3,
        serde_json::json!({"sha": "abc", "scope": "prod", "session": "dispatch:x"}),
    );
    assert_eq!(session.0, 403, "{}", session.1);
    for (key, actor) in [
        (common::key_for(&srv.db, "agent"), "agent"),
        (srv.node_key().to_string(), "dispatcher"),
    ] {
        let r = ureq::post(&format!("{}/api/tasks/3/approve", srv.url))
            .set("Authorization", &format!("Bearer {key}"))
            .send_json(serde_json::json!({"sha": "abc", "scope": "prod", "actor": actor}));
        assert!(
            matches!(r, Err(ureq::Error::Status(403, _))),
            "{actor}: {r:?}"
        );
    }
    let cli = srv
        .cli(&["task", "approve", "3", "--sha", "abc", "--scope", "prod"])
        .env("AXE_TOKEN", common::key_for(&srv.db, "agent"))
        .env("AXE_ACTOR", "agent")
        .output()
        .unwrap();
    assert!(!cli.status.success());

    // A live run's session is refused; once its run ends it may approve.
    let conn = db::open(&srv.db).unwrap();
    let run = db::insert_run(
        &conn,
        &db::NewRun {
            task_id: 3,
            agent: "claude",
            mode: "fresh",
            session_id: Some("sess-live"),
            claim: "dispatch:live",
            log_path: "/dev/null",
        },
    )
    .unwrap();
    let (code, v) = post_json(
        3,
        serde_json::json!({"sha": "abc", "scope": "prod", "session": "sess-live"}),
    );
    assert_eq!(code, 403, "{v}");
    assert!(v["error"]
        .as_str()
        .unwrap()
        .contains("running node session"));
    assert_eq!(srv.get("/api/tasks/3")["state"], "blocked");

    db::end_run(&conn, run, Some(0), None).unwrap();
    let ok = srv
        .cli(&["task", "approve", "3", "--sha", "abc", "--scope", "prod"])
        .env("AXE_SESSION", "sess-live")
        .output()
        .unwrap();
    assert!(ok.status.success(), "{ok:?}");
    assert_eq!(srv.get("/api/tasks/3")["state"], "pending");
}

#[test]
fn session_lookup_returns_task_agent_and_latest_run() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "t",
    ]);
    let conn = db::open(&srv.db).unwrap();
    // A stored session with no run yet.
    db::save_session(
        &conn,
        1,
        &db::Session {
            agent: "codex".into(),
            session_id: "s-stored".into(),
            resume_count: 0,
        },
    )
    .unwrap();
    let s = srv.get("/api/sessions/s-stored");
    assert_eq!(
        s,
        serde_json::json!({"session_id": "s-stored", "task_id": 1, "agent": "codex", "run": null})
    );
    let run = db::insert_run(
        &conn,
        &db::NewRun {
            task_id: 1,
            agent: "claude",
            mode: "resume",
            session_id: Some("s-run"),
            claim: "dispatch:c",
            log_path: "/dev/null",
        },
    )
    .unwrap();
    let s = srv.get("/api/sessions/s-run");
    assert_eq!(
        (&s["task_id"], &s["agent"], &s["run"]["id"]),
        (&1.into(), &"claude".into(), &run.into())
    );
    // Log retention's list: the task is not done, so both can be resumed.
    assert_eq!(
        srv.get("/api/sessions"),
        serde_json::json!({"resumable": ["s-run", "s-stored"], "known": ["s-run", "s-stored"]})
    );
    let keys = |v: &Value| v.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
    assert_eq!(keys(&s), ["agent", "run", "session_id", "task_id"]);
    assert_eq!(
        keys(&s["run"]),
        [
            "agent",
            "claim",
            "current_activity",
            "end_reason",
            "ended_at",
            "exit_code",
            "id",
            "last_activity_at",
            "live",
            "log_path",
            "mode",
            "session_id",
            "started_at",
            "task_id"
        ]
    );
    // The node claim maps to the same run.
    assert_eq!(srv.get("/api/sessions/dispatch:c")["run"]["id"], run);
}

#[test]
fn reset_runs_api_and_cli_preserve_continuity_and_reopen_budget() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let id: i64 = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "orchid",
            "--title",
            "reset",
        ])
        .trim()
        .parse()
        .unwrap();
    let mut conn = db::open(&srv.db).unwrap();
    let actor = Actor::new("dispatcher");
    assert!(matches!(
        db::claim(&mut conn, &actor, "dispatch:test", Some(1)).unwrap(),
        Claim::Claimed(_)
    ));
    let before = db::events(&conn, id).unwrap().len();
    let url = format!("{}/api/tasks/{id}", srv.url);
    let auth = format!("Bearer {TOKEN}");
    let patch = |authenticated: bool, body: Value| {
        let mut req = ureq::patch(&url);
        if authenticated {
            req = req.set("Authorization", &auth);
        }
        req.send_json(body).map_err(Box::new)
    };
    assert!(matches!(
        patch(false, serde_json::json!({"reset_runs": true})),
        Err(e) if matches!(*e, ureq::Error::Status(401, _))
    ));
    assert_eq!(db::get_task(&conn, id).unwrap().runs, 1);
    let err = patch(
        true,
        serde_json::json!({"reset_runs": true, "state": "pending", "title": "should not change"}),
    )
    .unwrap_err();
    match *err {
        ureq::Error::Status(400, response) => {
            assert!(response.into_string().unwrap().contains("node claim"))
        }
        e => panic!("{e}"),
    }
    assert_eq!(db::events(&conn, id).unwrap().len(), before);
    assert_eq!(db::get_task(&conn, id).unwrap().title, "reset");
    db::set_task(
        &mut conn,
        &actor,
        id,
        &Changes {
            state: Some("pending".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(matches!(
        db::claim(&mut conn, &actor, "dispatch:test", Some(1)).unwrap(),
        Claim::Blocked(_)
    ));
    let session = db::Session {
        agent: "codex".into(),
        session_id: "stored".into(),
        resume_count: 3,
    };
    db::save_session(&conn, id, &session).unwrap();
    let stream = ureq::AgentBuilder::new()
        .timeout_read(Duration::from_secs(5))
        .build()
        .get(&format!("{}/api/stream", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call()
        .unwrap();
    let mut lines = BufReader::new(stream.into_reader()).lines();
    let mut next_seq = || -> u64 {
        loop {
            let line = lines.next().unwrap().unwrap();
            if let Some(data) = line.strip_prefix("data: ") {
                return serde_json::from_str::<Value>(data).unwrap()["seq"]
                    .as_u64()
                    .unwrap();
            }
        }
    };
    let first = next_seq();
    let output = srv
        .cli(&[
            "task",
            "set",
            &id.to_string(),
            "--reset-runs",
            "--state",
            "pending",
            "--note",
            "test",
        ])
        .env("AXE_ACTOR", "owner")
        .env("AXE_SESSION", "ops-session")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(next_seq() > first);
    assert!(srv
        .ok(&["task", "show", &id.to_string()])
        .contains("runs: 0"));
    assert!(srv
        .ok(&["task", "log", &id.to_string()])
        .contains("runs 1 -> 0"));
    let events = db::events(&conn, id).unwrap();
    let reset = events.iter().find(|e| e.kind == "runs").unwrap();
    assert_eq!(reset.from_value.as_deref(), Some("1"));
    assert_eq!(reset.to_value.as_deref(), Some("0"));
    assert_eq!(reset.actor, "owner");
    assert_eq!(reset.session.as_deref(), Some("ops-session"));
    let retained = db::session(&conn, id).unwrap().unwrap();
    assert_eq!(retained.session_id, "stored");
    assert_eq!(retained.resume_count, 3);
    assert_eq!(retained.agent, "codex");
    assert!(matches!(
        db::claim(&mut conn, &actor, "manual", Some(1)).unwrap(),
        Claim::Claimed(_)
    ));
    patch(true, serde_json::json!({"reset_runs": true, "note": "API reset", "actor": "owner", "session": "api-session"})).unwrap();
    assert_eq!(db::get_task(&conn, id).unwrap().runs, 0);
    let reset = db::events(&conn, id)
        .unwrap()
        .into_iter()
        .rev()
        .find(|e| e.kind == "runs")
        .unwrap();
    assert_eq!(reset.actor, "owner");
    assert_eq!(reset.session.as_deref(), Some("api-session"));
    assert!(srv.ok(&["task", "set", "--help"]).contains("--reset-runs"));
}

#[test]
fn run_log_api_is_record_bound_and_preserves_attempts() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "orchid",
        "--title",
        "logs",
    ]);
    let relay = common::LogRelay::start(&srv);
    let conn = db::open(&srv.db).unwrap();
    let path = dir.path().join("first.log");
    std::fs::write(&path, "<script>bad()</script>\n{\"type\":").unwrap();
    let insert = |path: &std::path::Path| {
        db::insert_run(
            &conn,
            &db::NewRun {
                task_id: 1,
                agent: "codex",
                mode: "fresh",
                session_id: None,
                claim: "fixture",
                log_path: path.to_str().unwrap(),
            },
        )
        .unwrap()
    };
    let first = insert(&path);
    relay.add(&conn, first, &path, false);
    let p = srv.get(&format!("/api/runs/{first}/log"));
    assert_eq!(p["run"]["id"], first);
    assert_eq!(p["page"]["lines"][0]["text"], "<script>bad()</script>");
    let offset = p["page"]["end"].as_u64().unwrap();
    let generation = p["page"]["generation"].as_str().unwrap();
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    writeln!(file, "\"turn.completed\"}}").unwrap();
    db::end_run(&conn, first, Some(0), None).unwrap();
    relay.add(&conn, first, &path, true);
    let query = format!("/api/runs/{first}/log?after={offset}&generation={generation}");
    let tail = srv.get(&query);
    assert_eq!(tail["page"]["lines"].as_array().unwrap().len(), 1);
    assert_eq!(tail["run"]["exit_code"], 0);
    assert_eq!(tail, srv.get(&query));
    let second_path = dir.path().join("second.log");
    std::fs::write(&second_path, "second attempt\n").unwrap();
    let second = insert(&second_path);
    relay.add(&conn, second, &second_path, true);
    db::end_run(&conn, second, Some(7), None).unwrap();
    assert_eq!(
        srv.get(&format!("/api/runs/{second}/log"))["run"]["exit_code"],
        7
    );
    assert_eq!(
        srv.get(&format!("/api/runs/{first}/log"))["page"]["lines"][0]["text"],
        "<script>bad()</script>"
    );
    let missing = insert(&dir.path().join("missing.log"));
    assert!(srv.get(&format!("/api/runs/{missing}/log"))["unavailable"].is_string());
    for (route, status) in [
        ("/api/runs/999999/log".to_string(), 404),
        ("/api/runs/%2e%2e%2fetc%2fpasswd/log".to_string(), 400),
        (format!("/api/runs/{first}/log?path=/etc/passwd"), 400),
        (format!("/api/runs/{first}/log?after=-1"), 400),
        (format!("/api/runs/{first}/log?after=0&before=1"), 400),
    ] {
        let error = srv.request(&route).call().unwrap_err();
        assert!(
            matches!(error, ureq::Error::Status(s, _) if s == status),
            "{error}"
        );
    }
}

#[test]
fn run_meta_api_reports_events_usage_and_prompts() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "orchid",
        "--title",
        "meta",
        "--label",
        "ui",
    ]);
    let relay = common::LogRelay::start(&srv);
    let conn = db::open(&srv.db).unwrap();
    let path = dir.path().join("1-1.log");
    std::fs::write(&path, "{\"type\":\"system\",\"model\":\"m1\"}\n").unwrap();
    std::fs::write(dir.path().join("1-1.prompt.md"), "Work task 1").unwrap();
    std::fs::write(dir.path().join("1-1.system.md"), "# Task 1 instructions").unwrap();
    let run = db::insert_run(
        &conn,
        &db::NewRun {
            task_id: 1,
            agent: "claude-1",
            mode: "fresh",
            session_id: Some("s1"),
            claim: "dispatch:m",
            log_path: path.to_str().unwrap(),
        },
    )
    .unwrap();
    let event = |actor: &str, kind: &str, from: Option<&str>, to: Option<&str>, body: &str| {
        conn.execute(
            "INSERT INTO events (task_id, at, actor, kind, from_value, to_value, body)
             VALUES (1, '2026-11-25T00:00:00Z', ?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![actor, kind, from, to, body],
        )
        .unwrap();
    };
    event(
        "dispatcher",
        "run_start",
        None,
        Some("dispatch:m"),
        r#"{"use":"claude-code:m1:high","worktree":"/w"}"#,
    );
    event("agent", "state", Some("in_progress"), Some("blocked"), "");
    event(
        "dispatcher",
        "run_end",
        None,
        Some("dispatch:m"),
        r#"{"exit_code":3}"#,
    );
    event(
        "dispatcher",
        "state",
        Some("blocked"),
        Some("escalated"),
        "session exited",
    );
    event(
        "dispatcher",
        "claimed",
        Some("pending"),
        Some("dispatch:n"),
        "",
    );
    event(
        "dispatcher",
        "state",
        Some("escalated"),
        Some("done"),
        "later run",
    );
    db::end_run(&conn, run, Some(3), None).unwrap();
    let mut models = std::collections::BTreeMap::new();
    models.insert(
        "m1".to_string(),
        axe::usage::Totals {
            input: 10,
            output: 5,
            cost: 0.25,
            ..Default::default()
        },
    );
    let parsed = axe::usage::Parsed {
        models,
        turns: Some(4),
        ..Default::default()
    };
    axe::usage::record(&conn, "task", run, &parsed, "finish").unwrap();
    relay.add(&conn, run, &path, true);
    let m = srv.get(&format!("/api/runs/{run}/meta"));
    assert_eq!(m["run"]["id"], run);
    assert_eq!(m["task"]["labels"], serde_json::json!(["orchid", "ui"]));
    assert!(m["task"].get("detail").is_none());
    assert_eq!(m["start"]["use"], "claude-code:m1:high");
    assert_eq!(m["end"]["exit_code"], 3);
    assert_eq!(m["outcome"]["to"], "escalated");
    assert_eq!(m["outcome"]["note"], "session exited");
    assert_eq!(m["task_state"], "blocked");
    assert_eq!(m["usage"]["turns"], 4);
    assert_eq!(m["usage"]["models"][0]["cost"], 0.25);
    assert_eq!(m["files"]["prompt"]["text"], "Work task 1");
    assert_eq!(m["files"]["system_prompt"]["text"], "# Task 1 instructions");
    assert_eq!(
        m["files"]["first_line"],
        "{\"type\":\"system\",\"model\":\"m1\"}"
    );
    let error = srv.request("/api/runs/999/meta").call().unwrap_err();
    assert!(matches!(error, ureq::Error::Status(404, _)), "{error}");
}

#[test]
fn wal_safe_backup_supports_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let live = dir.path().join("t.db");
    let srv = Server::start(dir.path());
    let axe = |args: &[&str]| srv.ok(args);
    // A running server: an open WAL connection whose commits are not checkpointed.
    let writer = db::open(&live).unwrap();
    writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    writer
        .execute_batch(
            "PRAGMA wal_checkpoint(TRUNCATE);
             INSERT INTO tasks (id, title, state, created_at, updated_at, labels)
               VALUES (44, 'held', 'pending', 'then', 'then', '[\"orchid\"]'),
                      (38, 'escalated', 'escalated', 'then', 'then', '[\"orchid\"]');
             INSERT INTO events (task_id, at, actor, kind, from_value, to_value, body) VALUES
               (44, 'then', 'ops', 'created', NULL, 'held', 'state=pending'),
               (38, 'then', 'agent', 'state', 'in_progress', 'escalated', NULL),
               (38, 'then', 'agent', 'note', NULL, NULL, 'ESCALATE tier=high');",
        )
        .unwrap();
    let wal = dir.path().join("t.db-wal");
    assert!(std::fs::metadata(&wal).unwrap().len() > 0);
    // The hazard: a raw file copy misses the uncheckpointed commits.
    let raw = dir.path().join("raw-copy.db");
    std::fs::copy(&live, &raw).unwrap();
    let raw_tasks: i64 = rusqlite::Connection::open(&raw)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
        .unwrap();
    assert_eq!(raw_tasks, 0);

    // axe backup snapshots everything committed, WAL included, and never overwrites.
    let snap = dir.path().join("tasks.db.pre-change");
    axe(&["backup", snap.to_str().unwrap()]);
    let again = srv.run(&["backup", snap.to_str().unwrap()]);
    assert!(!again.status.success());
    assert!(String::from_utf8_lossy(&again.stderr).contains("already exists"));
    let summary = |path: &std::path::Path| {
        let c = db::open(path).unwrap();
        let tasks: Vec<(i64, String)> = db::list_tasks(
            &c,
            &db::Filter {
                include_done: true,
                ..Default::default()
            },
        )
        .unwrap()
        .into_iter()
        .map(|t| (t.id, t.state))
        .collect();
        let kinds: Vec<String> = db::events(&c, 38)
            .unwrap()
            .into_iter()
            .map(|e| e.kind)
            .collect();
        (tasks, kinds)
    };
    let before = summary(&snap);
    assert_eq!(
        before.0,
        [(38, "escalated".to_string()), (44, "pending".to_string())]
    );
    assert_eq!(before.1, ["state", "note"]);

    // A change after the snapshot.
    axe(&["task", "approve", "38", "--sha", "abc", "--scope", "prod"]);
    let changed = summary(&live);
    assert_eq!(changed.0[0], (38, "pending".to_string()));
    assert!(changed.1.contains(&"approval".to_string()));

    // Rollback with writers stopped: keep the post-snapshot files aside, restore the
    // snapshot. The restored queue has the pre-change state and every
    // uncheckpointed commit; the aside copy still holds post-snapshot history.
    drop(writer);
    drop(srv);
    let aside = dir.path().join("aside");
    std::fs::create_dir(&aside).unwrap();
    for name in ["t.db", "t.db-wal", "t.db-shm"] {
        let p = dir.path().join(name);
        if p.exists() {
            std::fs::rename(&p, aside.join(name)).unwrap();
        }
    }
    std::fs::copy(&snap, &live).unwrap();
    assert_eq!(summary(&live), before);
    let kept = summary(&aside.join("t.db"));
    assert_eq!(kept, changed);
}

#[test]
fn stats_history_matches_per_task_reads_in_one_request() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "a",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "b",
        "--state",
        "done",
    ]);
    srv.ok(&["task", "set", "1", "--state", "escalated"]);
    srv.ok(&["task", "set", "1", "--state", "done"]);
    // A repeated done snapshot is not a transition, so stats never read it.
    srv.ok(&["task", "set", "1", "--state", "done"]);
    srv.ok(&["task", "note", "1", "a note body"]);
    {
        let c = rusqlite::Connection::open(&srv.db).unwrap();
        c.execute(
            "INSERT INTO events (task_id, at, actor, kind, to_value, body)
             VALUES (1, '2026-11-01T00:00:00Z', 'dispatcher', 'run_start', 'claim', '{}')",
            [],
        )
        .unwrap();
    }
    let file = dir.path().join("template.json");
    std::fs::write(
        &file,
        r###"{"name":"R","labels":["p"],"cron":"* * * * *","timezone":"UTC","title":"r","detail":"## Outcome\nr\n## Verify\nr"}"###,
    )
    .unwrap();
    let r: Value = serde_json::from_str(&srv.ok(&[
        "routine",
        "add",
        "--owner",
        common::OWNER,
        "--file",
        file.to_str().unwrap(),
    ]))
    .unwrap();
    let r: Value =
        serde_json::from_str(&srv.ok(&["routine", "trigger", &r["id"].to_string(), "--key", "k"]))
            .unwrap();
    let routine_task = r["task_id"].as_i64().unwrap();

    let h = srv.get("/api/stats/history");
    let keys = ["id", "task_id", "at", "kind", "from_value", "to_value"];
    let mut expected = Vec::new();
    for t in srv.get("/api/tasks?all=1").as_array().unwrap() {
        let id = t["id"].as_i64().unwrap();
        for e in srv
            .get(&format!("/api/tasks/{id}/events"))
            .as_array()
            .unwrap()
        {
            let state = e["kind"] == "state" && e["from_value"] != e["to_value"];
            if state || e["kind"] == "run_start" {
                let mut slim = serde_json::Map::new();
                for k in keys {
                    let v = if k == "task_id" {
                        id.into()
                    } else {
                        e[k].clone()
                    };
                    slim.insert(k.into(), v);
                }
                expected.push(Value::Object(slim));
            }
        }
    }
    expected.sort_by_key(|e| e["id"].as_i64());
    assert_eq!(h["events"], Value::Array(expected.clone()));
    let kinds: Vec<_> = expected
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    assert!(kinds.contains(&"run_start") && kinds.contains(&"state"));
    let task1_done = expected
        .iter()
        .filter(|e| e["task_id"] == 1 && e["to_value"] == "done")
        .count();
    assert_eq!(task1_done, 1, "repeated done snapshot excluded");
    assert_eq!(h["routines"], serde_json::json!([routine_task]));
    for b in h["events"].as_array().unwrap() {
        assert!(b.get("body").is_none());
    }

    // Every run is returned, past the 1000-row cap of /api/runs.
    {
        let c = rusqlite::Connection::open(&srv.db).unwrap();
        for i in 0..1100 {
            let ended = (i != 0).then_some("2026-11-01T00:05:00Z");
            c.execute(
                "INSERT INTO runs (task_id, agent, mode, claim, started_at, ended_at, log_path)
                 VALUES (1, 'codex', 'fresh', 'c', '2026-11-01T00:00:00Z', ?1, 'l')",
                [ended],
            )
            .unwrap();
        }
    }
    let h = srv.get("/api/stats/history");
    let runs = h["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 1100);
    assert_eq!(
        srv.get("/api/runs?limit=1000").as_array().unwrap().len(),
        1000
    );
    assert_eq!(
        runs[0],
        serde_json::json!({"id": 1, "task_id": 1, "agent": "codex",
            "started_at": "2026-11-01T00:00:00Z", "ended_at": null})
    );
    assert_eq!(runs[1]["ended_at"], "2026-11-01T00:05:00Z");
}

/// A client that keeps the redirect for the test to read.
fn no_redirects() -> ureq::Agent {
    ureq::AgentBuilder::new().redirects(0).build()
}

/// `axe web login-link` mints a one-time code: opening it sets the read
/// session (30 days) once; a reused, unknown or expired code is refused, and
/// the link carries no token. With no `[server] domain` (control plane off)
/// it is only the path, never a guessed host, and `--tg` is refused.
#[test]
fn a_login_link_signs_in_once() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let out = srv.run(&["web", "login-link"]);
    assert!(out.status.success(), "{out:?}");
    let link = String::from_utf8(out.stdout).unwrap().trim().to_string();
    assert!(link.starts_with("/login?code="), "{link}");
    assert!(String::from_utf8_lossy(&out.stderr).contains("[server] domain"));
    assert!(!link.contains(TOKEN));
    let path = link.as_str();
    let out = srv.run(&["web", "login-link", "--tg", "--bot", "cos"]);
    assert!(!out.status.success(), "{out:?}");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains("--tg") && err.contains("[server] domain"),
        "{err}"
    );

    let r = no_redirects()
        .get(&format!("{}{path}", srv.url))
        .call()
        .unwrap();
    assert_eq!(r.status(), 303);
    assert_eq!(r.header("location"), Some("/"));
    let set = r.header("set-cookie").unwrap().to_string();
    assert!(
        set.contains("Max-Age=2592000") && set.contains("HttpOnly"),
        "{set}"
    );
    let cookie = set.split(';').next().unwrap().to_string();
    let tasks = ureq::get(&format!("{}/api/tasks", srv.url))
        .set("Cookie", &cookie)
        .call()
        .unwrap();
    assert_eq!(tasks.status(), 200);
    // A session reads, never writes.
    let add = ureq::post(&format!("{}/api/tasks", srv.url))
        .set("Cookie", &cookie)
        .send_json(serde_json::json!({"labels": ["p"], "title": "t"}));
    assert!(matches!(add, Err(ureq::Error::Status(401, _))));

    // Once only; an unknown code neither.
    for p in [path.to_string(), "/login?code=bogus".to_string()] {
        match no_redirects().get(&format!("{}{p}", srv.url)).call() {
            Err(ureq::Error::Status(401, resp)) => {
                assert!(resp.header("set-cookie").is_none());
                assert!(resp
                    .into_string()
                    .unwrap()
                    .contains("already used or has expired"));
            }
            other => panic!("{p}: {other:?}"),
        }
    }

    // A code's life is 1m to 1h (expiry itself: `login.rs` unit tests).
    let mint = |ttl: i64| -> Result<Value, u16> {
        match ureq::post(&format!("{}/api/login-links", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(serde_json::json!({ "ttl": ttl }))
        {
            Ok(r) => Ok(r.into_json().unwrap()),
            Err(ureq::Error::Status(c, _)) => Err(c),
            Err(e) => panic!("{e}"),
        }
    };
    let v = mint(60).unwrap();
    let exp = time::OffsetDateTime::parse(
        v["expires_at"].as_str().unwrap(),
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap()
    .unix_timestamp();
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    assert!((55..=65).contains(&(exp - now)), "{v}");
    assert_eq!(mint(10), Err(400));
    assert_eq!(mint(7200), Err(400));
    // Minting needs the token.
    let anon = ureq::post(&format!("{}/api/login-links", srv.url)).send_json(serde_json::json!({}));
    assert!(matches!(anon, Err(ureq::Error::Status(401, _))));

    // The login page's token form signs in too; a wrong token does not.
    let form = |t: &str| -> u16 {
        match no_redirects()
            .post(&format!("{}/login", srv.url))
            .send_form(&[("token", t)])
        {
            Ok(r) => r.status(),
            Err(ureq::Error::Status(c, _)) => c,
            Err(e) => panic!("{e}"),
        }
    };
    assert_eq!(form(TOKEN), 303);
    assert_eq!(form("nope"), 401);
    assert_eq!(
        ureq::get(&format!("{}/login", srv.url))
            .call()
            .unwrap()
            .status(),
        200
    );
}

/// The pin's Web button opens `/bots/<name>?tab=board` (task 2044): a
/// browser with no session gets the sign-in page there, and signing in, by
/// the token form or a link minted with `--next`, lands on that page, never
/// on another host.
#[test]
fn signing_in_returns_to_the_page_that_asked() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\ndomain = \"axe.test\"\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    let board = "/bots/cos?tab=board";
    match no_redirects().get(&format!("{}{board}", srv.url)).call() {
        Err(ureq::Error::Status(401, r)) => {
            let page = r.into_string().unwrap();
            assert!(
                page.contains(r#"name="next" value="/bots/cos?tab=board""#),
                "{page}"
            );
            assert!(page.contains("brings you back to this page"), "{page}");
        }
        other => panic!("{other:?}"),
    }
    let form = |next: &str| {
        let r = no_redirects()
            .post(&format!("{}/login", srv.url))
            .send_form(&[("token", TOKEN), ("next", next)])
            .unwrap();
        assert_eq!(r.status(), 303);
        r.header("location").unwrap().to_string()
    };
    assert_eq!(form(board), board);
    assert_eq!(form("//evil.test/"), "/");
    assert_eq!(form("https://evil.test/"), "/");

    let out = srv.run(&["web", "login-link", "--bot", "cos", "--next", "board"]);
    assert!(out.status.success(), "{out:?}");
    let link = String::from_utf8(out.stdout).unwrap().trim().to_string();
    assert!(
        link.ends_with("&next=%2Fbots%2Fcos%3Ftab%3Dboard"),
        "{link}"
    );
    let path = link
        .strip_prefix("http://axe.test")
        .unwrap_or_else(|| panic!("{link}"));
    let r = no_redirects()
        .get(&format!("{}{path}", srv.url))
        .call()
        .unwrap();
    assert_eq!(r.header("location"), Some(board));
    let cookie = r
        .header("set-cookie")
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    // The used link in the browser it signed in goes on to the page.
    let again = no_redirects()
        .get(&format!("{}{path}", srv.url))
        .set("Cookie", &cookie)
        .call()
        .unwrap();
    assert_eq!(
        (again.status(), again.header("location")),
        (303, Some(board))
    );
    assert!(again.header("set-cookie").is_none());
    // Only a path on this server is minted.
    let bad = ureq::post(&format!("{}/api/login-links", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(serde_json::json!({"next": "https://evil.test/"}));
    assert!(matches!(bad, Err(ureq::Error::Status(400, _))));
}

/// `/healthz` must answer while a request waits on the DB (task 1587): a
/// write blocked behind another SQLite writer holds the shared connection, and
/// the accept loop must not wait for it. One runtime worker: a request that
/// waits on the DB on the runtime (its token check) would hold
/// it, however many cores the machine has.
#[test]
fn healthz_answers_while_the_db_is_busy() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(&config, "[server]\nworkers = 1\n").unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    common::seed_owner_bot(&srv.db, common::OWNER);
    let other = rusqlite::Connection::open(&srv.db).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    let add_url = format!("{}/api/tasks", srv.url);
    let writer = std::thread::spawn(move || {
        post(
            &add_url,
            Some(&format!("Bearer {TOKEN}")),
            r#"{"labels":["p"],"title":"t","owner":"bot:fixture"}"#,
        )
    });
    // Let the write take the connection and the housekeeping tick queue on it.
    std::thread::sleep(Duration::from_millis(1500));
    let started = std::time::Instant::now();
    let health = ureq::get(&format!("{}/healthz", srv.url))
        .timeout(Duration::from_secs(1))
        .call()
        .unwrap();
    assert_eq!(health.status(), 200);
    assert!(started.elapsed() < Duration::from_secs(1));
    other.execute_batch("COMMIT").unwrap();
    assert_eq!(writer.join().unwrap(), 201);
}

/// The owner views Telegram shows (`/status`, `/cost`, ...) are core
/// queries the API serves too (`GET /api/views/<view>`).
#[test]
fn owner_views_are_served_by_the_api() {
    let d = tempfile::tempdir().unwrap();
    let s = Server::start(d.path());
    std::fs::create_dir_all(d.path().join("ws/p")).ok();
    let f = d.path().join("bot.json");
    std::fs::write(&f, r#"{"name":"cos","labels":["p"]}"#).unwrap();
    s.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    let v = s.get("/api/views/status?bot=cos");
    assert_eq!(v["view"], "status");
    assert!(v["text"].as_str().unwrap().contains("cos"), "{v}");
    let r = s.request("/api/views/nope?bot=cos").call();
    assert!(r.is_err(), "an unknown view is refused");
}

/// A bot whose primary runtime the node reports limited shows its due wake
/// held until the limit ends, in `/status` and in the portal's bot reads
/// (`wake_hold`), not due now (task 3126).
#[test]
fn a_wake_held_by_a_limited_runtime_is_shown_held() {
    let d = tempfile::tempdir().unwrap();
    let s = Server::start(d.path());
    let f = d.path().join("bot.json");
    std::fs::write(&f, r#"{"name":"cos","agent":"claude"}"#).unwrap();
    s.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    // Its creation wake is due now.
    let post = |path: &str, body: Value| -> Value {
        ureq::post(&format!("{}{path}", s.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let reg = post(
        "/api/dispatcher/register",
        serde_json::json!({"protocol":axe::version::PROTOCOL,"id":"d1","generation":""}),
    );
    let until = axe::remote::epoch() + 2 * 86_400;
    let report = |state: &str, until: Option<i64>| {
        let list = serde_json::json!([{"name":"claude-1","harness":"claude-code","agent":"claude",
            "default_login":true,"state":state,"healthy":state == "ok","until":until,
            "out_of_credit":false,"quota":null,"in_use":0}]);
        post(
            "/api/dispatcher/admission",
            serde_json::json!({"id":"d1","generation":reg["generation"],
                "admission":{"runtimes":{"managed":true,"list":list}}}),
        );
    };
    report("limited", Some(until));
    let text = s.get("/api/views/status?bot=cos")["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        text.contains("Wake held until ") && text.contains("(runtime limited)"),
        "{text}"
    );
    assert!(!text.contains("Wake due now"), "{text}");
    let hold = serde_json::json!({"until": axe::bot::ts(until), "why": "runtime limited"});
    assert_eq!(s.get("/api/bots")[0]["wake_hold"], hold);
    assert_eq!(s.get("/api/bots/cos")["wake_hold"], hold);
    // Working again: due now, and no hold.
    report("ok", None);
    let text = s.get("/api/views/status?bot=cos")["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.contains("Wake due now"), "{text}");
    assert_eq!(s.get("/api/bots")[0]["wake_hold"], Value::Null);
}

/// `GET /api/tasks/states` says what the task and its event log say, names
/// the ids without a task, bounds a request, and needs the permission of the
/// single read.
#[test]
fn task_states_match_the_single_reads() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let owner = ["--owner", common::OWNER];
    for title in ["never ran", "done", "reopened", "running", "waits"] {
        srv.ok(&[&["task", "add", "--title", title][..], &owner].concat());
    }
    srv.ok(&["task", "done", "2"]);
    srv.ok(&["task", "done", "3"]);
    srv.ok(&["task", "set", "3", "--state", "pending"]);
    srv.ok(&["task", "wait", "5", "--on", "1", "--note", "n"]);
    let c = db::open(&srv.db).unwrap();
    for (task, kind) in [
        (2, "run_start"),
        (2, "run_end"),
        (4, "run_end"),
        (4, "run_start"),
    ] {
        c.execute(
            "INSERT INTO events (task_id, at, actor, kind) VALUES (?1, '2026-12-01T00:00:00Z', 't', ?2)",
            (task, kind),
        )
        .unwrap();
    }

    let got = srv.get("/api/tasks/states?ids=5,1,2,3,4,99,2");
    assert_eq!(got["missing"], serde_json::json!([99]));
    let tasks = got["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 5, "{got}");
    for (t, id) in tasks.iter().zip(1..) {
        let one = srv.get(&format!("/api/tasks/{id}"));
        let events = srv.get(&format!("/api/tasks/{id}/events"));
        for key in ["id", "state", "status", "updated_at"] {
            assert_eq!(t[key], one[key], "task {id}: {key}");
        }
        let last = |f: &dyn Fn(&Value) -> bool| {
            let events = events.as_array().unwrap();
            events
                .iter()
                .rev()
                .find(|e| f(e))
                .cloned()
                .unwrap_or_default()
        };
        let done = last(&|e| e["kind"] == "state" && e["to_value"] == "done");
        let run = last(&|e| e["kind"] == "run_start" || e["kind"] == "run_end");
        assert_eq!(t["done_at"], done["at"], "task {id}");
        assert_eq!(t["last_run_at"], run["at"], "task {id}");
        assert_eq!(t["run_live"], run["kind"] == "run_start", "task {id}");
        assert_eq!(t.as_object().unwrap().len(), 7, "nothing else: {t}");
    }
    assert!(tasks[1]["done_at"].is_string() && tasks[2]["done_at"].is_string());
    assert_eq!(tasks[3]["run_live"], true);
    assert_eq!(tasks[4]["status"], "blocked");

    let read = |path: &str, token: &str| {
        let auth = format!("Bearer {token}");
        let r = ureq::get(&format!("{}{path}", srv.url)).set("Authorization", &auth);
        match r.call() {
            Ok(r) => (r.status(), Value::Null),
            Err(ureq::Error::Status(code, r)) => (code, r.into_json().unwrap()),
            Err(e) => panic!("{path}: {e}"),
        }
    };
    let ids = |n: usize| vec!["1"; n].join(",");
    let states = |ids: &str| format!("/api/tasks/states?ids={ids}");
    assert_eq!(read(&states(&ids(500)), TOKEN).0, 200);
    for bad in [ids(501), "1,x".into(), String::new()] {
        assert_eq!(read(&states(&bad), TOKEN).0, 400, "{bad}");
    }
    assert_eq!(read("/api/tasks/states", TOKEN).0, 400);
    // A key without the permission: the same answer as for one task.
    let body = serde_json::json!({"label": "stats", "role": "roles/stats.reader"});
    let made: Value = ureq::post(&format!("{}/api/tokens", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
        .unwrap()
        .into_json()
        .unwrap();
    let stats = made["secret"].as_str().unwrap();
    let refused = read(&states("1,99"), stats);
    assert_eq!(refused.0, 403);
    assert_eq!(refused, read("/api/tasks/1", stats));
    assert_eq!(read(&states("1"), "wrong").0, 401);
}
