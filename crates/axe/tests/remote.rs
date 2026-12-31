mod common;
use axe::{db, remote};
use common::{Server, TOKEN};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn wait(mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !f() {
        assert!(Instant::now() < until, "condition timed out");
        std::thread::sleep(Duration::from_millis(50));
    }
}
/// The server reads this error to make a node that is too old register again.
#[test]
fn an_unknown_operation_is_refused_by_name() {
    let dir = tempfile::tempdir().unwrap();
    let c = db::open(&dir.path().join("db")).unwrap();
    let reg = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let req = json!({"dispatcher":"one","generation":reg["generation"],"operation_id":"a","op":"nope","body":{}});
    let err = remote::operation(&c, &req).unwrap_err();
    assert!(
        err.downcast_ref::<remote::UnknownOperation>().is_some(),
        "{err:#}"
    );
    assert!(format!("{err:#}").contains("nope"), "{err:#}");
}

#[test]
fn operations_are_atomic_replayable_and_fenced() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("db")).unwrap();
    common::add_task(
        &mut c,
        &db::Actor::new("human"),
        &db::NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        },
    )
    .unwrap();
    let reg = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let generation = reg["generation"].clone();
    assert_eq!(
        remote::register(&c, &json!({"id":"one","generation":""})).unwrap(),
        reg
    );
    let request = |id: &str, op: &str, body: Value| json!({"dispatcher":"one","generation":generation,"operation_id":id,"op":op,"body":common::dispatched(&c, "one", op, body)});
    let q = request("claim", "claim", json!({"claim":"dispatch:c","max_runs":3}));
    let a = remote::operation(&c, &q).unwrap();
    assert_eq!(a, remote::operation(&c, &q).unwrap());
    assert_eq!(db::get_task(&c, 1).unwrap().runs, 1);
    assert!(remote::operation(&c, &request("claim", "claim", json!({"claim":"other"}))).is_err());
    // prepare saves the task's single session row.
    let session = json!({"agent":"a","session_id":"s1","resume_count":0});
    let prep = request(
        "prepare",
        "prepare",
        json!({"task":1,"claim":"dispatch:c","agent":"a","mode":"fresh","session_id":"s1","log":"/remote/log","session":session}),
    );
    let id = remote::operation(&c, &prep).unwrap();
    assert_eq!(id, remote::operation(&c, &prep).unwrap());
    let stored = db::session(&c, 1).unwrap().unwrap();
    assert_eq!(
        (stored.agent.as_str(), stored.session_id.as_str()),
        ("a", "s1")
    );
    assert_eq!(
        remote::operation(&c, &request("session", "session", json!({"task":1}))).unwrap()
            ["session_id"],
        "s1"
    );
    let start = request("start", "started", json!({"run":id}));
    remote::operation(&c, &start).unwrap();
    remote::operation(&c, &start).unwrap();
    let finish = request(
        "finish",
        "finish",
        json!({"run":id,"code":0,"resumed":false,"note":"test exit","event":{}}),
    );
    remote::operation(&c, &finish).unwrap();
    remote::operation(&c, &finish).unwrap();
    let events = db::events(&c, 1).unwrap();
    for kind in ["claimed", "run_start", "run_end"] {
        assert_eq!(events.iter().filter(|e| e.kind == kind).count(), 1);
    }
    let run = db::get_run(&c, id.as_i64().unwrap()).unwrap();
    assert_eq!((run.agent.as_str(), run.mode.as_str()), ("a", "fresh"));
    let mut stale = q.clone();
    stale["generation"] = json!("stale");
    assert!(remote::operation(&c, &stale).is_err());
    // Another node registers beside it (multi-node, v47); this node's own
    // live lease is never taken over by a new generation.
    assert!(remote::register(&c, &json!({"id":"two","generation":""})).is_ok());
    assert!(remote::register(&c, &json!({"id":"one","generation":"other"})).is_err());
}

