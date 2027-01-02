//! Bot task-event subscriptions: batching, ride-alongs, validation and
//! durability. Fan-out stamps real time, so tests claim at `epoch() + offset`.
mod common;
use axe::bot::{self, NewBot};
use axe::db::{self, Actor, Changes, NewTask};
use axe::remote::epoch;
use axe::subscription::{self as sub, Change};
use rusqlite::Connection;

const BATCH: i64 = 300;
const PAST_BATCH: i64 = BATCH + 2;

fn who() -> Actor {
    Actor::new("agent")
}

/// A bot on project `a` whose creation wake has already been handled.
fn rig() -> (tempfile::TempDir, std::path::PathBuf, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let mut c = db::open(&path).unwrap();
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
    bot::create(&mut c, &who(), &b, epoch()).unwrap();
    let first = claim(&mut c, epoch()).expect("creation run");
    done(&c, first.run);
    (dir, path, c)
}

fn claim(c: &mut Connection, now: i64) -> Option<bot::Claimed> {
    let tx = c.transaction().unwrap();
    let out = bot::claim(&tx, "b", None, &format!("bot:{now}"), "d", "g", now).unwrap();
    tx.commit().unwrap();
    out
}

fn done(c: &Connection, run: i64) {
    bot::finish(c, run, Some(0), "exit", Some("s"), None, epoch()).unwrap();
}

fn subscribe_default(c: &mut Connection) {
    sub::subscribe(c, &who(), "b", &Change::default(), "test", epoch()).unwrap();
}

fn add(c: &mut Connection, label: &str, actor: &Actor) -> i64 {
    let t = NewTask {
        agent: None,
        title: "a   task\ntitle",
        detail: "",
        state: "pending",
    };
    let f = db::Fields {
        labels: vec![label.into()],
        ..Default::default()
    };
    common::add_task_full(c, actor, &t, &[], None, None, &f).unwrap()
}

fn set(c: &mut Connection, id: i64, state: &str, actor: &Actor) {
    let ch = Changes {
        state: Some(state.into()),
        ..Default::default()
    };
    assert!(db::set_task(c, actor, id, &ch).unwrap());
}

fn escalated(c: &mut Connection, project: &str) -> i64 {
    let id = add(c, project, &who());
    set(c, id, "escalated", &who());
    id
}

fn ready(c: &Connection, offset: i64) -> bool {
    !bot::ready(c, epoch() + offset).unwrap().is_empty()
}

fn bodies(c: &bot::Claimed) -> String {
    c.wakes
        .iter()
        .map(|w| w.body.clone())
        .collect::<Vec<_>>()
        .join("\n")
}

fn batches(c: &bot::Claimed) -> usize {
    c.wakes
        .iter()
        .filter(|w| w.body.starts_with("Subscribed task events"))
        .count()
}

#[test]
fn off_by_default() {
    let (_d, _p, mut c) = rig();
    escalated(&mut c, "a");
    assert!(!ready(&c, PAST_BATCH));
    assert!(sub::list(&c, "b").unwrap().is_empty());
}

#[test]
fn default_subscription_has_the_agreed_settings_and_is_audited() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let s = &sub::list(&c, "b").unwrap()[0];
    assert_eq!(
        (s.target_kind.as_str(), s.target_id.as_str()),
        ("label", "a")
    );
    assert_eq!(s.wake, ["escalated"]);
    assert_eq!(s.ride, ["new", "done"]);
    assert_eq!(s.batch_seconds, 300);
    let ev = bot::events(&c, "b", 5).unwrap();
    assert!(
        ev.iter()
            .any(|e| e.kind == "subscribe" && e.body.contains("\"why\":\"test\"")),
        "{ev:?}"
    );
    sub::unsubscribe(&mut c, &who(), "b", None, "bye").unwrap();
    assert!(sub::list(&c, "b").unwrap().is_empty());
    let ev = bot::events(&c, "b", 5).unwrap();
    assert!(ev.iter().any(|e| e.kind == "unsubscribe"), "{ev:?}");
}

