//! What the activity log says once a day of how much a server has (`axe-core`
//! `telemetry/scale.rs`): the counts over a real database, and one real
//! server that starts again the same day.
mod common;

use axe::bot::{self, NewBot};
use axe::db::{self, Actor, NewTask};
use axe_core::telemetry::scale::read;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

/// 2026-12-24T12:00:00Z
const NOW: i64 = 1_798_113_600;
const HOUR: i64 = 3600;

fn empty() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let c = db::open(&dir.path().join("t.db")).unwrap();
    (dir, c)
}

/// `item total/active` of each line.
fn lines(c: &Connection) -> Vec<String> {
    let seen = read(c, NOW).into_iter().map(|s| {
        let active = s.active.map_or("none", |a| a.name().text());
        format!(
            "{} {}/{active}",
            s.item.name().text(),
            s.total.name().text()
        )
    });
    seen.collect()
}

fn at(hours_ago: i64) -> String {
    bot::ts(NOW - hours_ago * HOUR)
}

fn add_bot(c: &mut Connection, name: &str) -> i64 {
    let b = NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: "I".into(),
        conduct: "C".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![],
    };
    bot::create(c, &Actor::new("human"), &b, NOW).unwrap();
    c.query_row("SELECT id FROM bots WHERE name=?1", [name], |r| r.get(0))
        .unwrap()
}

/// A run from `from` to `to` hours ago, or one that goes on.
fn bot_run(c: &Connection, bot: i64, from: i64, to: Option<i64>) {
    c.execute(
        "INSERT INTO bot_runs(bot_id,agent,mode,claim,dispatcher,generation,started_at,ended_at)
         VALUES (?1,'fake','fresh','c','d','g',?2,?3)",
        params![bot, at(from), to.map(at)],
    )
    .unwrap();
}

fn task(c: &mut Connection, run: Option<(i64, Option<i64>)>) -> i64 {
    let new = NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    };
    let id = common::add_task(c, &Actor::new("human"), &new).unwrap();
    if let Some((from, to)) = run {
        c.execute(
            "INSERT INTO runs(task_id,agent,mode,claim,started_at,ended_at,log_path)
             VALUES (?1,'fake','fresh','c',?2,?3,'/l')",
            params![id, at(from), to.map(at)],
        )
        .unwrap();
    }
    id
}

fn routine(c: &Connection, archived: bool, fired: Option<(i64, i64)>) {
    c.execute(
        "INSERT INTO routines(config,enabled,archived,next_at,created_at,updated_at)
         VALUES ('{}',1,?1,0,?2,?2)",
        params![archived, at(900)],
    )
    .unwrap();
    let id = c.last_insert_rowid();
    if let Some((hours, task)) = fired {
        c.execute(
            "INSERT INTO routine_occurrences(routine_id,identity,task_id,snapshot,created_at)
             VALUES (?1,'i',?2,'{}',?3)",
            params![id, task, at(hours)],
        )
        .unwrap();
    }
}

fn schedule(c: &Connection, bot: i64, name: &str, fired: Option<i64>) {
    c.execute(
        "INSERT INTO bot_schedules(bot_id,name,cron,timezone,objective,enabled,next_at,
           last_fired_at,created_at,updated_at)
         VALUES (?1,?2,'0 9 * * *','UTC','o',1,?3,?4,?3,?3)",
        params![bot, name, at(0), fired.map(at)],
    )
    .unwrap();
}

fn service(c: &Connection, name: &str, cron: bool, status: Value) {
    let cron = cron.then_some(r#"{"cron":"0 9 * * *","timezone":"UTC"}"#);
    c.execute(
        "INSERT INTO services(owner,name,command,restart,enabled,status,created_at,updated_at,
           schedule,node)
         VALUES ('bot:a',?1,'true','always',1,?2,?3,?3,?4,'node:n1')",
        params![name, status.to_string(), at(900), cron],
    )
    .unwrap();
}

