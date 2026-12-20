//! Typed subscription targets (schema v34): the migration of every legacy
//! `bot_subscriptions.project` key and `bot_feed` row, label subscriptions
//! hearing tasks, routines and services that carry the label, and escalated
//! task cards routed by owner, then subscriptions, never by a bot's home
//! project. Fan-out stamps real time, so tests claim at `epoch() + offset`.
mod common;
use std::collections::BTreeMap;

use axe::board;
use axe::bot::{self, NewBot};
use axe::db::{self, Actor, Changes, NewTask};
use axe::remote::epoch;
use axe::routine::{self, Template};
use axe::service::{self, NewService, Status};
use axe::subscription::{self as sub, Change, Target};
use rusqlite::Connection;
use serde_json::json;

/// Past the 1m batch of the subscriptions below.
const PAST_BATCH: i64 = 62;

fn who() -> Actor {
    Actor::new("agent")
}

fn user_version(c: &Connection) -> i64 {
    c.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

type Typed = Vec<(i64, String, String, String)>;

/// Every subscription row: (bot, kind, target, wake events), by id.
fn typed(c: &Connection) -> Typed {
    c.prepare("SELECT bot_id, target_kind, target_id, wake_events FROM subscriptions ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

/// A v33 database (`fixtures/schema-v33.sql`, as a fresh v33 server creates
/// it) with one subscription per legacy key form and feed rows of each
/// source migrates to typed targets; reopening, or opening one lowered to
/// v33, changes nothing.
#[test]
fn migrates_v33_subscription_keys_and_feed_rows_to_typed_targets() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v33.db");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(include_str!("fixtures/schema-v33.sql"))
        .unwrap();
    c.pragma_update(None, "user_version", 33).unwrap();
    c.execute_batch(
        "INSERT INTO bots (id, name, project, agent, state, created_at, updated_at)
           VALUES (1, 'cos', 'p', 'claude', 'active', 'x', 'x');
         INSERT INTO services (id, bot_id, owner, name, command, restart, enabled, created_at,
             updated_at)
           VALUES (7, 1, 'bot:cos', 'feed', 'run', 'always', 1, 'x', 'x');
         INSERT INTO bot_subscriptions (id, bot_id, project, wake_events, ride_events,
             batch_seconds, created_at, updated_at)
           VALUES (1, 1, '*', '[\"escalated\"]', '[\"new\"]', 300, 'c', 'u'),
                  (2, 1, '#42', '[\"done\"]', '[]', 60, 'c', 'u'),
                  (3, 1, 'service:7', '[\"failed\"]', '[]', 60, 'c', 'u'),
                  (4, 1, 'service:99', '[\"failed\"]', '[]', 60, 'c', 'u'),
                  (5, 1, 'service:*', '[\"crash_loop\"]', '[]', 60, 'c', 'u'),
                  (6, 1, 'routine:3', '[\"failed\"]', '[]', 60, 'c', 'u'),
                  (7, 1, 'routine:*', '[\"fired\"]', '[]', 60, 'c', 'u'),
                  (8, 1, 'p', '[\"escalated\",\"owned:done\"]', '[\"new\",\"done\"]', 300, 'c',
                   'u');
         INSERT INTO bot_feed (id, bot_id, event_id, project, task_id, event, title, mode, at)
           VALUES (1, 1, 10, 'p', 42, 'escalated', 'A task', 'ride', 'x'),
                  (2, 1, -4, 'service:7', 0, 'failed', 'feed: exit 1', 'ride', 'x'),
                  (3, 1, -5, 'routine:3', 43, 'fired', '#3 Nightly', 'ride', 'x'),
                  (4, 1, -6, 'service:99', 0, 'failed', 'gone', 'ride', 'x');",
    )
    .unwrap();
    drop(c);

    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 60);
    let want: Vec<(i64, &str, &str, &str)> = vec![
        (1, "all", "*", "[\"escalated\"]"),
        (1, "task", "42", "[\"done\"]"),
        (1, "service", "feed", "[\"failed\"]"),
        (1, "service", "*", "[\"crash_loop\"]"),
        (1, "routine", "3", "[\"failed\"]"),
        (1, "routine", "*", "[\"fired\"]"),
        (1, "label", "p", "[\"escalated\",\"owned:done\"]"),
    ];
    let got = typed(&c);
    assert_eq!(
        got.iter()
            .map(|(b, k, t, w)| (*b, k.as_str(), t.as_str(), w.as_str()))
            .collect::<Vec<_>>(),
        want,
        "the orphan service:99 row is dropped"
    );
    // Every other field as it was; the API spells each target out.
    let subs = sub::list(&c, "cos").unwrap();
    let label = subs.iter().find(|s| s.target_kind == "label").unwrap();
    assert_eq!(label.label.as_deref(), Some("p"));
    assert_eq!(label.owned, ["done"]);
    assert_eq!(label.ride, ["new", "done"]);
    assert_eq!((label.batch_seconds, label.created_at.as_str()), (300, "c"));
    let watch = subs.iter().find(|s| s.target_kind == "task").unwrap();
    assert_eq!((watch.task, watch.target_id.as_str()), (Some(42), "42"));
    assert!(subs
        .iter()
        .any(|s| s.service.as_deref() == Some("feed") && s.target_id == "feed"));
    assert_eq!(subs[0].target_kind, "all", "{subs:?}");

    let feed: Vec<(String, String, String, i64)> = c
        .prepare("SELECT source_kind, source_id, labels, task_id FROM bot_feed ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    let feed: Vec<(&str, &str, &str, i64)> = feed
        .iter()
        .map(|(k, i, l, t)| (k.as_str(), i.as_str(), l.as_str(), *t))
        .collect();
    assert_eq!(
        feed,
        [
            ("task", "42", "[\"p\"]", 42),
            ("service", "feed", "[]", 0),
            ("routine", "3", "[]", 43),
            ("service", "99", "[]", 0),
        ]
    );

    // Idempotent: reopening, and a database lowered to v33, change nothing.
    drop(c);
    let c = db::open(&path).unwrap();
    let before = typed(&c);
    c.pragma_update(None, "user_version", 33).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 60);
    assert_eq!(typed(&c), before);
}

fn new_bot(c: &mut Connection, name: &str, label: &str) {
    let b = NewBot {
        name: name.into(),
        agent: None,
        identity: "i".into(),
        conduct: "c".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec![label.into()],
    };
    bot::create(c, &who(), &b, epoch()).unwrap();
    let first = claim(c, name, epoch()).expect("creation run");
    done(c, first.run);
}

fn claim(c: &mut Connection, name: &str, now: i64) -> Option<bot::Claimed> {
    let tx = c.transaction().unwrap();
    let out = bot::claim(&tx, name, None, &format!("bot:{now}"), "d", "g", now).unwrap();
    tx.commit().unwrap();
    out
}

fn done(c: &Connection, run: i64) {
    bot::finish(c, run, Some(0), "exit", Some("s"), None, epoch()).unwrap();
}

fn bodies(c: &bot::Claimed) -> String {
    c.wakes
        .iter()
        .map(|w| w.body.clone())
        .collect::<Vec<_>>()
        .join("\n")
}

fn label_change(label: &str, wake: &[&str]) -> Change {
    Change {
        label: Some(label.into()),
        wake: Some(wake.iter().map(|e| e.to_string()).collect()),
        ride: Some(vec![]),
        batch_seconds: Some(60),
        ..Change::default()
    }
}

/// A task labelled `first`, then `labels`.
fn task(c: &mut Connection, first: &str, labels: &[&str]) -> i64 {
    let t = NewTask {
        agent: None,
        title: "Labelled task",
        detail: "",
        state: "pending",
    };
    let f = db::Fields {
        labels: std::iter::once(first)
            .chain(labels.iter().copied())
            .map(String::from)
            .collect(),
        ..Default::default()
    };
    common::add_task_full(c, &who(), &t, &[], None, None, &f).unwrap()
}

fn escalate(c: &mut Connection, id: i64) {
    let ch = Changes {
        state: Some("escalated".into()),
        ..Default::default()
    };
    assert!(db::set_task(c, &who(), id, &ch).unwrap());
}

fn template(labels: &[&str]) -> Template {
    Template {
        agent: None,
        name: "Nightly".into(),
        cron: "* * * * *".into(),
        timezone: "UTC".into(),
        title: "Nightly report".into(),
        detail: "d".into(),
        workload: None,
        owner: None,
        repos: None,
        labels: std::iter::once("other")
            .chain(labels.iter().copied())
            .map(String::from)
            .collect(),
        pre_check: None,
        model: None,
        effort: None,
        skills: None,
        uses: None,
    }
}

/// Service `svc` of bot `owner`, labelled `labels`, ran and then failed.
fn failing_service(c: &mut Connection, owner: &str, labels: &[&str]) {
    let svc = NewService {
        command: "sleep 1".into(),
        cwd: None,
        env: BTreeMap::new(),
        restart: "on-failure".into(),
        schedule: None,
        tunnel: None,
        api_token: false,
        tunnel_public: false,
    };
    service::put(c, &who(), owner, "svc", &svc, None).unwrap();
    c.execute(
        "UPDATE services SET labels=?1 WHERE name='svc'",
        [json!(labels).to_string()],
    )
    .unwrap();
    let report = |c: &mut Connection, st: Status| {
        let mut m = BTreeMap::new();
        m.insert(format!("{owner}/svc"), st);
        service::report(c, "d", "g", &m, None).unwrap();
    };
    report(
        c,
        Status {
            state: "running".into(),
            pid: Some(42),
            started_at: Some("2026-12-09T00:00:00Z".into()),
            ..Status::default()
        },
    );
    report(
        c,
        Status {
            state: "backoff".into(),
            started_at: Some("2026-12-09T00:00:00Z".into()),
            last_exit: Some("exit 7".into()),
            failures: 1,
            ..Status::default()
        },
    );
}

/// `--label x` hears a task carrying label `x` (in another project), a
/// routine labelled `x` firing and a service labelled `x` failing, each for
/// the events its wake list names; unlabelled ones stay silent, and the
/// deprecated `project` field is the same label.
#[test]
fn a_label_subscription_hears_tasks_routines_and_services_carrying_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    new_bot(&mut c, "b", "home");
    new_bot(&mut c, "svcowner", "home");
    axe::remote::register(&c, &json!({"id":"d","generation":"g"})).unwrap();
    let s = sub::subscribe(
        &mut c,
        &who(),
        "b",
        &label_change("x", &["escalated", "fired", "failed"]),
        "follow x",
        epoch(),
    )
    .unwrap();
    assert_eq!(
        (
            s.target_kind.as_str(),
            s.target_id.as_str(),
            s.label.as_deref()
        ),
        ("label", "x", Some("x"))
    );
    // Task events only: ride rejects service events; owned too.
    let mut bad = label_change("x", &["escalated"]);
    bad.ride = Some(vec!["crash_loop".into()]);
    assert!(sub::subscribe(&mut c, &who(), "b", &bad, "no", epoch()).is_err());

    let labelled = task(&mut c, "other", &["x"]);
    let plain = task(&mut c, "other", &[]);
    escalate(&mut c, labelled);
    escalate(&mut c, plain);
    let r = common::save_routine(&mut c, &who(), None, &template(&["x"]), epoch()).unwrap();
    let fired = routine::trigger(&mut c, &who(), r, "k1").unwrap();
    let quiet = common::save_routine(&mut c, &who(), None, &template(&[]), epoch()).unwrap();
    routine::trigger(&mut c, &who(), quiet, "k1").unwrap();
    failing_service(&mut c, "svcowner", &["x"]);

    let run = claim(&mut c, "b", epoch() + PAST_BATCH).expect("a batch");
    let text = bodies(&run);
    assert!(
        text.contains(&format!("#{labelled} [other, x] escalated: Labelled task")),
        "{text}"
    );
    assert!(!text.contains(&format!("#{plain} ")), "{text}");
    assert!(
        text.contains(&format!(
            "routine fired: #{r} Nightly: created task #{fired}"
        )),
        "{text}"
    );
    assert!(!text.contains(&format!("#{quiet} Nightly")), "{text}");
    assert!(text.contains("service failed: svc"), "{text}");
    done(&c, run.run);
    let sources: Vec<(String, String, String)> = c
        .prepare(
            "SELECT f.source_kind, f.source_id, f.labels FROM bot_feed f JOIN bots b
               ON b.id=f.bot_id WHERE b.name='b' ORDER BY f.id",
        )
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(
        sources.contains(&(
            "task".into(),
            labelled.to_string(),
            "[\"other\",\"x\"]".into()
        )),
        "{sources:?}"
    );
    assert!(sources.contains(&("routine".into(), r.to_string(), "[\"other\",\"x\"]".into())));
    assert!(sources.contains(&("service".into(), "svc".into(), "[\"x\"]".into())));

    // The deprecated `project` names the same label subscription, and
    // unsubscribing by label removes it.
    let again: Change = serde_json::from_value(serde_json::json!({"project": "x"})).unwrap();
    let s = sub::subscribe(&mut c, &who(), "b", &again, "same", epoch()).unwrap();
    assert_eq!(s.wake, ["escalated", "fired", "failed"], "kept");
    assert_eq!(sub::list(&c, "b").unwrap().len(), 1);
    sub::unsubscribe_from(&mut c, &who(), "b", &Target::Label(Some("x")), "q").unwrap();
    assert!(sub::list(&c, "b").unwrap().is_empty());
}