#[test]
fn three_escalations_in_a_window_are_one_run_listing_all() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let ids: Vec<i64> = (0..3).map(|_| escalated(&mut c, "a")).collect();
    assert!(!ready(&c, BATCH - 5), "not due inside the window");
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("one run");
    let body = bodies(&run);
    for id in ids {
        assert!(
            body.contains(&format!("#{id} [a] escalated: a task title")),
            "{body}"
        );
    }
    done(&c, run.run);
    assert!(!ready(&c, PAST_BATCH), "exactly one run");
}

#[test]
fn several_projects_share_one_batch_and_an_event_is_delivered_once() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let all = Change {
        all: true,
        ..Default::default()
    };
    sub::subscribe(&mut c, &who(), "b", &all, "all", epoch()).unwrap();
    let in_a = escalated(&mut c, "a");
    let in_z = escalated(&mut c, "z");
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("run");
    assert_eq!(batches(&run), 1, "{:?}", run.wakes);
    let body = bodies(&run);
    assert_eq!(
        body.matches(&format!("#{in_a} [a] escalated")).count(),
        1,
        "{body}"
    );
    assert_eq!(
        body.matches(&format!("#{in_z} [z] escalated")).count(),
        1,
        "{body}"
    );
}

#[test]
fn a_task_created_escalated_counts_as_an_escalation() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let t = NewTask {
        agent: None,
        title: "held from birth",
        detail: "",
        state: "escalated",
    };
    let f = db::Fields {
        labels: vec!["a".into()],
        ..Default::default()
    };
    let id = common::add_task_full(&mut c, &who(), &t, &[], None, None, &f).unwrap();
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("wakes");
    let body = bodies(&run);
    assert!(body.contains(&format!("#{id} [a] escalated")), "{body}");
}

#[test]
fn changed_batch_and_event_set_take_effect() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let change = Change {
        wake: Some(vec!["done".into()]),
        ride: Some(vec![]),
        batch_seconds: Some(60),
        ..Default::default()
    };
    let s = sub::subscribe(&mut c, &who(), "b", &change, "tune", epoch()).unwrap();
    assert_eq!(
        (s.wake.as_slice(), s.batch_seconds),
        (&["done".to_string()][..], 60)
    );
    assert!(s.ride.is_empty());
    let id = escalated(&mut c, "a");
    assert!(!ready(&c, 3600), "escalated no longer wakes");
    set(&mut c, id, "done", &who());
    assert!(!ready(&c, 50));
    assert!(ready(&c, 62), "60s batch applies");
}

#[test]
fn unchanged_fields_are_kept_on_a_partial_update() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let change = Change {
        batch_seconds: Some(600),
        ..Default::default()
    };
    let s = sub::subscribe(&mut c, &who(), "b", &change, "slower", epoch()).unwrap();
    assert_eq!(s.wake, ["escalated"]);
    assert_eq!(s.ride, ["new", "done"]);
}

#[test]
fn ride_along_never_causes_a_run_and_appears_once() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let id = add(&mut c, "a", &who());
    set(&mut c, id, "done", &who());
    assert!(!ready(&c, 3600), "ride-along must not wake");
    bot::add_wake(&mut c, &who(), "b", epoch(), "ping", None, epoch()).unwrap();
    let run = claim(&mut c, epoch() + 1).expect("run");
    let body = bodies(&run);
    assert!(body.contains(&format!("new 1 (#{id})")), "{body}");
    assert!(body.contains(&format!("done 1 (#{id})")), "{body}");
    done(&c, run.run);
    bot::add_wake(&mut c, &who(), "b", epoch(), "ping2", None, epoch()).unwrap();
    let next = claim(&mut c, epoch() + 1).expect("run");
    assert!(
        !bodies(&next).contains("Task events since"),
        "{}",
        bodies(&next)
    );
}