#[test]
fn prepare_without_a_session_clears_the_stored_one() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("db")).unwrap();
    common::add_task(
        &mut c,
        &db::Actor::new("human"),
        &db::NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        },
    )
    .unwrap();
    db::save_session(
        &c,
        1,
        &db::Session {
            agent: "a".into(),
            session_id: "old".into(),
            resume_count: 2,
        },
    )
    .unwrap();
    let r = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let request = |id: &str, op: &str, body: Value| json!({"dispatcher":"one","generation":r["generation"],"operation_id":id,"op":op,"body":common::dispatched(&c, "one", op, body)});
    remote::operation(
        &c,
        &request("claim", "claim", json!({"claim":"dispatch:c"})),
    )
    .unwrap();
    // A JSONL agent's fresh run has no session id until it exits.
    remote::operation(
        &c,
        &request(
            "prepare",
            "prepare",
            json!({"task":1,"claim":"dispatch:c","agent":"a","mode":"fresh","log":"/l","session":null}),
        ),
    )
    .unwrap();
    assert!(db::session(&c, 1).unwrap().is_none());
}

#[test]
fn expired_lease_does_not_requeue_or_allow_replacement_of_live_work() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("db")).unwrap();
    common::add_task(
        &mut c,
        &db::Actor::new("human"),
        &db::NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        },
    )
    .unwrap();
    let r = remote::register(&c, &json!({"id":"a","generation":""})).unwrap();
    remote::operation(&c,&json!({"dispatcher":"a","generation":r["generation"],"operation_id":"q","op":"claim","body":common::dispatched(&c, "a", "claim", json!({"claim":"dispatch:c"}))})).unwrap();
    c.execute("UPDATE dispatcher SET expires=0", []).unwrap();
    // Its expired lease is not replaced while its claim is unresolved; another
    // node registers beside it but never takes the claimed task.
    assert!(remote::register(&c, &json!({"id":"a","generation":"new"})).is_err());
    let b = remote::register(&c, &json!({"id":"b","generation":""})).unwrap();
    let claim = remote::operation(&c,&json!({"dispatcher":"b","generation":b["generation"],"operation_id":"qb","op":"claim","body":{"task":1,"claim":"dispatch:b","fence":0}})).unwrap();
    assert_eq!(claim, json!("None"));
    assert_eq!(db::get_task(&c, 1).unwrap().state, "in_progress");
    remote::reconcile(
        &c,
        &json!({"id":"a","generation":r["generation"],"note":"operator stopped old worker"}),
    )
    .unwrap();
    assert_eq!(db::get_task(&c, 1).unwrap().state, "escalated");
    assert!(remote::register(&c, &json!({"id":"a","generation":"new"})).is_ok());
}

#[test]
fn separate_dispatcher_serves_logs_and_server_never_spawns() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    let worker = dir.path().join("worker");
    std::fs::create_dir_all(worker.join("p")).unwrap();
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={ws:?}
log_dir={logs:?}
poll_seconds=1
[agents.fixture]
harness = "claude-code"
cmd=["sh","-c","echo first; sleep 2; echo second"]
"#,
            ws = worker.to_str().unwrap(),
            logs = worker.join("logs").to_str().unwrap()
        ),
    )
    .unwrap();
    let s = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "test",
    ]);
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(s.get("/api/tasks/1")["state"], "pending");
    let d = s.dispatcher(&[], &[]);
    wait(|| !s.get("/api/runs").as_array().unwrap().is_empty());
    wait(|| {
        s.get("/api/runs/1/log")["page"]["lines"]
            .as_array()
            .is_some_and(|l| !l.is_empty())
    });
    wait(|| s.get("/api/runs/1/log")["log_complete"] == true);
    let log = s.get("/api/runs/1/log");
    assert!(log["page"]["lines"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["text"] == "second"));
    // Stopped, not killed: the node below must start without reconciling.
    d.stop();
    wait(|| s.get("/api/runs/1/log")["retryable"] == true);
    let _d = s.dispatcher(&[], &[]);
    wait(|| s.get("/api/runs/1/log")["page"].is_object());
}