/// A service's own subscription decides before a label one: a bot
/// subscribed to the service without `failed` is not woken by its label.
#[test]
fn a_specific_subscription_decides_before_a_label_one() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    new_bot(&mut c, "b", "home");
    axe::remote::register(&c, &json!({"id":"d","generation":"g"})).unwrap();
    sub::subscribe(
        &mut c,
        &who(),
        "b",
        &label_change("x", &["failed"]),
        "x",
        epoch(),
    )
    .unwrap();
    // `b` owns the service, so it is subscribed to it (failed, crash_loop);
    // narrow that to started only.
    failing_service(&mut c, "b", &["x"]);
    let ch = Change {
        service: Some("svc".into()),
        wake: Some(vec!["started".into()]),
        ..Change::default()
    };
    sub::subscribe(&mut c, &who(), "b", &ch, "only starts", epoch()).unwrap();
    let before: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_feed WHERE source_kind='service'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    c.execute("DELETE FROM bot_feed", []).unwrap();
    failing_service(&mut c, "b", &["x"]);
    let after: Vec<String> = c
        .prepare("SELECT event FROM bot_feed WHERE source_kind='service' ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(
        before >= 1,
        "the default subscription heard the first failure"
    );
    assert!(!after.contains(&"failed".to_string()), "{after:?}");
}