#[test]
fn ride_along_digest_is_capped() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    for _ in 0..200 {
        add(&mut c, "a", &who());
    }
    bot::add_wake(&mut c, &who(), "b", epoch(), "ping", None, epoch()).unwrap();
    let body = bodies(&claim(&mut c, epoch() + 1).expect("run"));
    assert!(body.contains("new 200 ("), "{body}");
    assert!(body.contains("+190 more"), "{body}");
    assert!(body.len() < 400, "{}", body.len());
}

#[test]
fn large_batches_are_capped_but_count_everything() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    for _ in 0..80 {
        escalated(&mut c, "a");
    }
    let body = bodies(&claim(&mut c, epoch() + PAST_BATCH).expect("run"));
    assert!(body.contains("events, 80 "), "{body}");
    assert!(body.contains("+30 more:"), "{body}");
    assert!(body.contains("+10 more"), "{body}");
    assert_eq!(body.matches("escalated:").count(), 50, "{body}");
}

#[test]
fn invalid_config_is_rejected_and_stores_nothing() {
    let (_d, _p, mut c) = rig();
    let bad = [
        Change {
            wake: Some(vec!["exploded".into()]),
            ..Default::default()
        },
        Change {
            ride: Some(vec!["nope".into()]),
            ..Default::default()
        },
        Change {
            batch_seconds: Some(59),
            ..Default::default()
        },
        Change {
            batch_seconds: Some(86_401),
            ..Default::default()
        },
        Change {
            wake: Some(vec![]),
            ride: Some(vec![]),
            ..Default::default()
        },
        Change {
            wake: Some(vec!["done".into()]),
            ride: Some(vec!["done".into()]),
            ..Default::default()
        },
        Change {
            label: Some("has space".into()),
            ..Default::default()
        },
    ];
    for b in &bad {
        assert!(
            sub::subscribe(&mut c, &who(), "b", b, "x", epoch()).is_err(),
            "{b:?}"
        );
    }
    assert!(sub::subscribe(&mut c, &who(), "b", &Change::default(), " ", epoch()).is_err());
    assert!(sub::list(&c, "b").unwrap().is_empty());
    assert!(sub::unsubscribe(&mut c, &who(), "b", None, "none").is_err());
}

#[test]
fn restart_mid_batch_loses_and_duplicates_nothing() {
    let (_d, path, mut c) = rig();
    subscribe_default(&mut c);
    let before = escalated(&mut c, "a");
    drop(c);
    let mut c = db::open(&path).unwrap();
    let after = escalated(&mut c, "a");
    drop(c);
    let mut c = db::open(&path).unwrap();
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("run");
    assert_eq!(batches(&run), 1);
    let body = bodies(&run);
    assert_eq!(
        body.matches(&format!("#{before} [a] escalated")).count(),
        1,
        "{body}"
    );
    assert_eq!(
        body.matches(&format!("#{after} [a] escalated")).count(),
        1,
        "{body}"
    );
    done(&c, run.run);
    assert!(!ready(&c, PAST_BATCH));
}

#[test]
fn run_lost_to_a_restart_redelivers_once_and_ride_alongs_do_not_force_a_run() {
    let (_d, path, mut c) = rig();
    subscribe_default(&mut c);
    let esc = escalated(&mut c, "a");
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("run");
    assert!(
        bodies(&run).contains("Task events since"),
        "{}",
        bodies(&run)
    );
    drop(c);
    let mut c = db::open(&path).unwrap();
    bot::reconcile(&c, "d", "server restart").unwrap();
    let again = claim(&mut c, epoch() + PAST_BATCH).expect("redelivered");
    let body = bodies(&again);
    assert_eq!(
        body.matches(&format!("#{esc} [a] escalated")).count(),
        1,
        "{body}"
    );
    assert_eq!(body.matches("Task events since").count(), 1, "{body}");
    done(&c, again.run);
    assert!(!ready(&c, PAST_BATCH));

    // A failure with only ride-alongs leaves no wake to retry.
    let (_d2, _p2, mut c) = rig();
    subscribe_default(&mut c);
    add(&mut c, "a", &who());
    bot::add_wake(&mut c, &who(), "b", epoch(), "ping", None, epoch()).unwrap();
    let run = claim(&mut c, epoch() + 1).expect("run");
    bot::reconcile(&c, "d", "restart").unwrap();
    c.execute(
        "DELETE FROM bot_wakes WHERE key NOT LIKE 'ride:%' AND run_id IS NULL",
        [],
    )
    .unwrap();
    assert!(
        !ready(&c, 1),
        "ride-along wake was left queued by run {}",
        run.run
    );
}

