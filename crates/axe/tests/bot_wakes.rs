//! Queued bot wakes: cancel (`axe bot wake rm`) and edit (`axe bot wake set`).
mod common;

use axe::bot::{self, NewBot, WakeEdit};
use axe::db::{self, Actor, Forbidden};
use axe::schedule::{self, NewSchedule};
use common::{Server, TOKEN};
use rusqlite::Connection;

/// 2027-01-15T08:00:00Z.
const T0: i64 = 1_800_000_000;
const HOUR: i64 = 3600;

fn new_bot(c: &mut Connection, name: &str) {
    let b = NewBot {
        name: name.into(),
        agent: Some("fake".into()),
        identity: String::new(),
        conduct: String::new(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["a".into()],
    };
    bot::create(c, &Actor::new("human"), &b, T0 - 10).unwrap();
    // Consume the "bot created" wake so only the test's wakes are queued.
    let run = claim(c, name, T0 - 10).unwrap().run;
    bot::finish(c, run, Some(0), "exit", Some("s"), None, T0 - 5).unwrap();
}

fn setup() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    new_bot(&mut c, "b");
    new_bot(&mut c, "other");
    (dir, c)
}

fn claim(c: &mut Connection, name: &str, now: i64) -> Option<bot::Claimed> {
    let tx = c.transaction().unwrap();
    let got = bot::claim(&tx, name, None, &format!("bot:{now}"), "d", "g", now).unwrap();
    tx.commit().unwrap();
    got
}

fn me() -> Actor {
    Actor::new("bot:b")
}

fn wake(c: &mut Connection, due: i64, note: &str) -> i64 {
    bot::add_wake(c, &me(), "b", due, note, None, T0).unwrap().0
}

fn queued(c: &Connection) -> Vec<bot::Wake> {
    bot::wakes(c, "b", true, 100).unwrap()
}

fn events(c: &Connection, kind: &str) -> Vec<String> {
    bot::events(c, "b", 1000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == kind)
        .map(|e| e.body)
        .collect()
}

#[test]
fn a_cancelled_wake_never_fires_and_is_audited() {
    let (_d, mut c) = setup();
    let id = wake(&mut c, T0 + 2 * HOUR, "follow up #12");
    let keep = wake(&mut c, T0 + 3 * HOUR, "keep");
    let w = bot::cancel_wake(&mut c, &me(), id).unwrap();
    assert_eq!((w.id, w.body.as_str()), (id, "follow up #12"));
    assert_eq!(
        queued(&c).iter().map(|w| w.id).collect::<Vec<_>>(),
        vec![keep]
    );
    // Its due time passes: nothing to run until the kept wake is due.
    assert!(claim(&mut c, "b", T0 + 2 * HOUR + 60).is_none());
    let run = claim(&mut c, "b", T0 + 3 * HOUR).unwrap();
    assert_eq!(
        run.wakes.iter().map(|w| w.id).collect::<Vec<_>>(),
        vec![keep]
    );
    let cancels = events(&c, "wake_cancel");
    assert_eq!(cancels.len(), 1);
    assert!(
        cancels[0].contains(&format!("\"wake\":{id}")),
        "{cancels:?}"
    );
}

#[test]
fn only_the_bot_itself_the_owner_or_a_human_may_cancel() {
    let (_d, mut c) = setup();
    let id = wake(&mut c, T0 + HOUR, "mine");
    for actor in ["bot:other", "agent", "bot:"] {
        let err = bot::cancel_wake(&mut c, &Actor::new(actor), id).unwrap_err();
        assert!(
            err.downcast_ref::<Forbidden>().is_some(),
            "{actor}: {err:#}"
        );
        assert!(err.to_string().contains("belongs to bot b"), "{err:#}");
        let edit = WakeEdit {
            note: Some("x".into()),
            ..Default::default()
        };
        let err = bot::edit_wake(&mut c, &Actor::new(actor), id, &edit, T0).unwrap_err();
        assert!(
            err.downcast_ref::<Forbidden>().is_some(),
            "{actor}: {err:#}"
        );
    }
    assert_eq!(queued(&c).len(), 1);
    bot::cancel_wake(&mut c, &Actor::new("owner"), id).unwrap();
    let id = wake(&mut c, T0 + HOUR, "again");
    bot::cancel_wake(&mut c, &Actor::new("human"), id).unwrap();
    assert!(queued(&c).is_empty());
}

#[test]
fn unknown_delivered_and_message_wakes_cannot_be_cancelled() {
    let (_d, mut c) = setup();
    let err = bot::cancel_wake(&mut c, &me(), 999).unwrap_err();
    assert_eq!(err.to_string(), "wake 999 not found");

    let id = wake(&mut c, T0, "due now");
    let run = claim(&mut c, "b", T0).unwrap().run;
    let err = bot::cancel_wake(&mut c, &me(), id).unwrap_err();
    assert_eq!(
        err.to_string(),
        format!("wake {id} was already delivered to run {run}")
    );
    bot::finish(&c, run, Some(0), "exit", Some("s"), None, T0 + 5).unwrap();
    // Cancelled once, it is gone.
    let id = wake(&mut c, T0 + HOUR, "x");
    bot::cancel_wake(&mut c, &me(), id).unwrap();
    let err = bot::cancel_wake(&mut c, &me(), id).unwrap_err();
    assert_eq!(err.to_string(), format!("wake {id} not found"));

    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor)
         SELECT id, 'message', 'msg:1', '', '2099-01-01T00:00:00Z', '2027-01-15T08:00:00Z', 'owner'
         FROM bots WHERE name='b'",
        [],
    )
    .unwrap();
    let msg = c.last_insert_rowid();
    let err = bot::cancel_wake(&mut c, &Actor::new("owner"), msg).unwrap_err();
    assert!(err.to_string().contains("is a message wake"), "{err:#}");
}

