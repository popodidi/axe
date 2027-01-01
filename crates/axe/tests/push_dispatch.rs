//! Push dispatch and fencing (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, Phase 1): a
//! registered node is offered work over its link,
//! each offer under a new fence (`axe_core::lease`), and every run operation
//! naming an old fence is refused. Stand-in nodes on a raw WebSocket drive
//! the frames; one test runs the real node end to end.
mod common;

use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;

type Ws = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>;

/// The config: agent `fixture` marks its task done, `botrun` (bots) exits.
fn config(dir: &Path) -> std::path::PathBuf {
    let worker = dir.join("worker.sh");
    std::fs::write(
        &worker,
        "#!/bin/sh\n\"$AXE_BIN\" task set \"$AXE_TASK\" --state done --note finished\n",
    )
    .unwrap();
    let extra = format!(
        "[agents.fixture]\nharness = \"claude-code\"\nsession = \"preset\"\n\
         cmd = [\"sh\", {w:?}, \"--session-id\", \"{{session_id}}\", \"{{prompt}}\"]\n\
         resume_cmd = [\"sh\", {w:?}, \"--resume\", \"{{session_id}}\", \"{{prompt}}\"]\n",
        w = worker.to_str().unwrap()
    );
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(dir.join("p")).unwrap();
    let bot = dir.join("bot.sh");
    std::fs::write(
        &bot,
        format!(
            "#!/bin/sh\necho \"node=$AXE_NODE\" >> {}/bot-runs\n",
            dir.display()
        ),
    )
    .unwrap();
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            "workspace_root = {ws:?}\nlog_dir = {logs:?}\npoll_seconds = 1\n\
             [pool]\ntotal = 2\n\
             [agents.botrun]\ncmd = [\"sh\", {bot:?}, \"{{prompt}}\"]\nbot_args = [\"--bot\"]\n{extra}",
            ws = ws.to_str().unwrap(),
            logs = dir.join("logs").to_str().unwrap(),
            bot = bot.to_str().unwrap(),
        ),
    )
    .unwrap();
    cfg
}

fn start(dir: &Path, env: &[(&str, &str)]) -> Server {
    let cfg = config(dir);
    Server::start_with(dir, &cfg, Some(TOKEN), &[], env)
}

fn post(srv: &Server, path: &str, body: Value) -> Result<Value, (u16, String)> {
    ureq::post(&format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
        .map(|r| r.into_json().unwrap())
        .map_err(|e| match e {
            ureq::Error::Status(code, r) => (code, r.into_string().unwrap()),
            e => (0, e.to_string()),
        })
}

/// A stand-in push node (`n1` unless named): its id, generation and link.
struct Node {
    id: String,
    generation: String,
    ws: Ws,
}

impl Node {
    fn connect(srv: &Server) -> Node {
        Node::connect_as(srv, "n1")
    }

    fn connect_as(srv: &Server, id: &str) -> Node {
        let reg = post(
            srv,
            "/api/dispatcher/register",
            json!({"protocol":axe::version::PROTOCOL,"id":id,"generation":"","relay_ids":true}),
        )
        .unwrap();
        let generation = reg["generation"].as_str().unwrap().to_string();
        Node::link_as(srv, id, generation)
    }

    /// Opens (or reopens) the link of generation `generation`.
    fn link(srv: &Server, generation: String) -> Node {
        Node::link_as(srv, "n1", generation)
    }

    fn link_as(srv: &Server, id: &str, generation: String) -> Node {
        let mut request = format!(
            "ws://{}/api/dispatcher/connect?id={id}&generation={generation}",
            srv.url.trim_start_matches("http://")
        )
        .into_client_request()
        .unwrap();
        request
            .headers_mut()
            .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (ws, _) = tungstenite::connect(request).unwrap();
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
            s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        }
        Node {
            id: id.to_string(),
            generation,
            ws,
        }
    }

    /// Whether a frame of kind `kind` arrives within `secs` (answering
    /// everything else as [`Node::next`] does, offers `busy`).
    fn gets(&mut self, kind: &str, secs: u64) -> Option<Value> {
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = self.ws.get_ref() {
            s.set_read_timeout(Some(Duration::from_millis(200)))
                .unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(secs);
        let mut found = None;
        while found.is_none() && Instant::now() < deadline {
            let m = match self.ws.read() {
                Ok(m) => m,
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                Err(e) => panic!("link: {e}"),
            };
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            if q["kind"] == kind {
                found = Some(q);
                break;
            }
            let mut reply = json!({"ok":true});
            if let Some(rid) = q.get("rid") {
                reply["rid"] = rid.clone();
            }
            if q["kind"] == "dispatch_task" || q["kind"] == "dispatch_bot" {
                reply = json!({"rid":q["rid"],"status":"busy"});
            }
            self.send(reply);
        }
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = self.ws.get_ref() {
            s.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
        }
        found
    }

    fn send(&mut self, v: Value) {
        self.ws
            .send(tungstenite::Message::text(v.to_string()))
            .unwrap();
    }

    fn telemetry(&mut self, tasks: i64, bots: i64) {
        self.send(json!({"kind":"node_telemetry","telemetry":{
            "tasks_free":tasks,"bots_free":bots,"tasks":tasks>0,"bots":bots>0}}));
    }

    /// The next frame of kind `kind`, answering every other query `ok`.
    fn next(&mut self, kind: &str) -> Value {
        loop {
            let m = self.ws.read().unwrap();
            if !m.is_text() {
                continue;
            }
            let q: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
            if q["kind"] == kind {
                return q;
            }
            let mut reply = json!({"ok":true});
            if let Some(rid) = q.get("rid") {
                reply["rid"] = rid.clone();
            }
            if q["kind"] == "dispatch_task" || q["kind"] == "dispatch_bot" {
                reply = json!({"rid":q["rid"],"status":"busy"});
            }
            self.send(reply);
        }
    }

    /// Reports runtimes `list` (name, healthy) to the server, as a node's
    /// admission report does.
    fn report_runtimes(&self, srv: &Server, list: &[(&str, bool)]) {
        let runtimes: Vec<Value> = list
            .iter()
            .map(|(name, healthy)| {
                json!({"name": name, "harness": "claude-code", "agent": "claude",
                    "healthy": healthy, "state": if *healthy { "ok" } else { "needs_login" }})
            })
            .collect();
        post(
            srv,
            "/api/dispatcher/admission",
            json!({"id": self.id, "generation": self.generation,
                "admission": {"runtimes": {"list": runtimes}}}),
        )
        .unwrap();
    }

    /// How many offers of kind `kind` arrive within `d`, each answered
    /// `status` at once.
    fn refuse_all(&mut self, kind: &str, status: &str, d: Duration) -> usize {
        let end = Instant::now() + d;
        let mut n = 0;
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            if let Some(q) = self.gets(kind, left.as_secs_f64().ceil() as u64) {
                self.answer(&q, status);
                n += 1;
            }
        }
        n
    }

    fn answer(&mut self, q: &Value, status: &str) {
        self.send(json!({"rid":q["rid"],"status":status}));
    }

    fn op(&self, srv: &Server, op: &str, body: Value) -> Result<Value, (u16, String)> {
        post(
            srv,
            "/api/dispatcher/operation",
            json!({"dispatcher":self.id,"generation":self.generation,
                "operation_id":uuid::Uuid::new_v4().to_string(),"op":op,"body":body}),
        )
    }
}

fn stale(r: Result<Value, (u16, String)>) {
    match r {
        Err((409, text)) => assert!(text.contains("stale_fence"), "{text}"),
        other => panic!("expected a stale fence, got {other:?}"),
    }
}

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < deadline, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn add_task(srv: &Server) {
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        "pushed",
    ]);
}

fn add_bot(srv: &Server, dir: &Path) {
    let spec = dir.join("bot.json");
    std::fs::write(
        &spec,
        json!({"name":"b1","labels":["p"],"agent":"botrun","identity":"I",
            "conduct":"C","notes":"","nudge_after":null})
        .to_string(),
    )
    .unwrap();
    srv.ok(&["bot", "add", "--file", spec.to_str().unwrap()]);
}