const CHAT: &str = "telegram:42";

fn wake_in(c: &mut Connection, context: &str) {
    let (who, now) = (who(), epoch());
    bot::add_wake_in(c, &who, "b", now, "ping", None, None, Some(context), now).unwrap();
}

#[test]
fn ride_alongs_wait_through_a_chat_run_for_the_next_background_run() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let id = add(&mut c, "a", &who());
    wake_in(&mut c, CHAT);
    let chat = claim(&mut c, epoch() + 1).expect("chat run");
    assert_eq!(chat.context.as_deref(), Some(CHAT));
    assert!(!bodies(&chat).contains("Task events since"));
    assert!(!ready(&c, 3600), "the digest must not wait as a wake");
    assert!(claim(&mut c, epoch() + 3600).is_none(), "no run of its own");
    done(&c, chat.run);
    assert!(!ready(&c, 3600));

    let digest = format!("new 1 (#{id})");
    wake_in(&mut c, "background");
    let run = claim(&mut c, epoch() + 1).expect("background run");
    assert_eq!(bodies(&run).matches(&digest).count(), 1);
    // A crash hands the events back, to wait again.
    bot::reconcile(&c, "d", "restart").unwrap();
    let again = claim(&mut c, epoch() + 1).expect("redelivered");
    assert_eq!(bodies(&again).matches(&digest).count(), 1);
    done(&c, again.run);
    assert!(!ready(&c, 3600));
}

/// A server from before the fix left the digest of a chat run `run` queued in
/// `background`.
fn strand_digest(c: &Connection, run: i64) {
    c.execute(
        "UPDATE bot_feed SET run_id=?1 WHERE mode='ride' AND run_id IS NULL",
        [run],
    )
    .unwrap();
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor, context_id)
         SELECT bot_id, 'wake', 'ride:' || ?1, 'Task events since your last run: old ' || ?1,
           started_at, started_at, 'axe',
           (SELECT id FROM bot_contexts WHERE context_key='background')
         FROM bot_runs WHERE id=?1",
        [run],
    )
    .unwrap();
}

#[test]
fn digests_an_older_server_left_queued_cause_at_most_one_run() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let mut ids = vec![];
    for _ in 0..2 {
        ids.push(add(&mut c, "a", &who()));
        wake_in(&mut c, CHAT);
        let chat = claim(&mut c, epoch() + 1).expect("chat run");
        strand_digest(&c, chat.run);
        done(&c, chat.run);
    }
    // Live over the upgrade, then lost: its digest goes back with it.
    ids.push(add(&mut c, "a", &who()));
    wake_in(&mut c, CHAT);
    let live = claim(&mut c, epoch() + 1).expect("chat run");
    strand_digest(&c, live.run);
    bot::finish(&c, live.run, Some(1), "exit", None, None, epoch()).unwrap();
    let chat = claim(&mut c, epoch() + 1).expect("one context");
    let (chat, run) = if chat.context.as_deref() == Some(CHAT) {
        (chat, claim(&mut c, epoch() + 1).expect("the one run"))
    } else {
        (claim(&mut c, epoch() + 1).expect("chat retry"), chat)
    };
    done(&c, chat.run);
    let body = bodies(&run);
    assert_eq!(body.matches(": old ").count(), 2, "{body}");
    assert!(body.contains(&format!("new 1 (#{})", ids[2])), "{body}");

    // That run fails: no second one, and no event is lost.
    bot::finish(&c, run.run, Some(1), "exit", None, None, epoch()).unwrap();
    assert!(!ready(&c, 3600));
    wake_in(&mut c, "background");
    let body = bodies(&claim(&mut c, epoch() + 1).expect("run"));
    let all = format!("new 3 (#{} #{} #{})", ids[0], ids[1], ids[2]);
    assert!(body.contains(&all), "{body}");
}

