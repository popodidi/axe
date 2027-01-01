mod common;

use axe::db::{self, Actor, Changes, NewTask};
use common::Server;

fn add(conn: &mut rusqlite::Connection, label: &str) -> i64 {
    common::add_task_full(
        conn,
        &Actor::new("ops"),
        &NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        },
        &[],
        None,
        None,
        &db::Fields {
            labels: vec![label.into()],
            ..Default::default()
        },
    )
    .unwrap()
}

fn set(conn: &mut rusqlite::Connection, id: i64, c: Changes) -> anyhow::Result<bool> {
    db::set_task(conn, &Actor::new("agent"), id, &c)
}

#[test]
fn state_change_clears_wake_time_and_logs_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = add(&mut conn, "a");
    set(
        &mut conn,
        id,
        Changes {
            not_before: Some("2099-01-01T00:00Z".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        db::get_task(&conn, id).unwrap().not_before.as_deref(),
        Some("2099-01-01T00:00:00Z")
    );
    set(
        &mut conn,
        id,
        Changes {
            state: Some("escalated".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(db::get_task(&conn, id).unwrap().not_before, None);
    let wakes: Vec<(Option<String>, Option<String>)> = db::events(&conn, id)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == "wake")
        .map(|e| (e.from_value, e.to_value))
        .collect();
    assert_eq!(
        wakes,
        [
            (None, Some("2099-01-01T00:00:00Z".into())),
            (Some("2099-01-01T00:00:00Z".into()), None)
        ]
    );
}

/// The `wait_reason` of a task itself, of its list row and of a delta's row.
fn reasons(conn: &rusqlite::Connection, id: i64) -> [Option<String>; 3] {
    let all = db::Filter {
        include_done: true,
        ..Default::default()
    };
    let row = |since| {
        let mut out = vec![];
        db::write_task_list(conn, &all, db::ListShape::Summary, since, None, &mut out).unwrap();
        let list: db::TaskList = serde_json::from_slice(&out).unwrap();
        list.tasks
            .into_iter()
            .find(|t| t.id == id)
            .unwrap()
            .wait_reason
    };
    let task = db::get_task(conn, id).unwrap().wait_reason;
    [task, row(None), row(Some(0))]
}

#[test]
fn a_timed_wait_has_the_reason_it_was_set_with() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = add(&mut conn, "a");
    let (agent, human) = (Actor::new("agent"), Actor::new("human"));
    let note = |text: &str| Changes {
        note: Some(text.into()),
        ..Default::default()
    };
    let until = |at: &str| Changes {
        not_before: Some(at.into()),
        ..Default::default()
    };
    let all = |r: Option<&str>| [(); 3].map(|()| r.map(String::from));
    const AT: &str = "2099-01-01T00:00:00Z";

    assert_eq!(reasons(&conn, id), all(None));
    db::wait(&mut conn, &agent, id, &[], Some(AT), "check CI: 1 of 2").unwrap();
    assert_eq!(reasons(&conn, id), all(Some("check CI: 1 of 2")));
    // Notes that come later are not why it waits, a new wait for the same
    // time is.
    db::set_task(&mut conn, &agent, id, &note("looked at it")).unwrap();
    assert_eq!(reasons(&conn, id), all(Some("check CI: 1 of 2")));
    db::wait(&mut conn, &agent, id, &[], Some(AT), "check CI: 2 of 2").unwrap();
    assert_eq!(reasons(&conn, id), all(Some("check CI: 2 of 2")));

    // Unfinished prerequisites come first; the reason is back once they are done.
    let first = add(&mut conn, "b");
    db::edit_deps(&mut conn, &human, id, &[first], &[]).unwrap();
    let t = db::get_task(&conn, id).unwrap();
    assert!(t.sleeping() && !t.waits_for_time());
    assert_eq!(reasons(&conn, id), all(None));
    let label = format!("blocked (deps #{first})");
    assert_eq!(axe::dispatch::list_label(&t), label);
    let shown = axe::dispatch::format_show(&t);
    assert!(!shown.contains("CI"), "{shown}");
    let done = Changes {
        state: Some("done".into()),
        ..Default::default()
    };
    db::set_task(&mut conn, &human, first, &done).unwrap();
    assert_eq!(reasons(&conn, id), all(Some("check CI: 2 of 2")));

    // Another wake time: the note of that change, or nothing, never an older
    // or a much later note.
    let moved = Changes {
        note: Some("after the release".into()),
        ..until("2099-02-01T00:00:00Z")
    };
    db::set_task(&mut conn, &human, id, &moved).unwrap();
    assert_eq!(reasons(&conn, id), all(Some("after the release")));
    db::set_task(&mut conn, &human, id, &until("2099-03-01T00:00:00Z")).unwrap();
    assert_eq!(reasons(&conn, id), all(None));
    conn.execute(
        "UPDATE events SET at = '2020-01-01T00:00:00.5Z' WHERE kind = 'wake'",
        [],
    )
    .unwrap();
    db::set_task(&mut conn, &human, id, &note("unrelated")).unwrap();
    assert_eq!(reasons(&conn, id), all(None));

    // A wake time that has passed is no reason to wait, and no field.
    db::wait(&mut conn, &agent, id, &[], Some(AT), "soon").unwrap();
    conn.execute_batch(
        "UPDATE tasks SET not_before = '2020-01-01T00:00:00Z';
         UPDATE events SET to_value = '2020-01-01T00:00:00Z' WHERE kind = 'wake'",
    )
    .unwrap();
    assert_eq!(reasons(&conn, id), all(None));
    let t = serde_json::to_value(db::get_task(&conn, id).unwrap()).unwrap();
    assert!(t.get("wait_reason").is_none(), "{t}");
}

#[test]
fn a_list_clips_a_long_reason_and_the_task_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = add(&mut conn, "a");
    let long = format!("<b>é</b>\nowner: me\n{}", "word ".repeat(2000));
    db::wait(&mut conn, &Actor::new("agent"), id, &[], Some("+1h"), &long).unwrap();
    let [task, row, delta] = reasons(&conn, id);
    assert_eq!(task.as_deref(), Some(long.trim()));
    assert_eq!(row, delta);
    let row = row.unwrap();
    assert!(
        row.starts_with("<b>é</b> owner: me word word ") && row.ends_with('…'),
        "{row}"
    );
    assert_eq!(row.chars().count(), db::LIST_REASON_MAX + 1);
    // Lists of whole tasks too.
    let tasks = db::list_tasks(&conn, &db::Filter::default()).unwrap();
    assert_eq!(tasks[0].wait_reason.as_ref(), Some(&row));
    assert_eq!(db::clip_line(" a\n\u{1b} b\tc ", 5), "a b c");
    assert_eq!(db::clip_line("a b c", 4), "a b …");
    // The command line shows it as one line: no field of its own in there.
    let t = db::get_task(&conn, id).unwrap();
    let shown = axe::dispatch::format_show(&t);
    assert!(!shown.contains("\nowner: me"), "{shown}");
    assert!(shown.contains("\nwait_reason: <b>é</b> owner: me word"));
    assert!(axe::dispatch::list_label(&t).ends_with(": <b>é</b> owner: me word word wor…"));
}

/// The node's own retries read as plain English, with the error it got.
#[test]
fn a_dispatcher_retry_is_explained() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = add(&mut conn, "a");
    let held = format!("{}, retrying in 600s: claude-1 limited", db::HELD_NOTE);
    let failed = |error: &str| {
        format!(
            "run 7 {} ({error}); not counted against the run budget; retrying in 60s \
             (API failure run 1 in a row)",
            db::API_ERROR_NOTE
        )
    };
    let cases = [
        (held, "No runtime this task may use is ready: claude-1 limited"),
        (db::HELD_NOTE.into(), "No runtime this task may use is ready"),
        (
            failed("429 quota_exhausted: limit (5h) reached"),
            "The model's usage limit was reached, so the task is tried again (429 quota_exhausted: limit (5h) reached)",
        ),
        (
            failed("402 out_of_credit: top up"),
            "The model account is out of credit, so the task is tried again (402 out_of_credit: top up)",
        ),
        (
            failed("auth_invalid: signed out"),
            "The model login was refused, so the task is tried again (auth_invalid: signed out)",
        ),
        (
            failed("529 provider_unavailable: overloaded"),
            "The model provider was unavailable, so the task is tried again (529 provider_unavailable: overloaded)",
        ),
        (
            failed("500 new_class: x"),
            "The model API returned an error, so the task is tried again (500 new_class: x)",
        ),
        ("pre-check stopped".into(), "pre-check stopped"),
    ];
    for (hours, (note, want)) in cases.into_iter().enumerate() {
        let c = Changes {
            not_before: Some(format!("+{}h", hours + 1)),
            note: Some(note),
            ..Default::default()
        };
        db::set_task(&mut conn, &Actor::new("dispatcher"), id, &c).unwrap();
        let t = db::get_task(&conn, id).unwrap();
        assert_eq!(t.wait_reason.as_deref(), Some(want));
    }
}