#[test]
fn crashed_dispatcher_requires_reconciliation_then_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    let worker = dir.path().join("worker");
    std::fs::create_dir_all(worker.join("p")).unwrap();
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={ws:?}
log_dir={logs:?}
poll_seconds=1
[agents.fixture]
harness = "claude-code"
cmd=["sh","-c","sleep 30"]
"#,
            ws = worker.to_str().unwrap(),
            logs = worker.join("logs").to_str().unwrap()
        ),
    )
    .unwrap();
    let s = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "test",
    ]);
    let mut d = s.dispatcher(&[], &[]);
    wait(|| s.get("/api/runs")[0]["started_at"].is_string());
    // The server records the run before the node journals it open; a crash
    // in between leaves a clean journal, so wait for the journal entry.
    let journal = worker.join("logs/.dispatcher/journal.json");
    wait(|| {
        std::fs::read(&journal)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|j| j["logs"]["1"]["finished"] == false)
    });
    // A crash leaves the claim and run unresolved on the server. The run
    // (`sleep 30`) outlasts any slow poll above, so it is still in flight
    // here: one that ended first leaves a clean journal or no claim.
    d.0.kill().unwrap();
    d.0.wait().unwrap();
    let refused = s.dispatcher(&["--once"], &[]).wait();
    assert!(!refused.status.success(), "{refused:?}");
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(
        stderr.contains("axe node --reconcile-note '<note>'")
            && stderr.contains("the server is not newer"),
        "{stderr}"
    );
    assert_eq!(s.get("/api/tasks/1")["state"], "in_progress");
    let reconciled = s
        .dispatcher(&["--reconcile-note", "old worker stopped"], &[])
        .wait();
    assert!(reconciled.status.success(), "{reconciled:?}");
    let task = s.get("/api/tasks/1");
    assert_eq!(task["state"], "escalated");
    let run = &s.get("/api/runs")[0];
    assert!(run["ended_at"].is_string());
    assert_eq!(run["end_reason"], "reconciled");
    let log = s.ok(&["task", "log", "1"]);
    assert!(log.contains(r#""end_reason":"reconciled""#), "{log}");
    let restarted = s.dispatcher(&["--once"], &[]).wait();
    assert!(restarted.status.success(), "{restarted:?}");
}

/// A copy of a node's folder, whose last stop was not reported, starts while
/// the node itself runs work: it is refused, and settles nothing of that.
#[test]
fn a_copy_of_a_live_node_settles_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    let (live, copy) = (dir.path().join("live"), dir.path().join("copy"));
    std::fs::create_dir_all(live.join("p")).unwrap();
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={live:?}
log_dir={logs:?}
poll_seconds=1
[agents.fixture]
harness = "claude-code"
cmd=["sh","-c","sleep 30"]
"#,
            logs = live.join("logs"),
        ),
    )
    .unwrap();
    let s = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "test",
    ]);
    let _d = s.dispatcher(&[], &[]);
    let journal = |at: &std::path::Path| -> Option<Value> {
        let text = std::fs::read(at.join("logs/.dispatcher/journal.json")).ok()?;
        serde_json::from_slice(&text).ok()
    };
    wait(|| journal(&live).is_some_and(|j| j["logs"]["1"]["finished"] == false));

    let mut j = journal(&live).unwrap();
    j["stopped"] = json!(true);
    std::fs::create_dir_all(copy.join("logs/.dispatcher")).unwrap();
    std::fs::write(copy.join("logs/.dispatcher/journal.json"), j.to_string()).unwrap();
    let config = std::fs::read_to_string(&cfg).unwrap();
    let copied = dir.path().join("copy.toml");
    let (from, to) = (live.join("logs"), copy.join("logs"));
    let config = config.replace(from.to_str().unwrap(), to.to_str().unwrap());
    std::fs::write(&copied, config).unwrap();
    let refused = s
        .dispatcher(&["--once"], &[("AXE_CONFIG", copied.to_str().unwrap())])
        .wait();
    assert!(!refused.status.success(), "{refused:?}");
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(stderr.contains("409"), "{stderr}");
    assert_eq!(s.get("/api/tasks/1")["state"], "in_progress");
    assert!(s.get("/api/runs")[0]["ended_at"].is_null());
    // Nothing of the copy ran, so it may settle once it is alone.
    assert_eq!(journal(&copy).unwrap()["stopped"], true);
}