/// Bot run `run`'s `(ended, stop_reason)` and how many of its bot's wakes
/// wait undelivered, read from the server's database.
fn bot_run(srv: &Server, run: i64) -> (bool, Option<String>, i64) {
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c.query_row(
        "SELECT ended_at IS NOT NULL, stop_reason, \
         (SELECT COUNT(*) FROM bot_wakes w WHERE w.bot_id=r.bot_id AND w.run_id IS NULL) \
         FROM bot_runs r WHERE id=?1",
        [run],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .unwrap()
}

fn fenced(srv: &Server, run: i64) -> bool {
    bot_run(srv, run).1.as_deref() == Some("fenced")
}

/// A node with no room is offered nothing (the scheduler does not even look
/// up the ready work then, task 4276) and gets the work once it tells room.
#[test]
fn a_full_node_gets_work_once_it_tells_room() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let mut n = Node::connect(&srv);
    n.telemetry(0, 0);
    add_task(&srv);
    assert!(
        n.gets("dispatch_task", 2).is_none(),
        "offered to a full node"
    );
    n.telemetry(1, 0);
    let offer = n
        .gets("dispatch_task", 10)
        .expect("offered once it has room");
    assert_eq!(offer["work"]["id"], 1, "{offer}");
}

/// A refused offer is offered again under a higher fence; a claim or run
/// operation naming the old fence is refused, the current one applies.
#[test]
fn a_nack_reoffers_under_a_new_fence_and_old_fences_are_refused() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let mut n = Node::connect(&srv);
    n.telemetry(1, 0);
    add_task(&srv);
    let first = n.next("dispatch_task");
    assert_eq!(first["work"]["id"], 1, "{first}");
    let f1 = first["fence_token"].as_i64().unwrap();
    n.answer(&first, "busy");
    let second = n.next("dispatch_task");
    let f2 = second["fence_token"].as_i64().unwrap();
    assert!(f2 > f1, "{f1} then {f2}");
    n.answer(&second, "accepted");
    let old = n
        .op(
            &srv,
            "claim",
            json!({"task":1,"claim":"dispatch:c1","fence":f1}),
        )
        .unwrap();
    assert_eq!(old, json!("None"));
    let claimed = n
        .op(
            &srv,
            "claim",
            json!({"task":1,"claim":"dispatch:c1","fence":f2}),
        )
        .unwrap();
    assert!(claimed.get("Claimed").is_some(), "{claimed}");
    stale(n.op(
        &srv,
        "prepare",
        json!({"task":1,"claim":"dispatch:c1","agent":"fixture","mode":"new","log":"/unused","fence":f1}),
    ));
    let run = n
        .op(
            &srv,
            "prepare",
            json!({"task":1,"claim":"dispatch:c1","agent":"fixture","mode":"new","log":"/unused","fence":f2}),
        )
        .unwrap();
    let run = run.as_i64().unwrap_or_else(|| run["run"].as_i64().unwrap());
    stale(n.op(
        &srv,
        "activity",
        json!({"run":run,"activity":"x","fence":f1}),
    ));
    n.op(
        &srv,
        "activity",
        json!({"run":run,"activity":"x","fence":f2}),
    )
    .unwrap();
}

/// A wake its node refuses for want of a healthy runtime is offered again
/// after a growing delay, not on every pass; the runtime's recovery ends
/// the delay.
#[test]
fn refused_work_waits_and_the_runtimes_recovery_ends_the_wait() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let mut n = Node::connect(&srv);
    add_bot(&srv, t.path());
    n.report_runtimes(&srv, &[("botrun", false)]);
    n.telemetry(0, 1);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "go"]);
    // Offered at about 0, 1, 3 and 7 s; the next is due at 15 s.
    let offers = n.refuse_all("dispatch_bot", "runtime_unhealthy", Duration::from_secs(9));
    println!("offers in 9 s: {offers}");
    assert!((3..=5).contains(&offers), "{offers} offers in 9 s");
    n.report_runtimes(&srv, &[("botrun", true)]);
    assert!(
        n.gets("dispatch_bot", 3).is_some(),
        "the healthy runtime gets the wake at once"
    );
}

/// Work one node refused goes to the next allowed node at once, and the
/// first one is not asked again meanwhile.
#[test]
fn refused_work_goes_to_another_allowed_node_at_once() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let mut n1 = Node::connect_as(&srv, "n1");
    add_bot(&srv, t.path());
    let mut n2 = Node::connect_as(&srv, "n2");
    srv.ok(&["bot", "set", "b1", "--allow-node", "n2", "--why", "two"]);
    n1.telemetry(0, 1);
    n2.telemetry(0, 1);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "go"]);
    let offer = n1.next("dispatch_bot");
    n1.answer(&offer, "runtime_unhealthy");
    let offer = n2.gets("dispatch_bot", 3).expect("n2 is tried at once");
    assert_eq!(offer["work"]["bot"], "b1", "{offer}");
}

/// Task run `run`'s `(ended, end_reason)`, read from the server's database.
fn task_run(srv: &Server, run: i64) -> (bool, Option<String>) {
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c.query_row(
        "SELECT ended_at IS NOT NULL, end_reason FROM runs WHERE id=?1",
        [run],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .unwrap()
}

/// Takes pushed task `task`'s offer, claims it and prepares its run;
/// returns `(fence, run)`.
fn pushed_run(srv: &Server, n: &mut Node, task: i64) -> (i64, i64) {
    let offer = n.next("dispatch_task");
    assert_eq!(offer["work"]["id"], task, "{offer}");
    let f = offer["fence_token"].as_i64().unwrap();
    n.answer(&offer, "accepted");
    let claim = format!("dispatch:{task}");
    let claimed = n
        .op(srv, "claim", json!({"task":task,"claim":claim,"fence":f}))
        .unwrap();
    assert!(claimed.get("Claimed").is_some(), "{claimed}");
    let run = n
        .op(
            srv,
            "prepare",
            json!({"task":task,"claim":claim,"agent":"fixture","mode":"new","log":"/unused","fence":f}),
        )
        .unwrap();
    (
        f,
        run.as_i64().unwrap_or_else(|| run["run"].as_i64().unwrap()),
    )
}

/// An agent moves its task on (`axe task wait`) before its process exits:
/// the claim ends, but the run's lease must outlive the lease TTL and the
/// sweep so the node's finish at that fence still ends the run (task 4212:
/// the refused finish left the run "live" forever).
#[test]
fn a_run_whose_agent_moved_its_task_on_still_finishes() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(
        t.path(),
        &[
            ("AXE_LEASE_TTL_SECONDS", "1"),
            ("AXE_REATTACH_GRACE_SECONDS", "0"),
        ],
    );
    let mut n = Node::connect(&srv);
    n.telemetry(1, 0);
    add_task(&srv);
    let (f, run) = pushed_run(&srv, &mut n, 1);
    srv.ok(&["task", "wait", "1", "--for", "15m", "--note", "check later"]);
    // Past the lease TTL and at least one sweep (every 5 s).
    std::thread::sleep(Duration::from_secs(7));
    n.op(
        &srv,
        "activity",
        json!({"run":run,"activity":"x","fence":f}),
    )
    .unwrap();
    n.op(
        &srv,
        "finish",
        json!({"run":run,"code":0,"resumed":false,"note":"session exited","event":{},"fence":f}),
    )
    .unwrap();
    assert_eq!(task_run(&srv, run), (true, Some("exit".into())));
    // The run's end lets the lease go.
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    let leases: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM work_leases WHERE work_kind='task'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(leases, 0);
}

