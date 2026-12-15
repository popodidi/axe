//! Why a task waits for its wake time (`db::wait_why`): the waiter's own
//! reason, a retry after a model API error, or a hold for a healthy runtime,
//! read from the events that set the wake time and shown by `axe task
//! show`/`list` and the task JSON.
mod common;
use axe::db::{self, Actor, Changes, Claim, WaitWhy};
use axe::{dispatch, remote};
use rusqlite::Connection;
use serde_json::{json, Value};

/// A registered node speaking the dispatcher protocol.
struct Node {
    generation: Value,
    ops: u32,
}

impl Node {
    fn register(c: &Connection) -> Node {
        let reg = remote::register(c, &json!({"id":"one","generation":""})).unwrap();
        Node {
            generation: reg["generation"].clone(),
            ops: 0,
        }
    }

    fn call(&mut self, c: &Connection, op: &str, body: Value) -> Value {
        self.ops += 1;
        let v = json!({"dispatcher":"one","generation":self.generation,
            "operation_id":format!("{op}{}", self.ops),"op":op,"body":body});
        remote::operation(c, &v).unwrap()
    }

    /// Claims `task`; returns the claim.
    fn claim(&mut self, c: &Connection) -> String {
        let claim = format!("dispatch:{}", self.ops);
        let r = self.call(c, "claim", json!({"claim":claim,"max_runs":5}));
        assert!(matches!(
            serde_json::from_value(r).unwrap(),
            Claim::Claimed(_)
        ));
        claim
    }

    /// Claims and starts a run of `task`: the run id.
    fn start(&mut self, c: &Connection, task: i64) -> i64 {
        let claim = self.claim(c);
        let run = self
            .call(
                c,
                "prepare",
                json!({"task":task,"claim":claim,"agent":"a","mode":"fresh","session_id":"s",
                    "log":"/tmp/x.log","session":{"agent":"a","session_id":"s","resume_count":0},
                    "event":{}}),
            )
            .as_i64()
            .unwrap();
        self.call(c, "started", json!({"run":run}));
        run
    }
}

fn setup(dir: &std::path::Path) -> (Connection, i64, Node) {
    let mut c = db::open(&dir.join("db")).unwrap();
    let t = db::NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    let id = common::add_task(&mut c, &Actor::new("human"), &t).unwrap();
    let node = Node::register(&c);
    (c, id, node)
}

fn why(c: &Connection, id: i64) -> Option<WaitWhy> {
    db::get_task(c, id).unwrap().wait
}

/// The task list (full and summary rows) carries the same reason.
fn listed(c: &Connection, id: i64) -> (Option<WaitWhy>, Option<WaitWhy>) {
    let f = db::Filter {
        include_done: true,
        ..Default::default()
    };
    let full = db::list_tasks(c, &f).unwrap();
    let mut out = vec![];
    db::write_task_list(c, &f, db::ListShape::Summary, None, &mut out).unwrap();
    let summary: db::TaskList = serde_json::from_slice(&out).unwrap();
    let pick = |w: Vec<(i64, Option<WaitWhy>)>| w.into_iter().find(|(i, _)| *i == id).unwrap().1;
    (
        pick(full.into_iter().map(|t| (t.id, t.wait)).collect()),
        pick(summary.tasks.into_iter().map(|t| (t.id, t.wait)).collect()),
    )
}