/// `dispatch_ops` is a replay cache (store doc harvis/docs/decisions/axe-retention.md):
/// a stored reply carries its time, the replay compares op and body, activity
/// overwrites are not kept, a resend past the guard is refused (409), and
/// `expire_replays` drops rows past the hour and rows with no time.
#[test]
fn replay_cache_expires_and_guards_old_resends() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("db")).unwrap();
    common::add_task(
        &mut c,
        &db::Actor::new("human"),
        &db::NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        },
    )
    .unwrap();
    let reg = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let generation = reg["generation"].clone();
    let now = remote::epoch();
    let request = |id: &str, op: &str, body: Value, sent: i64| json!({"dispatcher":"one","generation":generation,"operation_id":id,"op":op,"body":common::dispatched(&c, "one", op, body),"sent_at":sent});
    let rows = |c: &rusqlite::Connection| -> i64 {
        c.query_row("SELECT count(*) FROM dispatch_ops", [], |r| r.get(0))
            .unwrap()
    };
    // A write is kept with its time; a resend replays it.
    let q = request(
        "claim",
        "claim",
        json!({"claim":"dispatch:c","max_runs":3}),
        now,
    );
    let first = remote::operation(&c, &q).unwrap();
    assert_eq!(first, remote::operation(&c, &q).unwrap());
    let at: i64 = c
        .query_row(
            "SELECT json_extract(request,'$.at') FROM dispatch_ops WHERE id='claim'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!((at - now).abs() < 5, "{at} vs {now}");
    // Its replay holds past the guard: the row still answers.
    let mut late = q.clone();
    late["sent_at"] = json!(now - remote::REPLAY_GUARD_SECS - 60);
    assert_eq!(first, remote::operation(&c, &late).unwrap());
    // Same id, other body: refused.
    let other = request("claim", "claim", json!({"claim":"dispatch:x"}), now);
    let e = remote::operation(&c, &other).unwrap_err();
    assert!(e.to_string().contains("reused"), "{e:#}");
    // A new op sent before the guard, with no row: 409 OperationExpired,
    // nothing applied.
    let prep = |id: &str, sent: i64| {
        request(
            id,
            "prepare",
            json!({"task":1,"claim":"dispatch:c","agent":"a","mode":"fresh","log":"/l","session":null}),
            sent,
        )
    };
    let e = remote::operation(&c, &prep("old", now - remote::REPLAY_GUARD_SECS - 60)).unwrap_err();
    assert!(
        e.downcast_ref::<remote::OperationExpired>().is_some(),
        "{e:#}"
    );
    assert!(db::get_task(&c, 1).unwrap().state == "in_progress");
    let runs: i64 = c
        .query_row("SELECT count(*) FROM runs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(runs, 0);
    // Inside the guard it applies; a node with no `sent_at` is not guarded.
    let run = remote::operation(&c, &prep("fresh", now - 60)).unwrap();
    let mut legacy = request("start", "started", json!({"run":run}), 0);
    legacy.as_object_mut().unwrap().remove("sent_at");
    remote::operation(&c, &legacy).unwrap();
    // Activity overwrites are applied but not kept, even when old.
    let before = rows(&c);
    let act = request(
        "act",
        "activity",
        json!({"run":run,"activity":"busy"}),
        now - 2 * remote::REPLAY_SECS,
    );
    remote::operation(&c, &act).unwrap();
    assert_eq!(rows(&c), before);
    assert!(!remote::journaled("activity") && !remote::journaled("bot_activity"));
    assert!(remote::journaled("finish") && !remote::journaled("task"));
    // Expiry: rows past the hour and rows with no time go; fresh rows stay.
    c.execute(
        "INSERT INTO dispatch_ops(id,dispatcher,request,response) VALUES
         ('legacy','one','{\"op\":\"claim\",\"body\":{}}','null'),
         ('stale','one',json_object('op','claim','at',?1),'null'),
         ('cli:old','cli',json_object('at',?1,'fingerprint','f'),'')",
        [now - remote::REPLAY_SECS - 1],
    )
    .unwrap();
    let kept = rows(&c) - 3;
    assert_eq!(remote::expire_replays(&c, now, 2).unwrap(), 2);
    assert_eq!(remote::expire_replays(&c, now, 2).unwrap(), 1);
    assert_eq!(remote::expire_replays(&c, now, 2).unwrap(), 0);
    assert_eq!(rows(&c), kept);
    assert_eq!(first, remote::operation(&c, &q).unwrap());
    // An hour on, every row is gone: an hour after the last row was written
    // (rows carry the clock at write time, which can be past `now` on a
    // slow runner).
    remote::expire_replays(&c, remote::epoch() + remote::REPLAY_SECS + 1, 100).unwrap();
    assert_eq!(rows(&c), 0);
}