#[test]
fn wake_time_requires_pending() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = add(&mut conn, "a");
    let err = set(
        &mut conn,
        id,
        Changes {
            state: Some("escalated".into()),
            not_before: Some("+1h".into()),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("pending"), "{err}");
}

#[test]
fn parse_wake_accepts_rfc3339_and_relative() {
    assert_eq!(
        db::parse_wake("2026-10-29T22:00:00+02:00").unwrap(),
        "2026-10-29T20:00:00Z"
    );
    assert_eq!(
        db::parse_wake("2026-10-29T20:00Z").unwrap(),
        "2026-10-29T20:00:00Z"
    );
    let in_90m = db::parse_wake("+90m").unwrap();
    assert_eq!(in_90m.len(), "2026-10-29T20:00:00Z".len());
    assert!(in_90m > db::parse_wake("+89m").unwrap());
    for bad in ["+0h", "+5x", "+h", "tomorrow"] {
        assert!(db::parse_wake(bad).is_err(), "{bad}");
    }
}

#[test]
fn cli_verbs_enforce_the_worker_protocol() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let id = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "orchid",
            "--title",
            "t",
            "--detail",
            "x",
        ])
        .trim()
        .to_string();
    let other = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            common::OWNER,
            "--label",
            "orchid",
            "--title",
            "p",
            "--detail",
            "x",
        ])
        .trim()
        .to_string();
    let show = |id: &str| srv.get(&format!("/api/tasks/{id}"));

    assert!(!srv
        .run(&["handoff", &id, "verifier", "--note", "PR ready"])
        .status
        .success());

    // Escalate refuses an incomplete block note and writes the three-line format.
    let out = srv.run(&[
        "task",
        "escalate",
        &id,
        "--blocked",
        "x",
        "--resolver",
        " ",
        "--resume",
        "y",
        "--class",
        "decision",
    ]);
    assert!(!out.status.success());
    srv.ok(&[
        "task",
        "escalate",
        &id,
        "--blocked",
        "needs a decision",
        "--resolver",
        "owner: pick A or B",
        "--resume",
        "decision recorded",
        "--class",
        "decision",
    ]);
    let t = show(&id);
    assert_eq!(t["state"].as_str(), Some("escalated"));
    assert_eq!(t["owner"], common::OWNER);
    let log = srv.ok(&["task", "log", &id, "--full"]);
    assert!(log.contains(
        "blocked: needs a decision\n  | resolver: owner: pick A or B\n  | resume: decision recorded"
    ));

    // Wait on another task: pending with an edge, shown as a dependency wait.
    srv.ok(&[
        "task",
        "wait",
        &id,
        "--on",
        &other,
        "--note",
        "needs #p first",
    ]);
    let t = show(&id);
    assert_eq!(t["state"].as_str(), Some("pending"));
    assert_eq!(t["waiting_on"][0].as_i64(), other.parse().ok());
    let deps_label = format!("blocked (deps #{other})");
    let shown = srv.ok(&["task", "show", &id]);
    assert!(
        shown.contains(&format!("state: {deps_label} (stored pending)\n")),
        "{shown}"
    );
    assert!(srv.ok(&["task", "list"]).contains(&deps_label));

    // Wait for a duration: pending, asleep, listed as waiting until <time>.
    srv.ok(&["task", "deps", &id, "--remove", &other]);
    srv.ok(&[
        "task",
        "wait",
        &id,
        "--for",
        "2h",
        "--note",
        "check rollout",
    ]);
    let t = show(&id);
    assert_eq!(t["state"].as_str(), Some("pending"));
    assert!(t["not_before"].as_str().is_some());
    let wake = t["not_before"].as_str().unwrap();
    assert!(srv
        .ok(&["task", "list"])
        .contains(&format!("waiting until {wake}: check rollout ")));
    assert_eq!(t["wait_reason"], "check rollout");
    let shown = srv.ok(&["task", "show", &id]);
    assert!(
        shown.contains(&format!(
            "\nnot_before: {wake}\nwait_reason: check rollout\n"
        )),
        "{shown}"
    );
    assert!(
        shown.contains(&format!("state: waiting until {wake} (stored pending)\n")),
        "{shown}"
    );
    assert!(!shown.contains("state: blocked"), "{shown}");
    assert!(shown.contains("not_before: "));

    // A timed wait with --until reads the same in show and list.
    srv.ok(&[
        "task",
        "wait",
        &id,
        "--until",
        "+3h",
        "--note",
        "check again",
    ]);
    let wake = show(&id)["not_before"].as_str().unwrap().to_string();
    assert!(srv
        .ok(&["task", "list"])
        .contains(&format!("waiting until {wake}")));
    let shown = srv.ok(&["task", "show", &id]);
    assert!(
        shown.contains(&format!("state: waiting until {wake} (stored pending)\n")),
        "{shown}"
    );

    // --on and --until are exclusive, and one wait kind is required.
    assert!(!srv
        .run(&["task", "wait", &id, "--note", "x"])
        .status
        .success());
    assert!(!srv
        .run(&["task", "wait", &id, "--on", &other, "--until", "+1h", "--note", "x"])
        .status
        .success());
}