/// A node's reattach report lists every task run it still runs: its other
/// open runs end `reconciled` (a claimed task escalates), the listed ones
/// go on.
#[test]
fn a_reattach_report_ends_the_runs_the_node_no_longer_runs() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(
        t.path(),
        &[
            ("AXE_REATTACH_GRACE_SECONDS", "0"),
            ("AXE_UNREPORTED_GRACE_SECONDS", "0"),
        ],
    );
    let mut n = Node::connect(&srv);
    n.telemetry(1, 0);
    add_task(&srv);
    let (f1, kept) = pushed_run(&srv, &mut n, 1);
    add_task(&srv);
    n.telemetry(1, 0);
    let (_, gone) = pushed_run(&srv, &mut n, 2);
    // Past the (zeroed) grace: it counts whole seconds since the run started.
    std::thread::sleep(Duration::from_secs(2));
    n.send(
        json!({"kind":"reattach_runs","runs":[{"kind":"task","run":kept,"fence":f1}],
        "open_tasks":[kept]}),
    );
    wait("the unreported run ends", 30, || task_run(&srv, gone).0);
    assert_eq!(task_run(&srv, gone), (true, Some("reconciled".into())));
    assert_eq!(task_run(&srv, kept), (false, None));
    let log = srv.ok(&["task", "log", "2"]);
    assert!(log.contains("run_end"), "{log}");
    assert!(log.contains("-> escalated"), "{log}");
    // A report without the list (an older node) ends nothing.
    n.send(json!({"kind":"reattach_runs","runs":[]}));
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(task_run(&srv, kept), (false, None));
}

/// A run that got its token within the grace goes on, however long ago it
/// was made: the report that does not name it may be older. A bot's token
/// for a run of the same number does not count.
#[test]
fn a_report_older_than_a_runs_token_does_not_end_it() {
    use axe::{db, remote};
    let grace = remote::UNREPORTED_GRACE_SECS;
    // The token's context, and how long after it the report came.
    let ended = |context: Option<&str>, after: i64| {
        let t = tempfile::tempdir().unwrap();
        let mut conn = db::open(&t.path().join("db")).unwrap();
        let task = db::NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        };
        common::add_task(&mut conn, &db::Actor::new("human"), &task).unwrap();
        let reg = remote::register(&conn, &json!({"id": "d", "generation": ""})).unwrap();
        let op = |name: &str, body: Value| {
            let body = common::dispatched(&conn, "d", name, body);
            let id = uuid::Uuid::new_v4().to_string();
            let v = json!({"dispatcher": "d", "generation": reg["generation"],
                "operation_id": id, "op": name, "body": body});
            remote::operation(&conn, &v).unwrap()
        };
        op("claim", json!({"claim": "dispatch:test"}));
        let prepare = json!({"task": 1, "claim": "dispatch:test", "agent": "a", "mode": "fresh",
            "log": "/unused"});
        let run = op("prepare", prepare).as_i64().unwrap();
        op("run_token", json!({"task": 1, "run": run}));
        // Long after the run was made.
        let token = remote::epoch() + 10 * grace;
        let set = "UPDATE tokens SET created_at=?1, context_id=?2 WHERE run_id=?3";
        let n = conn.execute(set, rusqlite::params![token, context, run]);
        assert_eq!(n.unwrap(), 1);
        let ended = remote::end_unreported_runs(&conn, "d", &[], token + after).unwrap();
        ended == [run]
    };
    assert!(!ended(Some("task:1"), 0));
    assert!(!ended(Some("task:1"), grace - 1));
    assert!(ended(Some("task:1"), grace));
    assert!(ended(None, 0));
}

/// A run whose end the server never took (its node's `finish` was refused
/// or lost, task 4288) ends `reconciled` while the node stays connected:
/// the real node reports its open task runs on its live link every so often,
/// not only after a reconnect.
#[test]
fn a_connected_node_heals_a_run_end_the_server_never_took() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let cfg = config(dir);
    let srv = Server::start_with(
        dir,
        &cfg,
        Some(TOKEN),
        &[],
        &[("AXE_UNREPORTED_GRACE_SECONDS", "0")],
    );
    // Its agent moved it on: the node is never offered it again.
    add_task(&srv);
    srv.ok(&["task", "wait", "1", "--for", "1h", "--note", "later"]);
    let _node = srv.dispatcher(
        &[],
        &[
            ("AXE_BIN", common::BIN),
            ("AXE_OPEN_RUNS_REPORT_SECONDS", "1"),
        ],
    );
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    let node = || {
        c.query_row("SELECT id, generation FROM dispatcher", [], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .ok()
    };
    wait("the node registered", 60, || node().is_some());
    let (id, generation) = node().unwrap();
    // Let its link come up and send its reconnect report first.
    std::thread::sleep(Duration::from_secs(3));
    // A run of this node the server still has open, that the node no
    // longer runs: its finish never reached the server.
    c.execute(
        "INSERT INTO runs(task_id, agent, mode, claim, started_at, log_path)
         VALUES (1, 'fixture', 'new', 'lost', '2026-01-01T00:00:00Z', '/unused')",
        [],
    )
    .unwrap();
    let run = c.last_insert_rowid();
    c.execute(
        "INSERT INTO dispatch_runs(run_id, dispatcher, generation, phase)
         VALUES (?1, ?2, ?3, 'started')",
        rusqlite::params![run, id, generation],
    )
    .unwrap();
    wait("the lost run ends", 30, || task_run(&srv, run).0);
    assert_eq!(task_run(&srv, run), (true, Some("reconciled".into())));
    let log = srv.ok(&["task", "log", "1"]);
    assert!(log.contains("run_end"), "{log}");
}

/// A partitioned node's bot run is fenced once its lease lapses: the run
/// ends `fenced`, its wake is queued again, the late finish is refused,
/// and on reconnect the node is told to cancel it and offered the context
/// again under a higher fence.
#[test]
fn a_partitioned_bot_run_is_fenced_and_its_wake_redelivered() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(
        t.path(),
        &[
            ("AXE_LEASE_TTL_SECONDS", "2"),
            ("AXE_REATTACH_GRACE_SECONDS", "0"),
        ],
    );
    let mut n = Node::connect(&srv);
    n.telemetry(0, 1);
    add_bot(&srv, t.path());
    let offer = n.next("dispatch_bot");
    let f1 = offer["fence_token"].as_i64().unwrap();
    let context = offer["work"]["context"].as_str().unwrap().to_string();
    n.answer(&offer, "accepted");
    let claimed = n
        .op(
            &srv,
            "bot_claim",
            json!({"bot":"b1","context":context,"claim":"bc1","agent":"botrun","fence":f1}),
        )
        .unwrap();
    let run = claimed["run"]
        .as_i64()
        .unwrap_or_else(|| panic!("{claimed}"));
    assert_eq!(bot_run(&srv, run).2, 0);
    // The partition: the link drops and nothing renews the lease.
    let Node { generation, ws, .. } = n;
    drop(ws);
    wait("the run is fenced", 30, || fenced(&srv, run));
    assert!(bot_run(&srv, run).2 > 0, "the wake is queued again");
    // The node comes back on the same generation; its late finish names
    // the old fence.
    let mut n = Node::link(&srv, generation);
    stale(n.op(&srv, "bot_finish", json!({"run":run,"code":0,"fence":f1})));
    n.send(json!({"kind":"reattach_runs","runs":[{"kind":"bot","run":run,"fence":f1}]}));
    n.telemetry(0, 1);
    let cancel = n.next("cancel_run");
    assert_eq!(cancel["run"], run, "{cancel}");
    let again = n.next("dispatch_bot");
    assert_eq!(again["work"]["context"], context.as_str());
    assert!(again["fence_token"].as_i64().unwrap() > f1, "{again}");
}

/// After a server restart, no lease is fenced inside the reattach grace,
/// however long ago it lapsed; past the grace it is.
#[test]
fn a_restart_grace_keeps_lapsed_leases_until_it_ends() {
    let t = tempfile::tempdir().unwrap();
    let env = [
        ("AXE_LEASE_TTL_SECONDS", "1"),
        ("AXE_REATTACH_GRACE_SECONDS", "6"),
    ];
    let srv = start(t.path(), &env);
    let mut n = Node::connect(&srv);
    n.telemetry(0, 1);
    add_bot(&srv, t.path());
    let offer = n.next("dispatch_bot");
    let f1 = offer["fence_token"].as_i64().unwrap();
    let context = offer["work"]["context"].as_str().unwrap().to_string();
    n.answer(&offer, "accepted");
    let claimed = n
        .op(
            &srv,
            "bot_claim",
            json!({"bot":"b1","context":context,"claim":"bc1","agent":"botrun","fence":f1}),
        )
        .unwrap();
    let run = claimed["run"].as_i64().unwrap();
    drop(n);
    drop(srv);
    // Restart on the same folder: the lease has lapsed by the time it is up.
    std::thread::sleep(Duration::from_secs(2));
    let cfg = t.path().join("config.toml");
    let srv = Server::start_with(t.path(), &cfg, Some(TOKEN), &[], &env);
    let up = Instant::now();
    std::thread::sleep(Duration::from_secs(3));
    assert!(up.elapsed() < Duration::from_secs(6));
    assert!(!bot_run(&srv, run).0, "{:?}", bot_run(&srv, run));
    wait("fenced after the grace", 30, || fenced(&srv, run));
}