#[test]
fn a_timed_wait_shows_the_waiters_reason_verbatim() {
    let d = tempfile::tempdir().unwrap();
    let (mut c, id, mut node) = setup(d.path());
    let run = node.start(&c, id);
    let reason = "check run 123: green -> merge at head abc123";
    db::wait(&mut c, &Actor::new("agent"), id, &[], Some("+15m"), reason).unwrap();
    // A later note from someone else is not the reason.
    let note = Changes {
        note: Some("looked at it".into()),
        ..Default::default()
    };
    db::set_task(&mut c, &Actor::new("human"), id, &note).unwrap();
    node.call(
        &c,
        "finish",
        json!({"run":run,"code":0,"resumed":false,"note":"exit","event":{}}),
    );
    let want = WaitWhy {
        kind: "wait".into(),
        reason: reason.into(),
        class: None,
        by: "agent".into(),
    };
    assert_eq!(why(&c, id), Some(want.clone()));
    assert_eq!(listed(&c, id), (Some(want.clone()), Some(want)));

    let t = db::get_task(&c, id).unwrap();
    let show = dispatch::format_show(&t);
    assert!(
        show.contains(&format!(
            "\nwaiting: waiting until {}: {reason}; becomes ready automatically",
            t.not_before.as_deref().unwrap()
        )),
        "{show}"
    );
    assert_eq!(
        dispatch::wait_why_short(&t, 12).as_deref(),
        Some("check run 12…")
    );
    let json = serde_json::to_value(&t).unwrap();
    assert_eq!(json["wait"]["kind"], "wait");

    // The wake time passes: no reason any more.
    c.execute(
        "UPDATE tasks SET not_before = '2000-01-01T00:00:00Z' WHERE id = ?1",
        [id],
    )
    .unwrap();
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(t.wait, None);
    assert!(serde_json::to_value(&t).unwrap().get("wait").is_none());
}

#[test]
fn a_quota_retry_names_the_cause_and_class() {
    let d = tempfile::tempdir().unwrap();
    let (c, id, mut node) = setup(d.path());
    let run = node.start(&c, id);
    let reset = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
        + 7200;
    let error = json!({"class":"quota_exhausted","status":429,
        "message":"quota_exhausted: usage limit reached","retry_at":reset});
    node.call(
        &c,
        "finish",
        json!({"run":run,"code":1,"resumed":false,"note":"session exited 1",
               "api_error":error,"event":{}}),
    );
    let w = why(&c, id).expect("a retry reason");
    assert_eq!(
        (w.kind.as_str(), w.class.as_deref(), w.by.as_str()),
        ("retry", Some("quota_exhausted"), "dispatcher")
    );
    assert_eq!(w.reason, "429 quota_exhausted: usage limit reached");
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(
        dispatch::wait_why(&t).as_deref(),
        Some("retry after quota limit (quota_exhausted)")
    );
    assert!(dispatch::format_show(&t)
        .contains("retry after quota limit (quota_exhausted); becomes ready automatically"));
}

#[test]
fn a_hold_for_a_healthy_runtime_and_other_wake_times() {
    let d = tempfile::tempdir().unwrap();
    let (mut c, id, mut node) = setup(d.path());
    let claim = node.claim(&c);
    node.call(
        &c,
        "release",
        json!({"task":id,"claim":claim,"wait":600,
               "note":format!("{}, retrying in 600s: claude-1 limited until 10:00", db::HELD_NOTE)}),
    );
    let w = why(&c, id).unwrap();
    assert_eq!(
        (w.kind.as_str(), w.reason.as_str()),
        ("held", "claude-1 limited until 10:00")
    );

    // The owner moves the wake time with a note of their own.
    let tx = c.transaction().unwrap();
    let later = Changes {
        not_before: Some("+2h".into()),
        note: Some("after the release window".into()),
        ..Default::default()
    };
    db::apply_changes(&tx, &Actor::new("human"), id, &later, None).unwrap();
    tx.commit().unwrap();
    let w = why(&c, id).unwrap();
    assert_eq!(
        (w.kind.as_str(), w.reason.as_str(), w.by.as_str()),
        ("other", "after the release window", "human")
    );

    // Without a note: who set it.
    let tx = c.transaction().unwrap();
    let again = Changes {
        not_before: Some("+3h".into()),
        ..Default::default()
    };
    db::apply_changes(&tx, &Actor::new("human"), id, &again, None).unwrap();
    tx.commit().unwrap();
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(t.wait.as_ref().unwrap().reason, "");
    assert_eq!(dispatch::wait_why(&t).as_deref(), Some("set by human"));

    // Not pending: no reason.
    let tx = c.transaction().unwrap();
    let hold = Changes {
        state: Some("blocked".into()),
        ..Default::default()
    };
    db::apply_changes(&tx, &Actor::new("human"), id, &hold, None).unwrap();
    tx.commit().unwrap();
    assert_eq!(why(&c, id), None);
}