#[test]
fn a_bots_own_actions_do_not_reach_it() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let me = Actor::new("bot:b");
    let id = add(&mut c, "a", &me);
    set(&mut c, id, "escalated", &me);
    set(&mut c, id, "done", &me);
    assert!(!ready(&c, 3600));
    bot::add_wake(&mut c, &who(), "b", epoch(), "ping", None, epoch()).unwrap();
    let run = claim(&mut c, epoch() + 1).expect("run");
    let body = bodies(&run);
    assert!(!body.contains("Task events"), "{body}");
    done(&c, run.run);
    // Another bot's action is not this bot's own.
    let id = add(&mut c, "a", &who());
    set(&mut c, id, "escalated", &Actor::new("bot:other"));
    assert!(ready(&c, PAST_BATCH));
}

const FOLLOW: i64 = sub::FOLLOW_BATCH_SECONDS;

fn own(c: &mut Connection, id: i64, owner: &str) {
    common::ensure_paused_bot(c, owner);
    let ch = Changes {
        owner: Some(owner.into()),
        ..Default::default()
    };
    assert!(db::set_task(c, &who(), id, &ch).unwrap());
}

fn watch(c: &mut Connection, task: i64) -> sub::Subscription {
    let ch = Change {
        task: Some(task),
        ..Default::default()
    };
    sub::subscribe(c, &who(), "b", &ch, "following", epoch()).unwrap()
}

#[test]
fn owned_done_wakes_on_the_follow_batch_and_unrelated_done_only_rides() {
    let (_d, _p, mut c) = rig();
    let ch = Change {
        owned: Some(vec!["done".into(), "escalated".into()]),
        ..Default::default()
    };
    let s = sub::subscribe(&mut c, &who(), "b", &ch, "follow mine", epoch()).unwrap();
    assert_eq!(s.wake, ["escalated"]);
    assert_eq!(s.owned, ["done", "escalated"]);
    assert_eq!(s.ride, ["new", "done"]);
    assert_eq!(sub::list(&c, "b").unwrap(), vec![s]);

    let other = add(&mut c, "a", &who());
    set(&mut c, other, "done", &who());
    assert!(!ready(&c, PAST_BATCH), "unrelated done only rides along");

    let mine = add(&mut c, "a", &who());
    own(&mut c, mine, "bot:b");
    set(&mut c, mine, "done", &who());
    assert!(!ready(&c, 0));
    let run = claim(&mut c, epoch() + FOLLOW + 2).expect("owned done wakes");
    let body = bodies(&run);
    assert!(
        body.contains(&format!("#{mine} [a] done: a task title")),
        "{body}"
    );
    assert!(!body.contains(&format!("#{other} [a] done:")), "{body}");
}

#[test]
fn owned_events_follow_the_owner_and_skip_other_bots_tasks() {
    let (_d, _p, mut c) = rig();
    let ch = Change {
        owned: Some(vec!["done".into()]),
        ..Default::default()
    };
    sub::subscribe(&mut c, &who(), "b", &ch, "follow mine", epoch()).unwrap();
    let theirs = add(&mut c, "a", &who());
    own(&mut c, theirs, "bot:other");
    set(&mut c, theirs, "done", &who());
    let in_z = add(&mut c, "z", &who());
    own(&mut c, in_z, "bot:b");
    set(&mut c, in_z, "done", &who());
    assert!(
        !ready(&c, PAST_BATCH),
        "another owner, or an unsubscribed project"
    );
    let mine = add(&mut c, "a", &who());
    own(&mut c, mine, "bot:b");
    set(&mut c, mine, "done", &Actor::new("bot:b"));
    assert!(!ready(&c, PAST_BATCH), "never told about its own actions");
}