fn node(c: &Connection, name: &str, state: &str, heard: i64) {
    c.execute(
        "INSERT INTO nodes(name,state,created_at) VALUES (?1,?2,?3)",
        params![name, state, at(900)],
    )
    .unwrap();
    c.execute(
        "INSERT INTO dispatcher(id,generation,expires) VALUES (?1,'g',?2)",
        params![name, NOW - heard * HOUR],
    )
    .unwrap();
}

#[test]
fn an_empty_install_has_none_of_anything() {
    let (_dir, c) = empty();
    assert_eq!(
        lines(&c),
        [
            "bot 0/0",
            "routine 0/0",
            "service 0/0",
            "node 0/none",
            "task 0/0"
        ]
    );
}

#[test]
fn what_is_there_and_what_was_active_are_counted_apart() {
    let (_dir, mut c) = empty();
    let bots: Vec<i64> = ["a", "b", "c", "d", "gone"]
        .map(|n| add_bot(&mut c, n))
        .into();
    // Ended in the day, still going since before it, over before it, never.
    bot_run(&c, bots[0], 30, Some(23));
    bot_run(&c, bots[0], 3, Some(2));
    bot_run(&c, bots[1], 40, None);
    bot_run(&c, bots[2], 30, Some(25));
    // An archived bot does not count, whatever it did, nor do its schedules.
    bot_run(&c, bots[4], 2, Some(1));
    schedule(&c, bots[4], "s", Some(1));
    axe_core::bot_archive::archive(&mut c, &Actor::new("human"), "gone", None, None).unwrap();

    let first = task(&mut c, Some((5, Some(4))));
    let old = task(&mut c, Some((90, Some(80))));
    task(&mut c, Some((30, None)));
    let never = task(&mut c, None);

    routine(&c, false, Some((4, first)));
    routine(&c, false, Some((80, old)));
    routine(&c, false, None);
    routine(&c, true, Some((1, never)));
    schedule(&c, bots[0], "morning", Some(3));
    schedule(&c, bots[0], "weekly", Some(100));
    schedule(&c, bots[1], "new", None);

    node(&c, "n1", "active", 0);
    node(&c, "n2", "draining", 200);
    node(&c, "n3", "removed", 0);

    // Active: up for weeks; started in the day; ended in it; a cron run.
    let up = |node: &str| json!({"state": "running", "started_at": at(500), "dispatcher": node, "reported_at": at(500)});
    service(&c, "up", false, up("n1"));
    service(
        &c,
        "new",
        false,
        json!({"state": "backoff", "started_at": at(1)}),
    );
    let ended = json!({"state": "stopped", "started_at": at(500), "reported_at": at(5)});
    service(&c, "ended", false, ended.clone());
    service(
        &c,
        "ran",
        true,
        json!({"state": "scheduled", "started_at": at(6), "finished_at": at(6)}),
    );
    // Idle: its node is gone for a week; stopped long ago; never started; a
    // cron run of last month, though the node reported it today.
    service(&c, "lost", false, up("n2"));
    service(
        &c,
        "off",
        false,
        json!({"state": "stopped", "started_at": at(500), "reported_at": at(90)}),
    );
    service(&c, "never", false, json!({}));
    service(
        &c,
        "monthly",
        true,
        json!({"state": "scheduled", "started_at": at(500), "finished_at": at(500), "reported_at": at(5)}),
    );

    assert_eq!(
        lines(&c),
        [
            "bot 3_to_5/2",
            "routine 6_to_10/2",
            "service 6_to_10/3_to_5",
            "node 2/none",
            "task 3_to_5/2"
        ]
    );
}

/// The rest is still told, and the one that failed is not told as 0.
#[test]
fn what_cannot_be_read_is_left_out() {
    let (_dir, mut c) = empty();
    add_bot(&mut c, "a");
    service(&c, "s", false, json!("not a status"));
    c.execute_batch("PRAGMA foreign_keys=OFF; DROP TABLE routine_occurrences;")
        .unwrap();
    assert_eq!(lines(&c), ["bot 1/0", "node 0/none", "task 0/0"]);
}