/// The real node end to end: it registers for push, a task run carries
/// its fence in `run_start`, and a bot wake completes.
#[test]
fn a_real_node_runs_pushed_work() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let cfg = config(dir);
    let srv = Server::start_with(dir, &cfg, Some(TOKEN), &[], &[]);
    add_task(&srv);
    let _node = srv.dispatcher(&[], &[("AXE_BIN", common::BIN)]);
    wait("the task is done", 60, || {
        srv.get("/api/tasks/1")["state"] == "done"
    });
    let events = srv.get("/api/tasks/1/events");
    let start = events
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "run_start")
        .cloned()
        .unwrap();
    let body: Value = serde_json::from_str(start["body"].as_str().unwrap()).unwrap();
    assert!(body["fence"].as_i64().is_some(), "{start}");
    add_bot(&srv, dir);
    let ran = dir.join("bot-runs");
    wait("the bot ran", 60, || ran.exists());
    wait("the bot run finished", 60, || bot_run(&srv, 1).0);
    assert_ne!(bot_run(&srv, 1).1.as_deref(), Some("fenced"));
    // The run knows its node (`$AXE_NODE`, Phase 3).
    let line = std::fs::read_to_string(&ran).unwrap();
    assert!(
        line.starts_with("node=") && line.trim().len() > "node=".len(),
        "{line}"
    );
}

/// A node that hears nothing from the server for the self-fence time kills
/// its pushed bot runs before the server's lease can lapse; the run ends
/// `fenced` once the server is back.
#[test]
fn a_silent_server_makes_the_node_self_fence_its_bot_runs() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let cfg = config(dir);
    // The bot records its pid, then outlives any test.
    std::fs::write(
        dir.join("bot.sh"),
        format!(
            "#!/bin/sh\necho $$ > {}/bot-pid\nexec sleep 300\n",
            dir.display()
        ),
    )
    .unwrap();
    let srv = Server::start_with(dir, &cfg, Some(TOKEN), &[], &[]);
    let node = srv.dispatcher(
        &[],
        &[("AXE_BIN", common::BIN), ("AXE_SELF_FENCE_SECONDS", "2")],
    );
    add_bot(&srv, dir);
    let pid_file = dir.join("bot-pid");
    wait("the bot started", 60, || pid_file.exists());
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    // Running, not a zombie its node has yet to reap (the node's loop waits
    // on the stopped server).
    let alive = || {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
            s.rsplit(')')
                .next()
                .is_some_and(|r| !r.trim_start().starts_with('Z'))
        })
    };
    assert!(alive());
    let server = srv.child.id() as i32;
    unsafe { libc::kill(server, libc::SIGSTOP) };
    let killed = {
        let deadline = Instant::now() + Duration::from_secs(12);
        while alive() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
        !alive()
    };
    unsafe { libc::kill(server, libc::SIGCONT) };
    if !killed {
        drop(srv);
        unsafe { libc::kill(node.0.id() as i32, libc::SIGKILL) };
        let out = node.wait();
        panic!(
            "the node did not self-fence its bot run: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    wait("the run ended fenced", 60, || fenced(&srv, 1));
}

/// OD-2, OD-3 with tuple rules: a bot allowed on two nodes goes to the first
/// with room, in allowed order, then in the order its rule's (node, runtime)
/// tuples give, falling over to the next node when every runtime on one is
/// out; a fresh task spills over to the next node; a task
/// pinned to a node waits for it, never moves, and once that node has been
/// offline past the pinned-offline time it is escalated (`runtime`) naming
/// `--unpin-node --reset-session`, which lets it go elsewhere.
#[test]
fn work_spills_over_its_allowed_nodes_and_a_pinned_task_holds() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(
        t.path(),
        &[
            ("AXE_PINNED_OFFLINE_SECONDS", "2"),
            ("AXE_REATTACH_GRACE_SECONDS", "0"),
        ],
    );
    let mut n1 = Node::connect_as(&srv, "n1");
    add_bot(&srv, t.path());
    let mut n2 = Node::connect_as(&srv, "n2");
    srv.ok(&[
        "bot",
        "set",
        "b1",
        "--allow-node",
        "n2",
        "--why",
        "two nodes",
    ]);
    let shown = srv.ok(&["bot", "show", "b1"]);
    assert!(shown.contains("allowed nodes: node:n1, node:n2"), "{shown}");
    // n1 is full: the wake goes to n2.
    n1.telemetry(0, 0);
    n2.telemetry(0, 1);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "go"]);
    let offer = n2.next("dispatch_bot");
    assert_eq!(offer["work"]["bot"], "b1", "{offer}");
    n2.answer(&offer, "busy");
    // Both have room: allowed order prefers n1...
    n2.telemetry(0, 0);
    n1.telemetry(0, 1);
    let offer = n1.gets("dispatch_bot", 10).expect("n1 first");
    n1.answer(&offer, "busy");
    // ...until a rule lists its (node, runtime) tuples: n2's first.
    for n in [&n1, &n2] {
        n.report_runtimes(&srv, &[("botrun", true)]);
    }
    srv.ok(&[
        "rule",
        "add",
        "--match",
        "bot=b1",
        "--use",
        "n2/botrun",
        "--use",
        "n1/botrun",
    ]);
    n1.telemetry(0, 1);
    n2.telemetry(0, 1);
    let explain = srv.ok(&["rule", "explain", "--bot", "b1"]);
    assert!(
        explain.contains("* n2/botrun (live) from n2/botrun"),
        "{explain}"
    );
    // n1's status (live or full) follows its last offer; it comes second.
    assert!(explain.contains("  n1/botrun ("), "{explain}");
    assert!(explain.contains("chosen: n2/botrun"), "{explain}");
    let offer = n2.gets("dispatch_bot", 10).expect("n2 first now");
    n2.answer(&offer, "busy");
    // Every runtime on n2 out: it falls over to n1's tuple.
    n2.report_runtimes(&srv, &[("botrun", false)]);
    n1.telemetry(0, 1);
    n2.telemetry(0, 1);
    assert!(n1.gets("dispatch_bot", 10).is_some(), "n1 when n2 is out");
    // n1 shows `full` while that offer is in flight, `live` otherwise.
    let explain = srv.ok(&["rule", "explain", "--bot", "b1"]);
    assert!(explain.contains("  n2/botrun (out: "), "{explain}");
    assert!(explain.contains("n1/botrun ("), "{explain}");
    n2.report_runtimes(&srv, &[("botrun", true)]);
    // The bot may list tuples on its own allowed nodes itself.
    let bot_key = {
        let c = axe::db::open(&srv.db).unwrap();
        axe::iam::mint(
            &c,
            &axe::iam::NewToken {
                principal: "bot:b1".into(),
                kind: axe::iam::API_KEY.into(),
                ..Default::default()
            },
            &axe::iam::By::system(),
            axe::remote::epoch(),
        )
        .unwrap()
        .1
    };
    let r = ureq::post(&format!("{}/api/rules", srv.url))
        .set("Authorization", &format!("Bearer {bot_key}"))
        .send_json(json!({"rule":{"match":{"bot":"b1"},"use":[{"node":"n1","harness":"botrun"}]}}));
    assert!(r.is_ok(), "{r:?}");
    // A fresh task of the bot spills over from a full n1 to n2.
    n1.telemetry(0, 0);
    n2.telemetry(0, 0);
    srv.ok(&["bot", "pause", "b1"]);
    srv.ok(&["task", "add", "--owner", "bot:b1", "--title", "fresh"]);
    n1.telemetry(0, 0);
    n2.telemetry(1, 0);
    let offer = n2.next("dispatch_task");
    assert_eq!(offer["work"]["owner"], "bot:b1", "{offer}");
    // Pinned to n1 (as its first run stamps it): it waits for n1, never n2.
    let id = offer["work"]["id"].as_i64().unwrap();
    {
        let c = axe::db::open(&srv.db).unwrap();
        c.execute("UPDATE tasks SET pinned_node='node:n1' WHERE id=?1", [id])
            .unwrap();
    }
    n2.answer(&offer, "busy");
    n2.telemetry(1, 0);
    let got = n2.gets("dispatch_task", 3);
    assert!(got.is_none(), "a pinned task never spills over: {got:?}");
    // n1 goes offline: past the pinned-offline time the task is escalated.
    let Node { ws, .. } = n1;
    drop(ws);
    wait("the pinned task is escalated", 30, || {
        srv.get(&format!("/api/tasks/{id}"))["state"] == "escalated"
    });
    let log = srv.ok(&["task", "log", &id.to_string(), "--full"]);
    assert!(log.contains("pinned node n1 offline"), "{log}");
    assert!(log.contains("--unpin-node --reset-session"), "{log}");
    assert!(
        log.contains("escalation_class") && log.contains("runtime"),
        "{log}"
    );
    // The escape hatch: unpinned, it goes to n2.
    srv.ok(&[
        "task",
        "set",
        &id.to_string(),
        "--unpin-node",
        "--reset-session",
        "--state",
        "pending",
    ]);
    assert!(srv
        .get(&format!("/api/tasks/{id}"))
        .get("pinned_node")
        .is_none());
    n2.telemetry(1, 0);
    let offer = n2.next("dispatch_task");
    assert_eq!(offer["work"]["id"], id, "{offer}");
}