#[test]
fn a_watched_task_wakes_on_the_follow_batch_and_the_watch_drops_at_done() {
    let (_d, _p, mut c) = rig();
    let watched = add(&mut c, "z", &who());
    let w = watch(&mut c, watched);
    assert_eq!(w.task, Some(watched));
    assert_eq!(w.target_id, watched.to_string());
    assert_eq!(w.wake, sub::WATCH_EVENTS);
    assert_eq!(w.batch_seconds, FOLLOW);
    let ev = bot::events(&c, "b", 5).unwrap();
    assert!(ev.iter().any(|e| e.kind == "watch"), "{ev:?}");

    let unrelated = add(&mut c, "z", &who());
    set(&mut c, unrelated, "done", &who());
    set(&mut c, watched, "in_progress", &who());
    assert!(
        !ready(&c, PAST_BATCH),
        "no wake for unrelated or unfollowed events"
    );

    set(&mut c, watched, "done", &who());
    assert!(!ready(&c, 0));
    let run = claim(&mut c, epoch() + FOLLOW + 2).expect("watched done wakes");
    let body = bodies(&run);
    assert!(
        body.contains(&format!("#{watched} [z] done: a task title")),
        "{body}"
    );
    assert!(!body.contains(&format!("#{unrelated} ")), "{body}");
    done(&c, run.run);

    assert!(sub::list(&c, "b").unwrap().is_empty(), "dropped at done");
    let ev = bot::events(&c, "b", 10).unwrap();
    assert!(
        ev.iter()
            .any(|e| e.kind == "unwatch" && e.actor == "axe" && e.body.contains("task done")),
        "{ev:?}"
    );
    set(&mut c, watched, "pending", &who());
    set(&mut c, watched, "escalated", &who());
    assert!(!ready(&c, PAST_BATCH), "no longer followed");
}

#[test]
fn a_watch_overrides_project_rules_only_for_its_events() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let watched = add(&mut c, "a", &who());
    watch(&mut c, watched);
    // `blocked` wakes through the watch, not the project's ride-along rules.
    set(&mut c, watched, "blocked", &who());
    let run = claim(&mut c, epoch() + FOLLOW + 2).expect("blocked wakes");
    assert_eq!(batches(&run), 1, "{:?}", run.wakes);
    assert!(bodies(&run).contains(&format!("#{watched} [a] blocked")));
}

#[test]
fn follow_joins_an_open_project_batch_and_pulls_it_forward() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let esc = escalated(&mut c, "a");
    let watched = add(&mut c, "z", &who());
    watch(&mut c, watched);
    set(&mut c, watched, "done", &who());
    let run = claim(&mut c, epoch() + FOLLOW + 2).expect("one run");
    assert_eq!(batches(&run), 1, "{:?}", run.wakes);
    let body = bodies(&run);
    assert!(body.contains(&format!("#{esc} [a] escalated")), "{body}");
    assert!(body.contains(&format!("#{watched} [z] done")), "{body}");
}

#[test]
fn watch_validation_and_unwatch() {
    let (_d, _p, mut c) = rig();
    let t = add(&mut c, "a", &who());
    let bad = [
        Change {
            task: Some(9999),
            ..Default::default()
        },
        Change {
            task: Some(t),
            label: Some("a".into()),
            ..Default::default()
        },
        Change {
            task: Some(t),
            owned: Some(vec!["done".into()]),
            ..Default::default()
        },
        Change {
            task: Some(t),
            wake: Some(vec![]),
            ..Default::default()
        },
        Change {
            label: Some("#5".into()),
            ..Default::default()
        },
        Change {
            owned: Some(vec!["bogus".into()]),
            ..Default::default()
        },
    ];
    for b in &bad {
        assert!(
            sub::subscribe(&mut c, &who(), "b", b, "x", epoch()).is_err(),
            "{b:?}"
        );
    }
    watch(&mut c, t);
    assert!(sub::unsubscribe(&mut c, &who(), "b", Some(&format!("#{t}")), "x").is_err());
    sub::unwatch(&mut c, &who(), "b", t, "no longer needed").unwrap();
    assert!(sub::unwatch(&mut c, &who(), "b", t, "again").is_err());
    assert!(sub::list(&c, "b").unwrap().is_empty());
    set(&mut c, t, "done", &who());
    let ch = Change {
        task: Some(t),
        ..Default::default()
    };
    let err = sub::subscribe(&mut c, &who(), "b", &ch, "x", epoch()).unwrap_err();
    assert!(err.to_string().contains("already done"), "{err}");
}

