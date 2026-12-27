//! P8 guard: storage writes task events and passes each to the event sink
//! bound at the crate root (`EVENT_SINK`), so every task writer wakes a
//! matching subscriber in the same transaction. One test per writer path:
//! the HTTP API, a node operation and the routine tick.
mod common;

use axe::bot::{self, NewBot};
use axe::db::{self, Actor};
use axe::remote::{self, epoch};
use axe::routine::{self, Template};
use axe::subscription::{self as sub, Change, EVENTS};
use rusqlite::Connection;
use serde_json::{json, Value};

/// Bot `b` labelled `a`, subscribed to every task event carrying it.
fn subscriber(c: &mut Connection) {
    let who = Actor::new("test");
    let b = NewBot {
        name: "b".into(),
        agent: None,
        identity: "i".into(),
        conduct: "c".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["a".into()],
    };
    bot::create(c, &who, &b, epoch()).unwrap();
    let all = Change {
        wake: Some(EVENTS.iter().map(|e| e.to_string()).collect()),
        ride: Some(vec![]),
        ..Default::default()
    };
    sub::subscribe(c, &who, "b", &all, "test", epoch()).unwrap();
}

/// The events bot `b` was woken for on `task`.
fn wakes(c: &Connection, task: i64) -> Vec<String> {
    c.prepare(
        "SELECT f.event FROM bot_feed f JOIN bots b ON b.id=f.bot_id
         WHERE b.name='b' AND f.task_id=?1 AND f.mode='wake' AND f.wake_id IS NOT NULL
         ORDER BY f.event_id",
    )
    .unwrap()
    .query_map([task], |r| r.get(0))
    .unwrap()
    .collect::<rusqlite::Result<_>>()
    .unwrap()
}

#[test]
fn http_task_writes_wake_a_subscriber() {
    let d = tempfile::tempdir().unwrap();
    let s = common::Server::start(d.path());
    let mut c = db::open(&s.db).unwrap();
    subscriber(&mut c);
    let id = s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "a",
        "--title",
        "t",
    ]);
    let id: i64 = id.trim().parse().unwrap();
    s.ok(&[
        "task",
        "escalate",
        &id.to_string(),
        "--blocked",
        "x",
        "--resolver",
        "owner: y",
        "--resume",
        "z",
        "--class",
        "decision",
    ]);
    assert_eq!(wakes(&c, id), ["new", "escalated"]);
}

#[test]
fn node_operations_wake_a_subscriber() {
    let d = tempfile::tempdir().unwrap();
    let mut c = db::open(&d.path().join("db")).unwrap();
    subscriber(&mut c);
    let t = db::NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    let f = db::Fields {
        labels: vec!["a".into()],
        ..Default::default()
    };
    let id = common::add_task_full(&mut c, &Actor::new("human"), &t, &[], None, None, &f).unwrap();
    let reg = remote::register(&c, &json!({"id":"one","generation":""})).unwrap();
    let op = |op_id: &str, op: &str, body: Value| {
        let v = json!({"dispatcher":"one","generation":reg["generation"],
            "operation_id":op_id,"op":op,"body":common::dispatched(&c, "one", op, body)});
        remote::operation(&c, &v).unwrap()
    };
    op("claim", "claim", json!({"claim":"dispatch:c","max_runs":3}));
    op(
        "block",
        "block",
        json!({"task":id,"claim":"dispatch:c","note":"stuck"}),
    );
    assert_eq!(wakes(&c, id), ["new", "escalated"]);
}

#[test]
fn routine_tick_wakes_a_subscriber() {
    let d = tempfile::tempdir().unwrap();
    let mut c = db::open(&d.path().join("db")).unwrap();
    subscriber(&mut c);
    let t = Template {
        agent: None,
        name: "R".into(),
        cron: "* * * * *".into(),
        timezone: "UTC".into(),
        title: "Tick".into(),
        detail: "## Outcome\nx\n## Verify\ny".into(),
        workload: None,
        owner: None,
        repos: None,
        labels: vec!["a".into()],
        pre_check: None,
        model: None,
        effort: None,
        skills: None,
        uses: None,
    };
    common::save_routine(&mut c, &Actor::new("test"), None, &t, 0).unwrap();
    assert_eq!(routine::tick(&mut c, 60).unwrap(), 1);
    let id: i64 = c
        .query_row(
            "SELECT id FROM tasks WHERE EXISTS (SELECT 1 FROM json_each(labels) WHERE value='a')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(wakes(&c, id), ["new"]);
}