/// An escalated task's card goes to its owner bot; with no bot owner, to
/// every bot following it by label (its project counts), all or a watch;
/// with none of those, to no bot (the owner directly). A bot's home
/// project alone never routes it.
#[test]
fn escalated_cards_route_by_owner_then_subscriptions_not_home_project() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    for (name, project) in [("home", "p"), ("lab", "z"), ("own", "z"), ("eye", "z")] {
        new_bot(&mut c, name, project);
    }
    sub::subscribe(
        &mut c,
        &who(),
        "lab",
        &label_change("x", &["escalated"]),
        "x",
        epoch(),
    )
    .unwrap();
    let needs = |c: &Connection, b: &str| -> Vec<i64> {
        board::card_needs(c, b)
            .unwrap()
            .iter()
            .map(|n| n.task)
            .collect()
    };

    // Cards of tasks no bot owns (history from before task 3390) follow
    // subscriptions. In home's project, unlabelled: nobody's card.
    let orphan = task(&mut c, "p", &[]);
    common::legacy_unowned(&c, orphan);
    escalate(&mut c, orphan);
    // Labelled x: lab follows it.
    let labelled = task(&mut c, "p", &["x"]);
    common::legacy_unowned(&c, labelled);
    escalate(&mut c, labelled);
    // Owned by bot:own and labelled x: only its owner.
    let owned = task(&mut c, "p", &["x"]);
    let ch = Changes {
        owner: Some("bot:own".into()),
        ..Default::default()
    };
    db::set_task(&mut c, &who(), owned, &ch).unwrap();
    escalate(&mut c, owned);
    // Watched by eye.
    let watched = task(&mut c, "q", &[]);
    common::legacy_unowned(&c, watched);
    let w = Change {
        task: Some(watched),
        ..Change::default()
    };
    sub::subscribe(&mut c, &who(), "eye", &w, "watch", epoch()).unwrap();
    escalate(&mut c, watched);

    assert!(needs(&c, "home").is_empty(), "home project alone");
    assert_eq!(needs(&c, "lab"), [labelled]);
    assert_eq!(needs(&c, "own"), [owned]);
    assert_eq!(needs(&c, "eye"), [watched]);

    // A subscription to all follows every task with no bot owner.
    let all = Change {
        all: true,
        ..Change::default()
    };
    sub::subscribe(&mut c, &who(), "home", &all, "all", epoch()).unwrap();
    assert_eq!(needs(&c, "home"), [orphan, labelled, watched]);
    sub::unsubscribe_from(&mut c, &who(), "home", &Target::All, "q").unwrap();
    // The label of a project subscription is the task's project.
    sub::subscribe(
        &mut c,
        &who(),
        "home",
        &Change::default(),
        "own project",
        epoch(),
    )
    .unwrap();
    assert_eq!(needs(&c, "home"), [orphan, labelled]);
}