/// Claims, starts and finishes the bot run `n` was just offered (`offer`)
/// with harness session `session`; returns the claim reply.
fn run_offered(srv: &Server, n: &mut Node, offer: &Value, session: &str) -> Value {
    let fence = offer["fence_token"].as_i64().unwrap();
    n.answer(offer, "accepted");
    let claimed = n
        .op(
            srv,
            "bot_claim",
            json!({"bot":"b1","context":offer["work"]["context"],"claim":uuid::Uuid::new_v4().to_string(),
                "agent":"botrun","fence":fence}),
        )
        .unwrap();
    let run = claimed["run"]
        .as_i64()
        .unwrap_or_else(|| panic!("{claimed}"));
    n.op(
        srv,
        "bot_started",
        json!({"run":run,"mode":claimed["mode"],"session_id":session,"log":"/unused",
            "event":{},"fence":fence}),
    )
    .unwrap();
    n.op(
        srv,
        "bot_finish",
        json!({"run":run,"code":0,"reason":"exit","session_id":session,"fence":fence}),
    )
    .unwrap();
    claimed
}

/// The node of bot `b1`'s background context's stored session.
fn session_node(srv: &Server) -> Option<String> {
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c.query_row(
        "SELECT session_node FROM bot_contexts WHERE context_key='background'",
        [],
        |r| r.get(0),
    )
    .unwrap()
}

/// Phase 3 (store doc §4.3): a context whose next run lands on another node
/// starts a fresh session there and is told which node it left
/// (`prev_node`); back on the same node it resumes. A wake asking for a node
/// (`axe bot wake --node`) runs only there and waits while it is full; a
/// node outside the bot's allowed nodes is refused. `axe task list --node`
/// lists the tasks pinned to, else requested on, a node.
#[test]
fn a_context_moving_node_starts_fresh_and_a_wake_node_holds() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[("AXE_REATTACH_GRACE_SECONDS", "0")]);
    let mut n1 = Node::connect_as(&srv, "n1");
    add_bot(&srv, t.path());
    let mut n2 = Node::connect_as(&srv, "n2");
    srv.ok(&[
        "bot",
        "set",
        "b1",
        "--allow-node",
        "n2",
        "--why",
        "two nodes",
    ]);
    // First run on n1.
    n2.telemetry(0, 0);
    n1.telemetry(0, 1);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "one"]);
    let offer = n1.next("dispatch_bot");
    let first = run_offered(&srv, &mut n1, &offer, "s1");
    assert_eq!(first["node"], "node:n1", "{first}");
    assert!(first.get("prev_node").is_none(), "{first}");
    wait("n1 saved its session", 10, || {
        session_node(&srv).as_deref() == Some("node:n1")
    });
    // n1 full: the context moves to n2 and starts fresh, told it left n1.
    n1.telemetry(0, 0);
    n2.telemetry(0, 1);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "two"]);
    let offer = n2.next("dispatch_bot");
    let moved = run_offered(&srv, &mut n2, &offer, "s2");
    assert_eq!(moved["mode"], "fresh", "{moved}");
    assert!(moved["session"].is_null(), "{moved}");
    assert_eq!(moved["node"], "node:n2", "{moved}");
    assert_eq!(moved["prev_node"], "node:n1", "{moved}");
    wait("n2 saved its session", 10, || {
        session_node(&srv).as_deref() == Some("node:n2")
    });
    let contexts = srv.ok(&["bot", "contexts", "b1"]);
    assert!(contexts.contains("node=n2"), "{contexts}");
    // Again on n2: it resumes there, with no switch.
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "three"]);
    let offer = n2.next("dispatch_bot");
    let stayed = run_offered(&srv, &mut n2, &offer, "s2");
    assert_eq!(stayed["mode"], "resume", "{stayed}");
    assert_eq!(stayed["session"]["session_id"], "s2", "{stayed}");
    assert!(stayed.get("prev_node").is_none(), "{stayed}");
    // A wake for n1 waits while n1 is full; n2 never gets it.
    let refused = srv.run(&[
        "bot", "wake", "b1", "--now", "--note", "far", "--node", "n3",
    ]);
    assert!(!refused.status.success(), "n3 is not allowed");
    srv.ok(&[
        "bot", "wake", "b1", "--now", "--note", "here", "--node", "n1",
    ]);
    n2.telemetry(0, 1);
    let got = n2.gets("dispatch_bot", 3);
    assert!(got.is_none(), "a wake for n1 never goes to n2: {got:?}");
    n1.telemetry(0, 1);
    let offer = n1.next("dispatch_bot");
    let back = run_offered(&srv, &mut n1, &offer, "s3");
    assert_eq!(back["prev_node"], "node:n2", "{back}");
    assert!(
        back["wakes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["body"] == "here"),
        "{back}"
    );
    // `axe task list --node`: requested (or pinned) there.
    srv.ok(&["bot", "pause", "b1"]);
    srv.ok(&[
        "task", "add", "--owner", "bot:b1", "--title", "on-two", "--node", "n2",
    ]);
    srv.ok(&["task", "add", "--owner", "bot:b1", "--title", "anywhere"]);
    let two = srv.ok(&["task", "list", "--node", "n2"]);
    assert!(two.contains("on-two") && !two.contains("anywhere"), "{two}");
    let one = srv.ok(&["task", "list", "--node", "node:n1"]);
    assert!(!one.contains("on-two"), "{one}");
}

/// Drops every undelivered wake (a new bot's first one).
fn clear_wakes(srv: &Server) {
    let c = axe::db::open(&srv.db).unwrap();
    c.execute("DELETE FROM bot_wakes WHERE run_id IS NULL", [])
        .unwrap();
}