#[test]
fn edit_changes_the_note_and_due_time_of_a_requested_wake() {
    let (_d, mut c) = setup();
    let id = wake(&mut c, T0 + HOUR, "old");
    let w = bot::edit_wake(
        &mut c,
        &me(),
        id,
        &WakeEdit {
            note: Some("new".into()),
            in_seconds: Some(3 * HOUR),
            at: None,
            uses: None,
        },
        T0,
    )
    .unwrap();
    assert_eq!(w.body, "new");
    assert_eq!(w.due_at, "2027-01-15T11:00:00Z");
    // The old due time passes without a run.
    assert!(claim(&mut c, "b", T0 + 2 * HOUR).is_none());
    let w = bot::edit_wake(
        &mut c,
        &Actor::new("human"),
        id,
        &WakeEdit {
            at: Some("2027-01-15T09:30:00Z".into()),
            ..Default::default()
        },
        T0,
    )
    .unwrap();
    assert_eq!(
        (w.body.as_str(), w.due_at.as_str()),
        ("new", "2027-01-15T09:30:00Z")
    );
    assert_eq!(events(&c, "wake_edit").len(), 2);

    for (e, want) in [
        (WakeEdit::default(), "nothing to change"),
        (
            WakeEdit {
                note: Some(" ".into()),
                ..Default::default()
            },
            "must not be empty",
        ),
        (
            WakeEdit {
                in_seconds: Some(60),
                at: Some("2027-01-15T09:30:00Z".into()),
                ..Default::default()
            },
            "at most one",
        ),
    ] {
        let err = bot::edit_wake(&mut c, &me(), id, &e, T0).unwrap_err();
        assert!(err.to_string().contains(want), "{err:#}");
    }
}

#[test]
fn a_schedule_wake_can_be_cancelled_but_not_edited() {
    let (_d, mut c) = setup();
    let s = NewSchedule {
        name: "digest".into(),
        cron: "0 9 * * *".into(),
        timezone: "UTC".into(),
        objective: "digest".into(),
        uses: None,
    };
    schedule::add(&mut c, &me(), "b", &s, "test", T0).unwrap();
    assert_eq!(schedule::tick(&mut c, T0 + HOUR).unwrap(), 1);
    let id = queued(&c)[0].id;
    let err = bot::edit_wake(
        &mut c,
        &me(),
        id,
        &WakeEdit {
            note: Some("x".into()),
            ..Default::default()
        },
        T0 + HOUR,
    )
    .unwrap_err();
    assert!(err.to_string().contains("cancel it instead"), "{err:#}");
    bot::cancel_wake(&mut c, &me(), id).unwrap();
    assert!(queued(&c).is_empty());
}

#[test]
fn cli_rm_and_set_through_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.toml");
    std::fs::write(
        &config,
        r#"[agents.fake]
cmd = ["true"]
bot_args = ["--system", "{{system_prompt_file}}", "--settings", "{{settings_file}}"]
"#,
    )
    .unwrap();
    let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &[]);
    for name in ["b", "other"] {
        let f = dir.path().join(format!("{name}.json"));
        std::fs::write(
            &f,
            format!(r#"{{"name":"{name}","project":"a","agent":"fake"}}"#),
        )
        .unwrap();
        srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
    }
    let out = srv.ok(&[
        "--actor",
        "bot:b",
        "bot",
        "wake",
        "b",
        "--in",
        "2h",
        "--note",
        "test wake",
    ]);
    let id = out.split_whitespace().nth(1).unwrap().to_string();
    let inbox = srv.ok(&["bot", "inbox", "b"]);
    assert!(inbox.contains(&format!("- wake {id} [due ")), "{inbox}");
    assert!(inbox.contains("test wake"), "{inbox}");

    let out = srv.run(&["--actor", "bot:other", "bot", "wake", "rm", &id]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("belongs to bot b"), "{err}");

    let out = srv.ok(&[
        "--actor", "bot:b", "bot", "wake", "set", &id, "--note", "moved", "--in", "3h",
    ]);
    assert!(out.starts_with(&format!("wake {id} due ")), "{out}");
    assert!(srv.ok(&["bot", "inbox", "b"]).contains("moved"));

    let out = srv.ok(&["--actor", "bot:b", "bot", "wake", "rm", &id]);
    assert!(out.starts_with(&format!("wake {id} cancelled")), "{out}");
    let inbox = srv.ok(&["bot", "inbox", "b"]);
    assert!(!inbox.contains("moved"), "{inbox}");

    let out = srv.run(&["bot", "wake", "rm", &id]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains(&format!("wake {id} not found")), "{err}");
}

#[test]
fn wakes_list_and_claim_in_due_order_across_millisecond_due_times() {
    let (_d, mut c) = setup();
    // Due 08:00:01Z, then a message wake due half a second later
    // (08:00:01.500Z), which sorts first as text.
    let first = wake(&mut c, T0 + 1, "whole second");
    c.execute(
        "INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor, context_id)
         SELECT id, 'message', 'msg:1', '', '2027-01-15T08:00:01.500Z', '2027-01-15T08:00:00Z', 'owner',
           (SELECT c.id FROM bot_contexts c WHERE c.bot_id=bots.id AND c.context_key='background')
         FROM bots WHERE name='b'",
        [],
    )
    .unwrap();
    let msg = c.last_insert_rowid();
    let ids = |w: &[bot::Wake]| w.iter().map(|w| w.id).collect::<Vec<_>>();
    assert_eq!(ids(&queued(&c)), [first, msg]);
    let claimed = claim(&mut c, "b", T0 + 2).unwrap();
    assert_eq!(ids(&claimed.wakes), [first, msg]);
}