fn board_line(c: &mut Connection, text: &str, r: &str) -> i64 {
    let n = axe::board::NewItem {
        text: text.into(),
        reference: Some(r.into()),
        section: None,
        until: None,
    };
    axe::board::add(c, &Actor::new("bot:b"), "b", &n, epoch())
        .unwrap()
        .id
}

fn add_spec(
    c: &mut Connection,
    title: &str,
    detail: &str,
    blocked_by: &[i64],
    goal: Option<&str>,
) -> i64 {
    let t = NewTask {
        agent: None,
        title,
        detail,
        state: "pending",
    };
    let f = db::Fields {
        labels: vec!["a".into()],
        ..Default::default()
    };
    common::add_task_full(c, &who(), &t, blocked_by, None, goal, &f).unwrap()
}

/// The P1b case: tasks cite a design doc only in spec text, and the board
/// line linking that doc is marked on each of their events.
#[test]
fn task_events_citing_a_board_lines_doc_are_marked() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let doc = "harvis/docs/decisions/axe-channels-and-cloud-login.md";
    let line = board_line(&mut c, "Review the design", &format!("doc:{doc}"));
    let other = board_line(&mut c, "Unrelated", "doc:x/y.md");
    let id = add_spec(
        &mut c,
        "Build P1b: channels in SQLite",
        &format!("## Outcome\nPer the design `{doc}`, build P1b."),
        &[],
        None,
    );
    let plain = add(&mut c, "a", &who());
    set(&mut c, id, "escalated", &who());
    let run = claim(&mut c, epoch() + PAST_BATCH).expect("batch run");
    let body = bodies(&run);
    let mark = format!("-> board item {line} (doc:{doc})");
    assert!(
        body.contains(&format!(
            "#{id} [a] escalated: Build P1b: channels in SQLite {mark}"
        )),
        "{body}"
    );
    assert!(
        body.contains(&format!("board: #{id} a new {mark}")),
        "ride-along carries it: {body}"
    );
    assert!(!body.contains(&format!("board item {other}")), "{body}");
    assert!(!body.contains(&format!("#{plain} [a] new ->")), "{body}");
    assert!(!body.contains(&format!("board: #{plain}")), "{body}");
}

#[test]
fn task_lines_goals_and_prerequisites_mark_their_lines() {
    let (_d, _p, mut c) = rig();
    subscribe_default(&mut c);
    let g = common::propose_goal(
        &mut c,
        &Actor::new("bot:b"),
        &axe::goal::NewGoal {
            name: "cut-cost".into(),
            intent: "Cut cost.".into(),
            labels: vec!["a".into()],
            ..Default::default()
        },
        None,
        epoch(),
    )
    .unwrap();
    let pre = add(&mut c, "a", &who());
    let cited = add(&mut c, "a", &who());
    let by_goal = board_line(&mut c, "Cost goal", "goal:cut-cost");
    let by_pre = board_line(&mut c, "Prereq", &format!("task:{pre}"));
    let by_cite = board_line(&mut c, "Cited", &format!("task:{cited}"));
    let id = add_spec(
        &mut c,
        "Follow-up",
        &format!("After task {cited}."),
        &[pre],
        Some("cut-cost"),
    );
    set(&mut c, id, "escalated", &who());
    let body = bodies(&claim(&mut c, epoch() + PAST_BATCH).expect("batch run"));
    let want = format!(
        "#{id} [a] escalated: Follow-up -> board item {by_goal} (goal:{}), \
         board item {by_pre} (task:{pre}), board item {by_cite} (task:{cited})",
        g.id
    );
    // Lines are listed by item id, here the order they were added.
    assert!(body.contains(&want), "{body}");
}