/// Leaves bot `b1` one due wake, in context `key`.
fn wake_in(srv: &Server, key: &str) {
    let mut c = axe::db::open(&srv.db).unwrap();
    let id: i64 = c
        .query_row("SELECT id FROM bots WHERE name='b1'", [], |r| r.get(0))
        .unwrap();
    axe_core::bot_context::ensure(&c, id, key).unwrap();
    clear_wakes(srv);
    let ctx: i64 = c
        .query_row(
            "SELECT id FROM bot_contexts WHERE context_key=?1",
            [key],
            |r| r.get(0),
        )
        .unwrap();
    let tx = c.transaction().unwrap();
    tx.execute(
        "INSERT INTO bot_wakes(bot_id, context_id, kind, key, body, actor, created_at, due_at)
         VALUES (?1, ?2, 'wake', ?3, 'go', 'human', ?4, ?4)",
        rusqlite::params![id, ctx, format!("test-{key}"), axe_core::bot::ts(0)],
    )
    .unwrap();
    tx.commit().unwrap();
}

/// The offer of context `key` to `n` within `secs`; a stray offer of another
/// context (made before its node told `full`) is answered `busy`.
fn offered(n: &mut Node, key: &str, secs: u64) -> Option<Value> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let offer = n.gets("dispatch_bot", left.as_secs().max(1))?;
        if offer["work"]["context"] == key {
            return Some(offer);
        }
        n.answer(&offer, "busy");
        if left.is_zero() {
            return None;
        }
    }
}

/// `channel=` rules place each context of one bot on its own: `axe_chat`
/// runs try n2 and fall back to n1, `telegram` runs only ever go to n1, and
/// `background` follows a rule for every bot. `axe rule explain` and the
/// node's own list (`runtime_layers`) agree with the offers.
#[test]
fn channel_rules_place_each_context_of_a_bot() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[("AXE_REATTACH_GRACE_SECONDS", "0")]);
    let mut n1 = Node::connect_as(&srv, "n1");
    n1.telemetry(0, 0);
    add_bot(&srv, t.path());
    clear_wakes(&srv);
    let mut n2 = Node::connect_as(&srv, "n2");
    srv.ok(&["bot", "set", "b1", "--allow-node", "n2", "--why", "two"]);
    for n in [&n1, &n2] {
        n.report_runtimes(&srv, &[("botrun", true)]);
    }
    let add = |matches: &[&str], uses: &[&str]| {
        let mut a = vec!["rule", "add"];
        a.extend(matches.iter().flat_map(|m| ["--match", *m]));
        a.extend(uses.iter().flat_map(|u| ["--use", *u]));
        srv.run(&a)
    };
    for (m, u) in [
        (
            &["bot=b1", "channel=axe_chat"][..],
            &["n2/botrun", "n1/botrun"][..],
        ),
        (&["bot=b1", "channel=telegram"], &["n1/botrun"]),
        (&["channel=background"], &["n1/botrun"]),
    ] {
        let o = add(m, u);
        assert!(o.status.success(), "{m:?}: {o:?}");
    }
    let o = add(&["bot=b1", "channel=slack"], &["n1/botrun"]);
    let err = String::from_utf8_lossy(&o.stderr).into_owned();
    assert!(!o.status.success() && err.contains("slack"), "{err}");
    assert!(err.contains("axe_chat, telegram, background"), "{err}");

    n1.telemetry(0, 1);
    n2.telemetry(0, 1);
    let explain = |args: &[&str]| {
        let mut a = vec!["rule", "explain", "--bot", "b1"];
        a.extend(args);
        srv.ok(&a)
    };
    wait("both nodes show room", 10, || {
        let e = explain(&["--channel", "axe_chat"]);
        e.contains("* n2/botrun (live)") && e.contains("  n1/botrun (live)")
    });
    let e = explain(&["--channel", "axe_chat"]);
    assert!(e.contains("(bot=b1,channel=axe_chat)"), "{e}");
    assert!(e.contains("chosen: n2/botrun"), "{e}");
    for on in [["--channel", "telegram"], ["--context", "telegram:42"]] {
        let e = explain(&on);
        assert!(e.contains("(bot=b1,channel=telegram)"), "{e}");
        assert!(e.contains("chosen: n1/botrun"), "{e}");
        assert!(!e.contains("n2/botrun"), "{e}");
    }
    let e = explain(&["--channel", "background"]);
    assert!(
        e.contains("rule:") && e.contains("chosen: n1/botrun"),
        "{e}"
    );
    // With no channel, the rules it leaves out are named.
    let e = explain(&[]);
    assert!(
        e.contains("channel rule (see --channel): rule:"),
        "names them: {e}"
    );
    assert!(
        srv.run(&["rule", "explain", "--bot", "b1", "--channel", "x"])
            .status
            .code()
            != Some(0)
    );
    let bad = ureq::get(&format!("{}/api/runtime-config?bot=b1&channel=x", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .call();
    assert!(matches!(bad, Err(ureq::Error::Status(400, _))), "{bad:?}");

    // Live offers, with room on both nodes throughout.
    wake_in(&srv, "axe_chat:7");
    n2.telemetry(0, 1);
    let offer = offered(&mut n2, "axe_chat:7", 10).expect("axe_chat goes to n2");
    let new = n2
        .op(
            &srv,
            "runtime_layers",
            json!({"bot":"b1","context":"axe_chat:7"}),
        )
        .unwrap();
    assert_eq!(new["rule"]["match"]["channel"], "axe_chat", "{new}");
    let tg = n2
        .op(
            &srv,
            "runtime_layers",
            json!({"bot":"b1","context":"telegram:42"}),
        )
        .unwrap();
    assert_eq!(tg["rule"]["use"], json!([]), "none on n2: {tg}");
    // n2 full: axe_chat falls back to n1.
    n2.telemetry(0, 0);
    n2.answer(&offer, "busy");
    n1.telemetry(0, 1);
    let offer = offered(&mut n1, "axe_chat:7", 10).expect("axe_chat falls back");
    run_offered(&srv, &mut n1, &offer, "s1");

    // n1 full: a telegram wake waits; n2 never gets it.
    n1.telemetry(0, 0);
    wake_in(&srv, "telegram:42");
    n2.telemetry(0, 1);
    let got = offered(&mut n2, "telegram:42", 3);
    assert!(got.is_none(), "telegram never goes to n2: {got:?}");
    n1.telemetry(0, 1);
    let offer = offered(&mut n1, "telegram:42", 10).expect("telegram goes to n1");
    run_offered(&srv, &mut n1, &offer, "s2");

    // The rule for every bot's background runs.
    n1.telemetry(0, 0);
    wake_in(&srv, "background");
    n2.telemetry(0, 1);
    let got = offered(&mut n2, "background", 3);
    assert!(got.is_none(), "background stays on n1: {got:?}");
    n1.telemetry(0, 1);
    offered(&mut n1, "background", 10).expect("background goes to n1");
}

/// Registers node `id` as the build before `MIN_NODE_PROTOCOL` does.
fn register_before(srv: &Server, id: &str, generation: &str) -> Value {
    post(
        srv,
        "/api/dispatcher/register",
        json!({"id":id,"generation":generation,"relay_ids":true,
            "protocol":axe::version::MIN_NODE_PROTOCOL - 1}),
    )
    .unwrap()
}

/// `GET /api/version`'s `min_protocol` as a node of level `level` reads it.
fn version_min(srv: &Server, level: u32) -> i64 {
    let v: Value = ureq::get(&format!("{}/api/version", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .set(axe::version::PROTOCOL_HEADER, &level.to_string())
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    v["min_protocol"].as_i64().unwrap()
}

/// The same as Axe Desktop reads it: the owner's key and a level that old
/// nodes spoke too, but not `axe`'s HTTP client.
fn desktop_version_min(srv: &Server, level: u32) -> i64 {
    let v: Value = ureq::get(&format!("{}/api/version", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .set("User-Agent", "Mozilla/5.0 Chrome/140.0.0.0 Electron/38.0.0")
        .set(axe::version::PROTOCOL_HEADER, &level.to_string())
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    v["min_protocol"].as_i64().unwrap()
}

fn upgrade_required(r: Result<Value, (u16, String)>) {
    match r {
        Err((426, text)) => {
            let v: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(v["code"], "upgrade_required", "{v}");
            assert_eq!(v["min_protocol"], axe::version::MIN_NODE_PROTOCOL, "{v}");
        }
        other => panic!("expected 426, got {other:?}"),
    }
}

/// A node that asks for its work (a v0.16 build) after the server's
/// upgrade: a clean 426 for that, its run finishes, it is offered nothing
/// and told the minimum it is paused by; the new build on the same machine
/// goes on under the same identity.
#[test]
fn a_node_that_polls_is_paused_until_it_is_upgraded() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let old = axe::version::MIN_NODE_PROTOCOL - 1;
    let mut n = Node::connect(&srv);
    let generation = n.generation.clone();
    // The run it has, from before the server was upgraded.
    add_task(&srv);
    let claim = json!({"task":1,"claim":"dispatch:c1"});
    let claim = common::dispatched_at(&srv.db, "n1", "claim", claim);
    n.op(&srv, "claim", claim).unwrap();
    let body =
        json!({"task":1,"claim":"dispatch:c1","agent":"fixture","mode":"new","log":"/unused"});
    let run = n.op(&srv, "prepare", body).unwrap().as_i64().unwrap();
    let reg = register_before(&srv, "n1", &generation);
    let min = i64::from(axe::version::MIN_NODE_PROTOCOL);
    assert_eq!(reg["server"]["min_protocol"], min, "{reg}");
    n.telemetry(1, 1);

    let poll = json!({"id":"n1","generation":generation,"statuses":{},"leases":true});
    upgrade_required(post(&srv, "/api/dispatcher/services", poll));
    for (op, body) in [
        ("ready", json!({})),
        ("bot_ready", json!({})),
        ("claim", json!({"claim":"dispatch:c2"})),
        ("bot_claim", json!({"bot":"b1","claim":"c3"})),
        // Work it was offered before it showed what it is.
        ("claim", json!({"task":1,"claim":"dispatch:c2","fence":1})),
    ] {
        upgrade_required(n.op(&srv, op, body));
    }
    assert_eq!(version_min(&srv, old), min);
    // The CLI (no node of its own) and older clients are not held to it.
    assert_eq!(version_min(&srv, 0), 0);
    assert!(srv
        .run(&["rule", "explain", "--task", "1"])
        .status
        .success());

    // Its run goes on and finishes; a new task is not offered to it.
    let mut n = Node::link(&srv, generation.clone());
    n.telemetry(1, 1);
    n.op(&srv, "activity", json!({"run":run,"activity":"working"}))
        .unwrap();
    let end = json!({"run":run,"code":0,"resumed":false,"note":"exit","event":{}});
    n.op(&srv, "finish", end).unwrap();
    assert!(task_run(&srv, run).0, "its run ended");
    add_task(&srv);
    assert!(
        n.gets("dispatch_task", 3).is_none(),
        "a paused node got work"
    );
    let node = srv.get("/api/nodes")[0].clone();
    assert_eq!(node["min_protocol"], min, "{node}");

    // Upgraded: the same node, and work again at once.
    let reg = post(
        &srv,
        "/api/dispatcher/register",
        json!({"id":"n1","generation":generation,"relay_ids":true,
            "protocol":axe::version::PROTOCOL}),
    )
    .unwrap();
    assert_eq!(reg["generation"], generation.as_str(), "{reg}");
    let mut n = Node::link(&srv, generation);
    n.telemetry(1, 1);
    let offer = n.gets("dispatch_task", 15).expect("resumes once upgraded");
    assert!(offer["fence_token"].as_i64().is_some(), "{offer}");
    assert_eq!(version_min(&srv, old), 0);
}

/// Such a node that asks for work after a server restart, before it
/// registers again: a 426, and its link is dropped so that it does.
#[test]
fn a_node_that_polls_a_restarted_server_registers_again() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let reg = register_before(&srv, "n1", "");
    let generation = reg["generation"].as_str().unwrap().to_string();
    drop(srv);
    let cfg = t.path().join("config.toml");
    let srv = Server::start_with(t.path(), &cfg, Some(TOKEN), &[], &[]);
    let mut n = Node::link(&srv, generation.clone());
    let poll = json!({"id":"n1","generation":generation,"statuses":{},"leases":true});
    upgrade_required(post(&srv, "/api/dispatcher/services", poll));
    wait("the link is dropped", 10, || n.ws.read().is_err());
}

/// Axe Desktop speaks level 2 to its server, as the nodes of v0.12 to v0.15
/// do: such a node waiting for its upgrade is told the nodes' minimum, and
/// Desktop is not (it would refuse the server as too new for it).
#[test]
fn an_outdated_node_does_not_lock_out_desktop_of_the_same_level() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let body = json!({"id":"n1","generation":"","protocol":2});
    let reg = post(&srv, "/api/dispatcher/register", body).unwrap();
    let min = i64::from(axe::version::MIN_NODE_PROTOCOL);
    assert_eq!(reg["server"]["min_protocol"], min, "{reg}");
    assert_eq!(version_min(&srv, 2), min);
    assert_eq!(desktop_version_min(&srv, 2), 0);
}

/// Work with a second allowed node goes there while the first is paused:
/// a fresh task and a bot wake, whatever room the paused node says it has.
#[test]
fn work_goes_to_the_other_allowed_node_while_one_is_paused() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let mut n1 = Node::connect_as(&srv, "n1");
    add_bot(&srv, t.path());
    let mut n2 = Node::connect_as(&srv, "n2");
    let allow = ["bot", "set", "b1", "--allow-node", "n2", "--why", "two"];
    srv.ok(&allow);
    // n1 goes back to a build that polls.
    let reg = register_before(&srv, "n1", &n1.generation);
    assert_eq!(reg["generation"], n1.generation.as_str());
    let poll = json!({"id":"n1","generation":n1.generation,"statuses":{},"leases":true});
    upgrade_required(post(&srv, "/api/dispatcher/services", poll));
    n1 = Node::link_as(&srv, "n1", n1.generation.clone());
    n1.telemetry(1, 1);
    n2.telemetry(1, 1);
    let task = ["task", "add", "--owner", "bot:b1", "--title", "either"];
    srv.ok(&task);
    srv.ok(&["bot", "wake", "b1", "--now", "--note", "go"]);
    let offer = n2.gets("dispatch_bot", 15).expect("the wake goes to n2");
    assert_eq!(offer["work"]["bot"], "b1", "{offer}");
    let offer = n2.gets("dispatch_task", 15).expect("the task goes to n2");
    assert!(offer["work"]["id"].is_i64(), "{offer}");
    assert!(
        n1.gets("dispatch_task", 2).is_none(),
        "a paused node got work"
    );
}

/// Two allowed nodes for bot `b1`, `n1` (named first) and `n2`, neither
/// with room yet. The bot is paused, so only its tasks are offered.
fn two_nodes(srv: &Server, dir: &Path) -> (Node, Node) {
    let n1 = Node::connect_as(srv, "n1");
    add_bot(srv, dir);
    let n2 = Node::connect_as(srv, "n2");
    srv.ok(&["bot", "set", "b1", "--allow-node", "n2", "--why", "two"]);
    srv.ok(&["bot", "pause", "b1"]);
    (n1, n2)
}

/// Adds a task of bot `b1` with `args`; returns its id.
fn add_owned(srv: &Server, args: &[&str]) -> i64 {
    let mut all = vec!["task", "add", "--owner", "bot:b1", "--title", "owned"];
    all.extend(args);
    srv.ok(&all);
    let c = rusqlite::Connection::open(&srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(10)).unwrap();
    c.query_row("SELECT MAX(id) FROM tasks", [], |r| r.get(0))
        .unwrap()
}

/// Takes the task offers `n` gets, one per id of `want`, in that order, then
/// none.
fn takes_in_order(n: &mut Node, want: &[i64]) {
    for id in want {
        let offer = n
            .gets("dispatch_task", 10)
            .unwrap_or_else(|| panic!("task {id} was not offered"));
        assert_eq!(offer["work"]["id"], *id, "{offer}");
        n.answer(&offer, "accepted");
    }
    let more = n.gets("dispatch_task", 2);
    assert!(more.is_none(), "{more:?}");
}

/// A task whose node is offline does not hold back its owner's later tasks:
/// those go out oldest first, and it stays for its node.
#[test]
fn a_task_for_an_offline_node_does_not_block_its_owners_queue() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (n1, mut n2) = two_nodes(&srv, t.path());
    let generation = n1.generation.clone();
    drop(n1);
    let requested = add_owned(&srv, &["--node", "n1"]);
    let pinned = add_owned(&srv, &[]);
    axe::db::open(&srv.db)
        .unwrap()
        .execute(
            "UPDATE tasks SET pinned_node='node:n1' WHERE id=?1",
            [pinned],
        )
        .unwrap();
    let free = [add_owned(&srv, &[]), add_owned(&srv, &[])];
    n2.telemetry(5, 0);
    takes_in_order(&mut n2, &free);
    // Its node is back: it goes there.
    let mut n1 = Node::link_as(&srv, "n1", generation);
    n1.telemetry(5, 0);
    takes_in_order(&mut n1, &[requested, pinned]);
}

/// Bot `b1` has an older task for `n1` and a later one for any node: with
/// `n1` made to take none by `close`, `n2` gets the later one only.
fn later_task_goes_to_the_open_node(close: impl FnOnce(&Server, Node) -> Node) {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (n1, mut n2) = two_nodes(&srv, t.path());
    let mut n1 = close(&srv, n1);
    add_owned(&srv, &["--node", "n1"]);
    let free = add_owned(&srv, &[]);
    n2.telemetry(5, 0);
    takes_in_order(&mut n2, &[free]);
    assert!(n1.gets("dispatch_task", 1).is_none());
}

/// Nor does one whose node is full.
#[test]
fn a_task_for_a_full_node_does_not_block_its_owners_queue() {
    later_task_goes_to_the_open_node(|_, mut n1| {
        n1.telemetry(0, 0);
        n1
    });
}

/// Nor does one whose node is draining.
#[test]
fn a_task_for_a_draining_node_does_not_block_its_owners_queue() {
    later_task_goes_to_the_open_node(|srv, mut n1| {
        srv.ok(&["node", "drain", "n1"]);
        n1.telemetry(5, 0);
        n1
    });
}

/// Nor does one whose node is connected and needs an upgrade.
#[test]
fn a_task_for_an_outdated_node_does_not_block_its_owners_queue() {
    later_task_goes_to_the_open_node(|srv, n1| {
        let generation = n1.generation;
        register_before(srv, "n1", &generation);
        let poll = json!({"id":"n1","generation":generation,"statuses":{},"leases":true});
        upgrade_required(post(srv, "/api/dispatcher/services", poll));
        let mut n1 = Node::link_as(srv, "n1", generation);
        n1.telemetry(5, 0);
        n1
    });
}

/// Nor does one its node refused, while it waits to be offered again.
#[test]
fn a_refused_task_does_not_block_its_owners_queue_while_it_waits() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (_n1, mut n2) = two_nodes(&srv, t.path());
    let refused = add_owned(&srv, &[]);
    let free = add_owned(&srv, &[]);
    // Room for one, so nothing else goes out while the first offer is.
    n2.telemetry(1, 0);
    let offer = n2.gets("dispatch_task", 10).expect("the oldest first");
    assert_eq!(offer["work"]["id"], refused, "{offer}");
    n2.answer(&offer, "stale_fence");
    let offer = n2.gets("dispatch_task", 10).expect("the later one next");
    assert_eq!(offer["work"]["id"], free, "{offer}");
    n2.answer(&offer, "stale_fence");
    let offer = n2.gets("dispatch_task", 10).expect("its wait is over");
    assert_eq!(offer["work"]["id"], refused, "{offer}");
}

/// Nor does one whose rule only fits a node that is offline.
#[test]
fn a_task_whose_rule_fits_nothing_now_does_not_block_its_owners_queue() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (n1, mut n2) = two_nodes(&srv, t.path());
    for n in [&n1, &n2] {
        n.report_runtimes(&srv, &[("ok", true)]);
    }
    drop(n1);
    let rule = ["rule", "add", "--match", "label=there", "--use", "n1/ok"];
    srv.ok(&rule);
    add_owned(&srv, &["--label", "there"]);
    let free = add_owned(&srv, &[]);
    n2.telemetry(5, 0);
    takes_in_order(&mut n2, &[free]);
}

/// `axe rule explain` of task `id`: its text and its `unplaced`.
fn explained(srv: &Server, id: i64) -> (String, Value) {
    let text = srv.ok(&["rule", "explain", "--task", &id.to_string()]);
    let v = srv.get(&format!("/api/runtime-config?task={id}"));
    (text, v["unplaced"].clone())
}

/// A task no entry of its rule fits on its node: a live node is offered it
/// and escalates it, so explain says that and what to do, not that it waits.
#[test]
fn explain_says_a_task_no_entry_fits_will_be_escalated() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (mut n1, n2) = two_nodes(&srv, t.path());
    for n in [&n1, &n2] {
        n.report_runtimes(&srv, &[("ok", true)]);
    }
    srv.ok(&["rule", "add", "--match", "label=there", "--use", "n2/ok"]);
    let requested = add_owned(&srv, &["--label", "there", "--node", "n1"]);
    let pinned = add_owned(&srv, &["--label", "there"]);
    let c = axe::db::open(&srv.db).unwrap();
    c.execute(
        "UPDATE tasks SET pinned_node='node:n1' WHERE id=?1",
        [pinned],
    )
    .unwrap();
    n1.telemetry(5, 0);
    // The node is offered it, whatever the rule.
    let offer = n1.gets("dispatch_task", 10).expect("offered to its node");
    assert_eq!(offer["work"]["id"], requested, "{offer}");
    n1.answer(&offer, "busy");
    for id in [requested, pinned] {
        let (text, u) = explained(&srv, id);
        assert!(text.contains("it will be escalated: node n1"), "{text}");
        assert!(text.contains(&format!("axe task set {id} --use")), "{text}");
        assert!(!text.contains("wait"), "{text}");
        assert_eq!(u["then"], "escalate", "{u}");
        assert_eq!(u["node"], "node:n1", "{u}");
    }
    // A stored session resumes on its own runtime: the rule is not asked.
    let session = axe::db::Session {
        agent: "ok".into(),
        session_id: "s1".into(),
        resume_count: 0,
    };
    axe::db::save_session(&c, pinned, &session).unwrap();
    let (text, u) = explained(&srv, pinned);
    assert!(text.contains("resumes its session on ok"), "{text}");
    assert_eq!(u["then"], "resume", "{u}");

    // The task's own override rules out that session too.
    srv.ok(&["task", "set", &pinned.to_string(), "--use", "codex"]);
    let (_, u) = explained(&srv, pinned);
    assert_eq!(u["then"], "escalate", "{u}");
}

/// A task whose node is full, draining or offline really waits, whether an
/// entry fits it (`fits`) or not.
#[test]
fn explain_says_a_task_waits_for_a_node_that_takes_none() {
    let t = tempfile::tempdir().unwrap();
    let srv = start(t.path(), &[]);
    let (mut n1, n2) = two_nodes(&srv, t.path());
    for n in [&n1, &n2] {
        n.report_runtimes(&srv, &[("ok", true)]);
    }
    srv.ok(&["rule", "add", "--match", "label=there", "--use", "n2/ok"]);
    let fits = add_owned(&srv, &["--node", "n1"]);
    let misfit = add_owned(&srv, &["--label", "there", "--node", "n1"]);
    let waits = |state: &str, says: &str| {
        for (id, fit) in [(fits, true), (misfit, false)] {
            wait(&format!("{state} (fits: {fit})"), 10, || {
                explained(&srv, id).1["nodes"][0]["state"] == state
            });
            let (text, u) = explained(&srv, id);
            assert_eq!(u["then"], "wait", "{u}");
            assert_eq!(u["fits"], fit, "{u}");
            assert!(text.contains(&format!("it waits: {says}")), "{text}");
            assert_eq!(text.contains("will be escalated"), !fit, "{text}");
        }
    };
    n1.telemetry(0, 0);
    waits("full", "n1 is full");
    srv.ok(&["node", "drain", "n1"]);
    waits("draining", "n1 is draining");
    drop(n1);
    waits("offline", "n1 is offline");
}
