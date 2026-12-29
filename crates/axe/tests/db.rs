mod common;
use axe::db::{self, Actor, Changes, Claim, NewTask};
use axe::pin;

fn new_task() -> NewTask<'static> {
    NewTask {
        agent: None,
        title: "t",
        detail: "",
        state: "pending",
    }
}

fn kinds(conn: &rusqlite::Connection, id: i64) -> Vec<String> {
    db::events(conn, id)
        .unwrap()
        .into_iter()
        .map(|e| e.kind)
        .collect()
}

#[test]
fn bot_history_indexes_on_fresh_and_upgraded_databases() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let conn = db::open(&path).unwrap();
    conn.execute_batch(
        "INSERT INTO bots(name,state,created_at,updated_at,node)
        VALUES ('test','active','','','node');
        INSERT INTO bot_events(bot_id,at,actor,kind) VALUES
        (1,'later','test','archive'),(1,'earlier','test','unarchive');",
    )
    .unwrap();
    assert!(!axe::bot::list(&conn).unwrap()[0].archived);
    conn.execute_batch(
        "DROP INDEX bot_runs_end; DROP INDEX bot_events_archive;
        PRAGMA user_version=63;",
    )
    .unwrap();
    drop(conn);
    let conn = db::open(&path).unwrap();
    assert_eq!(user_version(&conn), db::SCHEMA_VERSION);
    assert!(!axe::bot::list(&conn).unwrap()[0].archived);
    conn.execute_batch(
        "INSERT INTO bot_events(bot_id,at,actor,kind) VALUES
        (1,'latest','test','archive'),(1,'other','test','attention');",
    )
    .unwrap();
    assert_eq!(
        axe::bot::list(&conn).unwrap()[0].archived_at.as_deref(),
        Some("latest")
    );
    for (query, index) in [
        (
            "SELECT MAX(ended_at) FROM bot_runs WHERE bot_id=1",
            "bot_runs_end",
        ),
        (
            "SELECT COUNT(*) FROM bot_runs WHERE bot_id=1 AND ended_at IS NULL",
            "bot_runs_end",
        ),
        (
            "SELECT id FROM bot_runs WHERE bot_id=1 AND ended_at IS NULL ORDER BY id DESC LIMIT 1",
            "bot_runs_end",
        ),
        (
            "SELECT CASE WHEN kind='archive' THEN at END FROM bot_events
          WHERE bot_id=1 AND kind IN ('archive','unarchive') ORDER BY id DESC LIMIT 1",
            "bot_events_archive",
        ),
    ] {
        let plan = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {query}"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("; ");
        assert!(
            plan.contains(index) && !plan.contains("TEMP B-TREE"),
            "{plan}"
        );
    }
}

#[test]
fn mutations_write_expected_events() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let actor = Actor {
        name: "agent".into(),
        session: Some("s1".into()),
    };
    let id = common::add_task(&mut conn, &actor, &new_task()).unwrap();
    assert_eq!(kinds(&conn, id), ["created", "owner"]);
    assert_eq!(
        db::events(&conn, id).unwrap()[0].body.as_deref(),
        Some("state=pending")
    );

    let c = Changes {
        state: Some("pending".into()), // unchanged
        title: Some("t".into()),       // unchanged
        note: Some("progress".into()),
        ..Default::default()
    };
    assert!(db::set_task(&mut conn, &actor, id, &c).unwrap());
    assert_eq!(kinds(&conn, id), ["created", "owner", "note"]);

    let unchanged = Changes {
        state: Some("pending".into()),
        ..Default::default()
    };
    assert!(!db::set_task(&mut conn, &actor, id, &unchanged).unwrap());
    assert_eq!(kinds(&conn, id).len(), 3);

    let both = Changes {
        state: Some("blocked".into()),
        detail: Some("new".into()),
        ..Default::default()
    };
    db::set_task(&mut conn, &actor, id, &both).unwrap();
    db::append(&mut conn, &actor, id, "note", "n").unwrap();
    db::append(&mut conn, &actor, id, "artifact", "https://pr").unwrap();
    assert_eq!(
        kinds(&conn, id),
        ["created", "owner", "note", "state", "edit", "note", "artifact"]
    );

    let ev = db::events(&conn, id).unwrap();
    assert_eq!(ev[3].from_value.as_deref(), Some("pending"));
    assert_eq!(ev[3].to_value.as_deref(), Some("blocked"));
    assert_eq!(ev[6].body.as_deref(), Some("https://pr"));
    assert!(ev
        .iter()
        .all(|e| e.actor == "agent" && e.session.as_deref() == Some("s1")));
}

#[test]
fn detail_edit_stores_unified_diff() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("ops");
    let mut t = new_task();
    t.detail = "## Outcome\nold line\n## Verify\nrun tests\n";
    let id = common::add_task(&mut conn, &a, &t).unwrap();
    let c = Changes {
        title: Some("t2".into()),
        detail: Some("## Outcome\nnew line\n## Verify\nrun tests\n".into()),
        ..Default::default()
    };
    db::set_task(&mut conn, &a, id, &c).unwrap();

    let ev = db::events(&conn, id).unwrap();
    let title = &ev[2];
    assert_eq!(
        (
            title.kind.as_str(),
            title.from_value.as_deref(),
            title.to_value.as_deref(),
            title.body.as_deref()
        ),
        ("edit", Some("t"), Some("t2"), Some("title"))
    );
    let detail = &ev[3];
    assert_eq!(detail.kind, "edit");
    assert_eq!(
        (detail.from_value.as_deref(), detail.to_value.as_deref()),
        (None, None)
    );
    let diff = detail.body.as_deref().unwrap();
    assert!(diff.starts_with("--- detail\n+++ detail\n@@ "), "{diff}");
    let lines: Vec<&str> = diff.lines().collect();
    assert!(lines.contains(&"-old line"), "{diff}");
    assert!(lines.contains(&"+new line"), "{diff}");
    assert!(
        !diff.contains("-run tests") && !diff.contains("+run tests"),
        "{diff}"
    );
    assert_eq!(
        db::get_task(&conn, id).unwrap().detail,
        "## Outcome\nnew line\n## Verify\nrun tests\n"
    );
}

#[test]
fn invalid_state_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let mut weird = new_task();
    weird.state = "weird";
    assert!(common::add_task(&mut conn, &a, &weird).is_err());
    let id = common::add_task(&mut conn, &a, &new_task()).unwrap();
    let bad_state = Changes {
        state: Some("weird".into()),
        ..Default::default()
    };
    assert!(db::set_task(&mut conn, &a, id, &bad_state).is_err());
    assert_eq!(kinds(&conn, id), ["created", "owner"]);
}

#[test]
fn leaving_in_progress_clears_claim() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let id = common::add_task(&mut conn, &a, &new_task()).unwrap();
    let Claim::Claimed(t) = db::claim(&mut conn, &a, "me", None).unwrap() else {
        panic!("expected claim");
    };
    assert_eq!(
        (t.state.as_str(), t.claimed_by.as_deref(), t.runs),
        ("in_progress", Some("me"), 1)
    );
    let c = Changes {
        state: Some("pending".into()),
        ..Default::default()
    };
    db::set_task(&mut conn, &a, id, &c).unwrap();
    assert_eq!(db::get_task(&conn, id).unwrap().claimed_by, None);
}

#[test]
fn max_runs_guard_escalates() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("dispatcher");
    let id = common::add_task(&mut conn, &a, &new_task()).unwrap();
    for _ in 0..2 {
        assert!(matches!(
            db::claim(&mut conn, &a, "x", Some(2)).unwrap(),
            Claim::Claimed(_)
        ));
        let back = Changes {
            state: Some("pending".into()),
            ..Default::default()
        };
        db::set_task(&mut conn, &a, id, &back).unwrap();
    }
    assert!(matches!(
        db::claim(&mut conn, &a, "x", Some(2)).unwrap(),
        Claim::Blocked(i) if i == id
    ));
    let t = db::get_task(&conn, id).unwrap();
    assert_eq!((t.state.as_str(), t.runs), ("escalated", 2));
    let last = db::events(&conn, id).unwrap().pop().unwrap();
    assert_eq!(
        last.body.as_deref(),
        Some(&*format!("blocked: max_runs exceeded (2 >= 2)\nresolver: ops: review the run history and decide whether more runs are warranted\nresume: axe task set {id} --reset-runs --state pending"))
    );
    // Blocked tasks are never claimed, with or without a run budget.
    for max in [None, Some(2)] {
        assert!(matches!(
            db::claim(&mut conn, &a, "x", max).unwrap(),
            Claim::None
        ));
    }
    // Resetting the budget alone does not resume.
    let reset = Changes {
        reset_runs: true,
        ..Default::default()
    };
    db::set_task(&mut conn, &a, id, &reset).unwrap();
    assert_eq!(db::get_task(&conn, id).unwrap().state, "escalated");
    let resume = Changes {
        state: Some("pending".into()),
        ..Default::default()
    };
    db::set_task(&mut conn, &a, id, &resume).unwrap();
    let Claim::Claimed(t) = db::claim(&mut conn, &a, "x", Some(2)).unwrap() else {
        panic!("expected claim after reset and resume");
    };
    assert_eq!((t.id, t.runs), (id, 1));
    assert!(!kinds(&conn, id).contains(&"approval".to_string()));
}

fn user_version(conn: &rusqlite::Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

fn columns(conn: &rusqlite::Connection, table: &str) -> Vec<String> {
    let mut stmt = conn
        .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

/// Puts back `bots.agent` and `bots.backup`, which every schema before
/// v63 has: a database lowered below v63 to stand for an older one.
const OLD_BOT_RUNTIMES: &str = "ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
     ALTER TABLE bots ADD COLUMN backup TEXT;";

fn count(conn: &rusqlite::Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}

fn tables(conn: &rusqlite::Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .unwrap();
    stmt.query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn fresh_database_is_created_at_v18() {
    let dir = tempfile::tempdir().unwrap();
    let conn = db::open(&dir.path().join("t.db")).unwrap();
    assert_eq!(user_version(&conn), db::SCHEMA_VERSION);
    assert!(!tables(&conn).contains(&"dream_attempts".to_string()));
    // v17's `owner` is the task's follow-up owner, not the persona column v9 dropped.
    // v60 adds the task's requested and pinned node after them.
    assert!(columns(&conn, "tasks").ends_with(&[
        "owner".into(),
        "repos".into(),
        "labels".into(),
        "requested_node".into(),
        "pinned_node".into()
    ]));
    assert!(!columns(&conn, "runs").contains(&"persona".to_string()));
    assert_eq!(
        columns(&conn, "sessions"),
        ["task_id", "agent", "session_id", "resume_count"]
    );
}

#[test]
fn session_is_one_row_per_task() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let id = common::add_task(&mut conn, &Actor::new("human"), &new_task()).unwrap();
    assert!(db::session(&conn, id).unwrap().is_none());
    for (sid, n) in [("a", 0), ("a", 1), ("b", 0)] {
        db::save_session(
            &conn,
            id,
            &db::Session {
                agent: "claude".into(),
                session_id: sid.into(),
                resume_count: n,
            },
        )
        .unwrap();
        let s = db::session(&conn, id).unwrap().unwrap();
        assert_eq!((s.session_id.as_str(), s.resume_count), (sid, n));
    }
    assert_eq!(count(&conn, "sessions"), 1);
    let info = db::find_session(&conn, "b").unwrap().unwrap();
    assert_eq!(
        (info.task_id, info.agent.as_str(), info.run.is_none()),
        (id, "claude", true)
    );
    db::delete_session(&conn, id).unwrap();
    assert!(db::session(&conn, id).unwrap().is_none());
}

fn open_run(conn: &rusqlite::Connection, task: i64, session: &str, claim: &str) -> i64 {
    db::insert_run(
        conn,
        &db::NewRun {
            task_id: task,
            agent: "claude",
            mode: "fresh",
            session_id: Some(session),
            claim,
            log_path: "/dev/null",
        },
    )
    .unwrap()
}

#[test]
fn approve_records_approval_and_resumes() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor {
        name: "ops".into(),
        session: Some("interactive".into()),
    };
    let mut t = new_task();
    t.state = "blocked";
    let id = common::add_task(&mut conn, &a, &t).unwrap();
    db::approve(&mut conn, &a, id, "abc123", "prod", Some("ship it"), None).unwrap();
    let ev = db::events(&conn, id).unwrap();
    let tail: Vec<_> = ev[2..]
        .iter()
        .map(|e| {
            (
                e.kind.as_str(),
                e.from_value.as_deref(),
                e.to_value.as_deref(),
                e.body.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        tail,
        [
            (
                "approval",
                None,
                None,
                Some("sha=abc123 scope=prod by=ops\nship it")
            ),
            ("state", Some("blocked"), Some("pending"), None),
        ]
    );
    assert_eq!(db::get_task(&conn, id).unwrap().state, "pending");

    // Escalated tasks are approved the same way; without a note the body is just the key=value line.
    t.state = "escalated";
    let id2 = common::add_task(&mut conn, &a, &t).unwrap();
    db::approve(&mut conn, &a, id2, "def", "prod", None, None).unwrap();
    let ev = db::events(&conn, id2).unwrap();
    assert_eq!(ev[2].body.as_deref(), Some("sha=def scope=prod by=ops"));
}

#[test]
fn approve_validation_errors_change_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let mut t = new_task();
    t.state = "blocked";
    let ops = common::add_task(&mut conn, &a, &t).unwrap();
    // Only held tasks: not pending, in-progress or done work.
    let mut others = Vec::new();
    for state in ["pending", "in_progress", "done"] {
        let mut t = new_task();
        t.state = state;
        let id = common::add_task(&mut conn, &a, &t).unwrap();
        let err = db::approve(&mut conn, &a, id, "s", "x", None, None).unwrap_err();
        assert!(
            err.to_string().contains("only blocked or escalated tasks"),
            "{err}"
        );
        others.push(id);
    }
    for (sha, scope) in [
        ("", "x"),
        ("  ", "x"),
        ("a b", "x"),
        ("s", ""),
        ("s", " \t"),
    ] {
        let err = db::approve(&mut conn, &a, ops, sha, scope, None, None).unwrap_err();
        assert!(err.to_string().contains("single word"), "{err}");
    }
    assert!(db::approve(&mut conn, &a, 99, "s", "x", None, None).is_err());
    assert_eq!(kinds(&conn, ops), ["created", "owner"]);
    for id in others {
        assert_eq!(kinds(&conn, id), ["created", "owner"]);
    }
    assert_eq!(db::get_task(&conn, ops).unwrap().state, "blocked");
}

#[test]
fn approve_refuses_open_dispatcher_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let mut t = new_task();
    t.state = "blocked";
    let id = common::add_task(&mut conn, &a, &t).unwrap();
    let run = open_run(&conn, id, "sess-1", "dispatch:c1");
    // Dispatched agents, the node, and any session of an open run.
    for (name, s) in [
        ("human", Some("sess-1")),
        ("human", Some("dispatch:c1")),
        ("human", Some("dispatch:other")),
        ("agent", None),
        ("dispatcher", None),
    ] {
        let agent = Actor {
            name: name.into(),
            session: s.map(String::from),
        };
        let err = db::approve(&mut conn, &agent, id, "s", "x", None, None).unwrap_err();
        assert!(err.downcast_ref::<db::Forbidden>().is_some(), "{err}");
    }
    assert_eq!(kinds(&conn, id), ["created", "owner"]);

    db::end_run(&conn, run, Some(0), None).unwrap();
    let ended = Actor {
        name: "ops".into(),
        session: Some("sess-1".into()),
    };
    db::approve(&mut conn, &ended, id, "s", "x", None, None).unwrap();
    assert_eq!(db::get_task(&conn, id).unwrap().state, "pending");
}

#[test]
fn repo_registry_round_trip_and_validation() {
    use axe::repo::{self, NewRepo};
    let dir = tempfile::tempdir().unwrap();
    let c = db::open(&dir.path().join("r.db")).unwrap();
    assert!(repo::list(&c).unwrap().is_empty());
    assert!(repo::get(&c, "b").unwrap().is_none());
    let b = repo::put(
        &c,
        "b",
        &NewRepo {
            url: "git@github.com:o/b.git".into(),
            default_branch: Some("main".into()),
        },
    )
    .unwrap();
    assert_eq!(b.default_branch.as_deref(), Some("main"));
    repo::put(
        &c,
        "a",
        &NewRepo {
            url: "https://example.com/a.git".into(),
            default_branch: None,
        },
    )
    .unwrap();
    // A second put replaces the URL and branch and keeps the creation time.
    let b2 = repo::put(
        &c,
        "b",
        &NewRepo {
            url: "https://example.com/b.git".into(),
            default_branch: None,
        },
    )
    .unwrap();
    assert_eq!(
        (b2.url.as_str(), b2.default_branch, b2.created_at),
        ("https://example.com/b.git", None, b.created_at)
    );
    let names: Vec<String> = repo::list(&c)
        .unwrap()
        .into_iter()
        .map(|r| r.name)
        .collect();
    assert_eq!(names, ["a", "b"]);
    assert_eq!(repo::remove(&c, "a").unwrap().name, "a");
    assert!(repo::get(&c, "a").unwrap().is_none());
    assert!(repo::remove(&c, "a")
        .unwrap_err()
        .to_string()
        .ends_with("not found"));
    for (name, url, branch) in [
        ("c", "https://user:secret@example.com/c.git", None),
        ("c", "-uupload-pack=evil", None),
        ("c", " ", None),
        ("c", "https://example.com/c.git", Some("-x")),
        ("c", "https://example.com/c.git", Some("a b")),
        ("bad/name", "https://example.com/c.git", None),
    ] {
        let new = NewRepo {
            url: url.into(),
            default_branch: branch.map(String::from),
        };
        assert!(
            repo::put(&c, name, &new).is_err(),
            "{name} {url} {branch:?}"
        );
    }
    assert_eq!(repo::list(&c).unwrap().len(), 1);
}

#[test]
fn retention_sessions_split_resumable_from_known() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let human = Actor::new("human");
    let task = |conn: &mut rusqlite::Connection, session: &str| {
        let id = common::add_task(conn, &human, &new_task()).unwrap();
        let s = db::Session {
            agent: "claude".into(),
            session_id: session.into(),
            resume_count: 0,
        };
        db::save_session(conn, id, &s).unwrap();
        id
    };
    let done = task(&mut conn, "s-done");
    let run = open_run(&conn, done, "r-done", "c1");
    db::end_run(&conn, run, Some(0), None).unwrap();
    let live = open_run(&conn, done, "r-live", "c2");
    let waiting = task(&mut conn, "s-wait");
    let old = open_run(&conn, waiting, "r-wait-old", "c3");
    db::end_run(&conn, old, Some(1), None).unwrap();
    conn.execute("UPDATE tasks SET state = 'done' WHERE id = ?1", [done])
        .unwrap();
    let (resumable, known) = db::retention_sessions(&conn).unwrap();
    assert_eq!(resumable, ["r-live", "r-wait-old", "s-wait"]);
    assert_eq!(
        known,
        ["r-done", "r-live", "r-wait-old", "s-done", "s-wait"]
    );
    db::end_run(&conn, live, Some(0), None).unwrap();
    let (resumable, _) = db::retention_sessions(&conn).unwrap();
    assert_eq!(resumable, ["r-wait-old", "s-wait"]);
}

/// A task still leased (its run ending after a hand-back, or pushed to a
/// node) is not ready: the rest of its owner's queue goes on without it. It
/// is first again once its lease is gone.
#[test]
fn a_leased_task_is_not_in_its_owners_queue() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let add = |conn: &mut rusqlite::Connection, owner: &str| {
        let id = common::add_task(conn, &a, &new_task()).unwrap();
        conn.execute(
            "UPDATE tasks SET owner=?1 WHERE id=?2",
            rusqlite::params![owner, id],
        )
        .unwrap();
        id
    };
    let a1 = add(&mut conn, "bot:a");
    let a2 = add(&mut conn, "bot:a");
    let b1 = add(&mut conn, "bot:b");
    let queue = |conn: &rusqlite::Connection| -> Vec<i64> {
        db::ready_tasks(conn)
            .unwrap()
            .iter()
            .map(|r| r.id)
            .collect()
    };
    assert_eq!(queue(&conn), [a1, a2, b1]);
    let work = a1.to_string();
    let fence = axe::lease::offer(&conn, axe::lease::TASK, &work, "n1", "g1", 0, 60)
        .unwrap()
        .unwrap();
    assert_eq!(queue(&conn), [a2, b1], "the owner's others go on");
    conn.execute(
        "DELETE FROM work_leases WHERE work_kind='task' AND work_id=?1 AND fence_token=?2",
        rusqlite::params![work, fence],
    )
    .unwrap();
    assert_eq!(queue(&conn), [a1, a2, b1]);
}

/// Admission is fair by owner: the ready tasks owner by owner, the one with
/// the fewest tasks in progress first, ties to the oldest, each owner's
/// oldest first; unowned tasks share one queue. A claim by task takes that task only while
/// it is still ready.
#[test]
fn ready_tasks_are_fair_by_owner_and_claims_take_that_task() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = db::open(&dir.path().join("t.db")).unwrap();
    let a = Actor::new("human");
    let add = |conn: &mut rusqlite::Connection, _first: &str, owner: Option<&str>| {
        let id = common::add_task(conn, &a, &new_task()).unwrap();
        conn.execute(
            "UPDATE tasks SET owner=?1, labels='[\"x\",\"p\"]' WHERE id=?2",
            rusqlite::params![owner, id],
        )
        .unwrap();
        id
    };
    let a1 = add(&mut conn, "p", Some("bot:a"));
    let a2 = add(&mut conn, "p", Some("bot:a"));
    let b1 = add(&mut conn, "q", Some("bot:b"));
    let u1 = add(&mut conn, "p", None);
    let u2 = add(&mut conn, "p", None);
    let queue = |conn: &rusqlite::Connection| -> Vec<i64> {
        db::ready_tasks(conn)
            .unwrap()
            .iter()
            .map(|r| r.id)
            .collect()
    };
    // Nothing runs: by each owner's oldest.
    assert_eq!(queue(&conn), [a1, a2, b1, u1, u2]);
    let first = &db::ready_tasks(&conn).unwrap()[0];
    assert_eq!(first.owner.as_deref(), Some("bot:a"));
    assert_eq!(first.labels, ["x", "p"], "the task's labels, in order");
    // bot:a has one in progress: the others go first.
    let tx = conn.transaction().unwrap();
    let claimed = db::claim_in(&tx, &a, db::Pick::Task(a1), "n", None).unwrap();
    tx.commit().unwrap();
    assert!(matches!(claimed, Claim::Claimed(t) if t.id == a1));
    assert_eq!(queue(&conn), [b1, u1, u2, a2]);
    // A task no longer ready is not claimed by id.
    let tx = conn.transaction().unwrap();
    let again = db::claim_in(&tx, &a, db::Pick::Task(a1), "n", None).unwrap();
    tx.commit().unwrap();
    assert!(matches!(again, Claim::None));
    // Unowned tasks queue first in first out.
    let tx = conn.transaction().unwrap();
    db::claim_in(&tx, &a, db::Pick::Task(u1), "n", None).unwrap();
    tx.commit().unwrap();
    assert_eq!(queue(&conn), [b1, a2, u2]);
}

/// A new goal's owner: the proposing bot, or the active bot named; from
/// anyone else it is required (task 3390), attached bots or not.
#[test]
fn a_new_goal_has_an_owner() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("a.db")).unwrap();
    c.execute_batch(
        "INSERT INTO bots (id, name, state, created_at, updated_at, node) VALUES
          (1,'cos','active','2026-12-01T00:00:00Z','x','node:default'),
          (2,'ops','active','2026-12-01T00:00:00Z','x','node:default');",
    )
    .unwrap();
    let propose = |c: &mut rusqlite::Connection, actor: &str, g: serde_json::Value| {
        let g: axe::goal::NewGoal = serde_json::from_value(g).unwrap();
        axe::goal::propose(c, &db::Actor::new(actor), &g, Some("msg #1"), 0).map(|g| g.owner)
    };
    use serde_json::json;
    assert_eq!(
        propose(&mut c, "bot:cos", json!({"name": "a"})).unwrap(),
        "bot:cos"
    );
    for g in [
        json!({"name": "b", "bots": ["ops", "cos"]}),
        json!({"name": "c"}),
    ] {
        let err = propose(&mut c, "human", g).unwrap_err();
        assert!(
            format!("{err:#}").starts_with("missing required --owner bot:<name>"),
            "{err:#}"
        );
    }
    assert_eq!(
        propose(&mut c, "human", json!({"name": "d", "owner": "bot:cos"})).unwrap(),
        "bot:cos"
    );
}

/// v51 (task 3574): every bot lives on a node. A bot on `node:default`
/// goes to the only node; with no node it stays until the first node
/// registers (`node_bind::registered`); with several nodes the upgrade
/// stops, names the bots and the command, and leaves the database as it
/// was. `bots.node` loses its default; a v50 binary (which names `node` on
/// insert) still opens the result lowered to 50.
#[test]
fn v51_places_every_bot_on_a_node() {
    let dir = tempfile::tempdir().unwrap();
    let v50 = |path: &std::path::Path, nodes: &[&str], b_node: &str| {
        let c = db::open(path).unwrap();
        // The v50 `bots` table: `node` with its default.
        c.execute_batch(
            "ALTER TABLE bots DROP COLUMN node;
             ALTER TABLE bots ADD COLUMN node TEXT NOT NULL DEFAULT 'node:default';
             ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
             ALTER TABLE bots ADD COLUMN backup TEXT;
             INSERT INTO bots (name, state, created_at, updated_at)
              VALUES ('a','active','x','x');
             PRAGMA user_version=50;",
        )
        .unwrap();
        c.execute(
            "INSERT INTO bots (name, agent, state, created_at, updated_at, node)
             VALUES ('b','claude','active','x','x',?1)",
            [b_node],
        )
        .unwrap();
        for n in nodes {
            c.execute(
                "INSERT INTO nodes(name, state, created_at) VALUES(?1, 'active', 'x')",
                [n],
            )
            .unwrap();
        }
    };
    let default = |c: &rusqlite::Connection| -> Option<String> {
        c.query_row(
            "SELECT dflt_value FROM pragma_table_info('bots') WHERE name='node'",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    let node = |c: &rusqlite::Connection, b: &str| axe::bot::get(c, b).unwrap().node.unwrap();

    // One node: the unplaced bot moves there; the column loses its default.
    let one = dir.path().join("one.db");
    v50(&one, &["n1"], "node:n1");
    let c = db::open(&one).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(node(&c, "a"), "node:n1");
    assert_eq!(node(&c, "b"), "node:n1");
    assert_eq!(default(&c), None);
    let no_node = c.execute(
        "INSERT INTO bots (name, state, created_at, updated_at) VALUES ('c','active','x','x')",
        [],
    );
    assert!(no_node.is_err(), "a bot is never placed by omission");
    // Lowered to 50, a v50 binary's insert (which names the node) works.
    c.execute_batch(OLD_BOT_RUNTIMES).unwrap();
    c.pragma_update(None, "user_version", 50).unwrap();
    c.execute(
        "INSERT INTO bots (name, agent, state, created_at, updated_at, node)
         VALUES ('d','claude','active','x','x','node:n1')",
        [],
    )
    .unwrap();
    drop(c);
    assert_eq!(user_version(&db::open(&one).unwrap()), db::SCHEMA_VERSION);

    // No node yet: it stays unplaced; the first node to register takes it.
    let none = dir.path().join("none.db");
    v50(&none, &[], "node:default");
    let mut c = db::open(&none).unwrap();
    assert_eq!(node(&c, "a"), "node:default");
    let tx = c.transaction().unwrap();
    axe::node_bind::registered(&tx, "first").unwrap();
    tx.commit().unwrap();
    assert_eq!(node(&c, "a"), "node:first");
    assert_eq!(node(&c, "b"), "node:first");
    // A second node finds no bot to take.
    let tx = c.transaction().unwrap();
    axe::node_bind::registered(&tx, "second").unwrap();
    tx.commit().unwrap();
    assert_eq!(
        node(&c, "a"),
        "node:first",
        "a placed bot stays where it is"
    );

    // Several nodes: refused with the bots and the fix, nothing changed.
    let two = dir.path().join("two.db");
    v50(&two, &["n1", "n2"], "node:n1");
    let err = format!("{:#}", db::open(&two).unwrap_err());
    assert!(err.contains("bots a live on no node"), "{err}");
    assert!(err.contains("2 nodes (n1, n2)"), "{err}");
    assert!(err.contains("axe bot set NAME --node ID"), "{err}");
    let c = rusqlite::Connection::open(&two).unwrap();
    assert_eq!(user_version(&c), 50);
    assert_eq!(default(&c).as_deref(), Some("'node:default'"));
    // Bound with the release before, the upgrade goes through.
    c.execute("UPDATE bots SET node='node:n2' WHERE name='a'", [])
        .unwrap();
    drop(c);
    let c = db::open(&two).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(node(&c, "a"), "node:n2");
}

/// v52 (task 3585): `chats` gains the thread columns and kind `thread`
/// (a rebuild for its CHECK, rows and ids kept), and a bot-to-bot chat the
/// owner was added to only to read it becomes a `direct` chat of the two
/// bots: the owner leaves it (and still reads it). An owner chat with one
/// bot, and a real group, stay as they were. Lowered to 51, the database
/// reopens without change.
#[test]
fn v52_threads_and_two_member_bot_chats() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("axe.db");
    let c = db::open(&path).unwrap();
    // The v51 `chats` table: no thread columns, kinds direct and group.
    c.execute_batch(
        "PRAGMA foreign_keys=OFF;
         DROP INDEX chats_root_message; DROP INDEX chats_parent;
         ALTER TABLE chats RENAME TO chats_v52;
         CREATE TABLE chats (
          id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL CHECK (kind IN ('direct','group')),
          created_by TEXT NOT NULL, policy TEXT NOT NULL DEFAULT '{}',
          archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
         DROP TABLE chats_v52;
         INSERT INTO chats VALUES (1,'a, b','group','bot:a','{\"bot_wake\":\"all\"}',NULL,'x','x'),
           (2,'a','direct','owner','{}',NULL,'x','x'),
           (3,'g','group','owner','{}',NULL,'x','x');
         INSERT INTO chat_members (chat_id, principal, role, joined_at) VALUES
           (1,'bot:a','owner','x'),(1,'owner','owner','x'),(1,'bot:b','member','x'),
           (2,'owner','owner','x'),(2,'bot:a','member','x'),
           (3,'owner','owner','x'),(3,'bot:a','member','x'),(3,'bot:b','member','x'),
           (3,'bot:c','member','x');
         INSERT INTO chat_messages (id, chat_id, sender, kind, text, at)
           VALUES (7,1,'bot:a','text','hi b','x');
         PRAGMA user_version=51;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    let kind = |id: i64| -> String {
        c.query_row("SELECT kind FROM chats WHERE id=?1", [id], |r| r.get(0))
            .unwrap()
    };
    let members = |id: i64| -> Vec<String> {
        c.prepare(
            "SELECT principal FROM chat_members WHERE chat_id=?1 AND left_at IS NULL
             ORDER BY principal",
        )
        .unwrap()
        .query_map([id], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    };
    assert_eq!(kind(1), "direct");
    assert_eq!(members(1), ["bot:a", "bot:b"]);
    assert_eq!(
        (kind(2), members(2)),
        ("direct".into(), vec!["bot:a".to_string(), "owner".into()])
    );
    assert_eq!(kind(3), "group");
    assert_eq!(members(3).len(), 4);
    // The owner still reads the bot chat, and may not post to it.
    let chat = axe::messaging::get(&c, "owner", 1).unwrap();
    assert_eq!(chat.title, "a, b");
    assert_eq!(
        axe::messaging::read(&c, "owner", 1, None, None, 10).unwrap()[0].text,
        "hi b"
    );
    // A thread row is allowed now, one per root.
    c.execute(
        "INSERT INTO chats (title, kind, created_by, created_at, updated_at, parent_chat_id,
           root_message_id) VALUES ('t','thread','bot:a','x','x',1,7)",
        [],
    )
    .unwrap();
    assert!(c
        .execute(
            "INSERT INTO chats (title, kind, created_by, created_at, updated_at, parent_chat_id,
               root_message_id) VALUES ('t2','thread','bot:a','x','x',1,7)",
            [],
        )
        .is_err());
    // Lowered to 51, it reopens without change.
    c.pragma_update(None, "user_version", 51).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    let n: i64 = c
        .query_row("SELECT COUNT(*) FROM chats", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 4);
}

/// v53 (store doc harvis/docs/decisions/axe-multi-node-ux.md): `nodes`
/// gains its metadata and identity columns and `node_join_codes` comes;
/// the node metrics tables are keyed by node. A v52 database keeps its
/// nodes and samples; its rollups (which named no node) go to the node of
/// the newest sample; two nodes then keep samples at the same second; and
/// lowered to 52 it reopens without change.
#[test]
fn migrates_v52_to_v53_node_metadata_and_per_node_metrics() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v52.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE node_samples; DROP TABLE node_rollups; DROP TABLE node_net_rollups;
         DROP TABLE node_join_codes;
         CREATE TABLE node_samples (
          at INTEGER PRIMARY KEY, node TEXT NOT NULL,
          cpu REAL, mem_used INTEGER, mem_total INTEGER,
          load1 REAL, load5 REAL, load15 REAL, disk_free INTEGER, disk_total INTEGER,
          runs_task INTEGER NOT NULL, runs_bot INTEGER NOT NULL,
          runs_service INTEGER NOT NULL, runs_scheduled INTEGER NOT NULL,
          sample TEXT NOT NULL, net_rx REAL, net_tx REAL);
         CREATE TABLE node_net_rollups (bucket INTEGER PRIMARY KEY,
          rx_avg REAL, rx_max REAL, tx_avg REAL, tx_max REAL);
         CREATE TABLE node_rollups (
          bucket INTEGER PRIMARY KEY, n INTEGER NOT NULL,
          cpu_avg REAL, cpu_max REAL, mem_used_avg REAL, mem_used_max REAL, mem_total REAL,
          load1_avg REAL, load1_max REAL, disk_free_min REAL,
          task_avg REAL NOT NULL, task_max REAL NOT NULL, bot_avg REAL NOT NULL,
          bot_max REAL NOT NULL, service_avg REAL NOT NULL, service_max REAL NOT NULL,
          scheduled_avg REAL NOT NULL, scheduled_max REAL NOT NULL);
         ALTER TABLE nodes RENAME TO nodes_v53;
         CREATE TABLE nodes (name TEXT PRIMARY KEY,
          state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','draining','removed')),
          created_at TEXT NOT NULL, last_seen_at TEXT);
         DROP TABLE nodes_v53;
         INSERT INTO nodes VALUES ('a','active','2026-01-01T00:00:00Z',NULL),
          ('b','draining','2026-01-02T00:00:00Z',NULL);
         INSERT INTO node_samples (at, node, cpu, runs_task, runs_bot, runs_service,
          runs_scheduled, sample) VALUES (1000,'a',10,0,0,0,0,'{}'),(1015,'b',20,0,0,0,0,'{}');
         INSERT INTO node_rollups (bucket, n, cpu_avg, task_avg, task_max, bot_avg, bot_max,
          service_avg, service_max, scheduled_avg, scheduled_max)
          VALUES (900, 2, 15, 0, 0, 0, 0, 0, 0, 0, 0);
         INSERT INTO node_net_rollups VALUES (900, 1, 2, 3, 4);
         PRAGMA user_version=52;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    let cols = columns(&c, "nodes");
    for col in [
        "last_build",
        "last_protocol",
        "os",
        "arch",
        "labels",
        "pubkey",
        "machine_id",
        "reconnect_epoch",
        "removed_at",
        "drain_stop_services",
    ] {
        assert!(cols.contains(&col.to_string()), "{col}: {cols:?}");
    }
    assert!(tables(&c).contains(&"node_join_codes".to_string()));
    let states: Vec<(String, String, i64)> = c
        .prepare("SELECT name, state, reconnect_epoch FROM nodes ORDER BY name")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        states,
        [
            ("a".into(), "active".into(), 0),
            ("b".into(), "draining".into(), 0)
        ]
    );
    assert_eq!(count(&c, "node_samples"), 2);
    // The old rollup now belongs to b, the node of the newest sample.
    let owner = |t: &str| -> String {
        c.query_row(&format!("SELECT node FROM {t} WHERE bucket=900"), [], |r| {
            r.get(0)
        })
        .unwrap()
    };
    assert_eq!(
        (owner("node_rollups"), owner("node_net_rollups")),
        ("b".into(), "b".into())
    );
    // Two nodes, one second: two samples.
    let cfg = axe::config::NodeMetrics::default();
    axe::node_metrics::record(&c, "a", 2000, Default::default(), &cfg).unwrap();
    axe::node_metrics::record(&c, "b", 2000, Default::default(), &cfg).unwrap();
    assert_eq!(count(&c, "node_samples"), 4);
    assert_eq!(
        axe::node_metrics::latest(&c, "a").unwrap().unwrap().at,
        2000
    );
    c.pragma_update(None, "user_version", 52).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(count(&c, "node_samples"), 4);
}

/// v55 (task 3764): `runs.end_reason`. A v54 database keeps its runs (their
/// reason unknown), new ends record one, and lowered to 54 it reopens.
#[test]
fn migrates_v54_to_v55_run_end_reason() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v54.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    let old = open_run(&c, id, "s1", "dispatch:c1");
    db::end_run(&c, old, None, None).unwrap();
    c.execute_batch("ALTER TABLE runs DROP COLUMN end_reason; PRAGMA user_version=54;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert!(columns(&c, "runs").contains(&"end_reason".to_string()));
    assert_eq!(db::get_run(&c, old).unwrap().end_reason, None);
    let new = open_run(&c, id, "s2", "dispatch:c2");
    db::end_run_with(&c, new, None, None, "drain").unwrap();
    assert_eq!(
        db::get_run(&c, new).unwrap().end_reason.as_deref(),
        Some("drain")
    );
    assert!(db::end_run_with(&c, new, None, None, "bogus").is_err());
    c.pragma_update(None, "user_version", 54).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(
        db::get_run(&c, new).unwrap().end_reason.as_deref(),
        Some("drain")
    );
}

/// v56 (task 3780): `nodes.stt_model`, each node's speech-to-text model. A
/// v55 database keeps its nodes (on the default model), a set model reads
/// back, and lowered to 55 it reopens with the setting kept.
#[test]
fn migrates_v55_to_v56_node_stt_model() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v55.db");
    let c = db::open(&path).unwrap();
    c.execute(
        "INSERT INTO nodes (name, created_at) VALUES ('n1', '2026-12-17T00:00:00Z')",
        [],
    )
    .unwrap();
    c.execute_batch("ALTER TABLE nodes DROP COLUMN stt_model; PRAGMA user_version=55;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert!(columns(&c, "nodes").contains(&"stt_model".to_string()));
    assert_eq!(axe::node_bind::stt_model(&c, "n1").unwrap(), None);
    let tx = c.transaction().unwrap();
    let before = axe::node_bind::set_stt_model(&tx, "n1", Some("whisper-small")).unwrap();
    assert_eq!(before, None);
    assert!(axe::node_bind::set_stt_model(&tx, "nope", None).is_err());
    tx.commit().unwrap();
    assert_eq!(
        axe::node_bind::get(&c, "n1").unwrap().stt_model.as_deref(),
        Some("whisper-small")
    );
    c.pragma_update(None, "user_version", 55).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(
        axe::node_bind::stt_model(&c, "n1").unwrap().as_deref(),
        Some("whisper-small")
    );
}

/// v59 (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md,
/// Phase 1): `work_leases` and the `work_fence` counter. A v58 database
/// gains them empty (the fence at 0), a lease and fence survive, and
/// lowered to 58 it reopens with both kept.
#[test]
fn migrates_v58_to_v59_work_leases() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v58.db");
    let c = db::open(&path).unwrap();
    c.execute_batch("DROP TABLE work_leases; DROP TABLE work_fence; PRAGMA user_version=58;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert!(columns(&c, "work_leases").contains(&"fence_token".to_string()));
    assert!(axe::lease::list(&c).unwrap().is_empty());
    let fence = axe::lease::offer(&c, axe::lease::TASK, "1", "n1", "g", 100, 10)
        .unwrap()
        .unwrap();
    assert_eq!(fence, 1);
    c.pragma_update(None, "user_version", 58).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(axe::lease::list(&c).unwrap().len(), 1);
    let next = axe::lease::offer(&c, axe::lease::TASK, "2", "n1", "g", 100, 10).unwrap();
    assert_eq!(next, Some(2));
}

/// v60 (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md,
/// Phase 2): `bot_nodes` backfilled from `bots.node` (a bot on no node gets
/// none), a task that ran is pinned to its owner's node and a fresh one is
/// not, and `services.node` exists. Lowered to 59 it
/// reopens with everything kept; a move written there (`bots.node` only)
/// wins over the stale `bot_nodes` (the transition sync).
#[test]
fn migrates_v59_to_v60_allowed_nodes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v59.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE bot_nodes;
         ALTER TABLE tasks DROP COLUMN requested_node;
         ALTER TABLE tasks DROP COLUMN pinned_node;
         ALTER TABLE services DROP COLUMN node;
         ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
         ALTER TABLE bots ADD COLUMN backup TEXT;
         INSERT INTO bots (name, agent, state, created_at, updated_at, node)
           VALUES ('ops', 'claude', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:n1'),
                  ('lost', 'claude', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:none');
         INSERT INTO tasks (title, state, runs, created_at, updated_at, owner)
           VALUES ('ran', 'pending', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'bot:ops'),
                  ('fresh', 'pending', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'bot:ops');
         PRAGMA user_version=59;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(axe::node_bind::allowed(&c, "ops").unwrap(), ["node:n1"]);
    assert_eq!(axe::node_bind::allowed(&c, "lost").unwrap(), ["node:none"]);
    let rows: i64 = c
        .query_row("SELECT COUNT(*) FROM bot_nodes", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 1, "only a bot on a real node gets a row");
    let pin = |c: &rusqlite::Connection, title: &str| -> Option<String> {
        c.query_row(
            "SELECT pinned_node FROM tasks WHERE title=?1",
            [title],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(pin(&c, "ran").as_deref(), Some("node:n1"));
    assert_eq!(pin(&c, "fresh"), None);
    assert!(columns(&c, "services").contains(&"node".to_string()));
    // v63 folded the bots' runtimes into rules and dropped the columns.
    assert!(!columns(&c, "rules").contains(&"on_nodes".to_string()));
    assert!(!columns(&c, "bots").contains(&"agent".to_string()));
    // Allowed on two nodes, then lowered to 59, whose binary moves the bot
    // by `bots.node` alone: that move wins.
    let tx = c.unchecked_transaction().unwrap();
    axe::node_bind::set_allowed(&tx, "ops", &["node:n1".into(), "node:n2".into()]).unwrap();
    tx.commit().unwrap();
    assert_eq!(
        axe::node_bind::allowed(&c, "ops").unwrap(),
        ["node:n1", "node:n2"]
    );
    c.pragma_update(None, "user_version", 59).unwrap();
    c.execute("UPDATE bots SET node='node:n3' WHERE name='ops'", [])
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    assert_eq!(axe::node_bind::allowed(&c, "ops").unwrap(), ["node:n3"]);
    assert_eq!(pin(&c, "ran").as_deref(), Some("node:n1"));
}

/// v61 (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md
/// §4.3, Phase 3): `bot_contexts.session_node` is backfilled from the run
/// that saved each session (none without a session) and `bot_wakes.node`
/// exists. Lowered to 60 it reopens with both kept.
#[test]
fn migrates_v60_to_v61_session_node() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v60.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "ALTER TABLE bot_contexts DROP COLUMN session_node;
         ALTER TABLE bot_wakes DROP COLUMN node;
         INSERT INTO bots (id, name, state, created_at, updated_at, node)
           VALUES (1, 'ops', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:n1');
         INSERT INTO bot_contexts (id, bot_id, context_key, channel, created_at, session_agent, session_id)
           VALUES (1, 1, 'background', 'background', '2026-01-01T00:00:00Z', 'claude', 's2'),
                  (2, 1, 'telegram:42', 'telegram', '2026-01-01T00:00:00Z', NULL, NULL);
         INSERT INTO bot_runs (bot_id, agent, mode, session_id, claim, dispatcher, generation,
             started_at, context_id)
           VALUES (1, 'claude', 'fresh', 's1', 'c1', 'n1', 'g', '2026-01-01T00:00:00Z', 1),
                  (1, 'claude', 'fresh', 's2', 'c2', 'n2', 'g', '2026-01-01T00:01:00Z', 1),
                  (1, 'claude', 'fresh', 's3', 'c3', 'n1', 'g', '2026-01-01T00:02:00Z', 2);
         PRAGMA user_version=60;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    let node = |c: &rusqlite::Connection, id: i64| -> Option<String> {
        c.query_row(
            "SELECT session_node FROM bot_contexts WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(
        node(&c, 1).as_deref(),
        Some("node:n2"),
        "the run that saved s2"
    );
    assert_eq!(node(&c, 2), None, "no session, no node");
    assert!(columns(&c, "bot_wakes").contains(&"node".to_string()));
    c.pragma_update(None, "user_version", 60).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(node(&c, 1).as_deref(), Some("node:n2"));
}

/// v62 (store doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md,
/// services and tunnels ST-1 A): every service with no node is stamped with
/// its owner bot's first allowed node (a service no bot owns: none), one
/// with a node keeps it, and `services.node` becomes NOT NULL with rows and
/// ids kept. Reopened it changes nothing more.
#[test]
fn migrates_v61_to_v62_service_node_not_null() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v61.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "ALTER TABLE services DROP COLUMN node;
         ALTER TABLE services ADD COLUMN node TEXT;
         INSERT INTO bots (id, name, state, created_at, updated_at, node)
           VALUES (1, 'ops', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:n1'),
                  (2, 'two', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:n1');
         INSERT INTO bot_nodes (bot_id, node, position)
           VALUES (1, 'node:n1', 0), (2, 'node:n1', 0), (2, 'node:n2', 1);
         INSERT INTO services (id, owner, name, command, restart, enabled, created_at, updated_at, node)
           VALUES (7, 'bot:ops', 'web', 'true', 'always', 1, 't', 't', NULL),
                  (8, 'bot:two', 'api', 'true', 'always', 1, 't', 't', 'node:n2'),
                  (9, 'human', 'old', 'true', 'always', 1, 't', 't', NULL);
         PRAGMA user_version=61;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    let node = |c: &rusqlite::Connection, id: i64| -> String {
        c.query_row("SELECT node FROM services WHERE id=?1", [id], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(node(&c, 7), "node:n1", "the bot's first allowed node");
    assert_eq!(node(&c, 8), "node:n2", "an explicit node stays");
    assert_eq!(node(&c, 9), "node:none", "no bot owns it: no node");
    let notnull: bool = c
        .query_row(
            "SELECT \"notnull\" FROM pragma_table_info('services') WHERE name='node'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(notnull);
    assert!(c
        .execute(
            "INSERT INTO services (owner, name, command, restart, enabled, created_at, updated_at)
             VALUES ('bot:ops', 'x', 'true', 'always', 1, 't', 't')",
            [],
        )
        .is_err());
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(node(&c, 8), "node:n2");
}

/// v67 only adds the log of TCP and shell sessions. A server from before it
/// refuses the database, so going back means restoring the backup: that
/// copy still opens, and upgrades again.
#[test]
fn migrates_v66_to_v67_tunnel_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v66.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE tunnel_sessions;
         INSERT INTO tasks (id, title, state, created_at, updated_at)
           VALUES (7, 'kept', 'pending', 't', 't');
         PRAGMA user_version=66;",
    )
    .unwrap();
    drop(c);
    let backup = dir.path().join("backup.db");
    std::fs::copy(&path, &backup).unwrap();
    for path in [&path, &path, &backup] {
        let c = db::open(path).unwrap();
        assert_eq!(user_version(&c), db::SCHEMA_VERSION);
        assert_eq!(count(&c, "tasks"), 1);
        c.execute(
            "INSERT INTO tunnel_sessions (id, protocol, node, principal, token_id, started_at)
             VALUES (lower(hex(randomblob(8))), 'shell', 'node:n1', 'owner', 1, 't')",
            [],
        )
        .unwrap();
        assert!(c
            .execute(
                "INSERT INTO tunnel_sessions (id, protocol, node, principal, token_id, started_at)
                 VALUES ('x', 'http', 'node:n1', 'owner', 1, 't')",
                [],
            )
            .is_err());
    }
    assert_eq!(count(&db::open(&path).unwrap(), "tunnel_sessions"), 2);
    db::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", db::SCHEMA_VERSION + 1)
        .unwrap();
    assert!(db::open(&path).is_err(), "a newer schema is refused");
}

/// v68 only adds the pins, with Pulse in them, to a database of the last
/// release (66) and of the schema before (67). Running it again changes
/// nothing the owner did since.
#[test]
fn migrates_v66_and_v67_to_v68_pins() {
    for (from, undo) in [
        (66, "DROP TABLE pins; DROP TABLE tunnel_sessions;"),
        (67, "DROP TABLE pins;"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.db");
        let c = db::open(&path).unwrap();
        c.execute_batch(&format!(
            "{undo}
             INSERT INTO tasks (id, title, state, created_at, updated_at)
               VALUES (7, 'kept', 'pending', 't', 't');
             PRAGMA user_version={from};"
        ))
        .unwrap();
        drop(c);
        let mut c = db::open(&path).unwrap();
        assert_eq!(user_version(&c), db::SCHEMA_VERSION);
        assert_eq!(count(&c, "tasks"), 1);
        assert_eq!(count(&c, "tunnel_sessions"), 0);
        let pulse = pin::Pin {
            item: "widget:axe.pulse".into(),
            size: pin::Size::Wide,
        };
        assert_eq!(pin::list(&c).unwrap().pins, [pulse]);
        pin::add(&mut c, "doc:a.md", pin::Size::Small, &pin::Place::Last).unwrap();
        let left = pin::remove(&mut c, "widget:axe.pulse").unwrap();
        c.pragma_update(None, "user_version", from).unwrap();
        drop(c);
        assert_eq!(pin::list(&db::open(&path).unwrap()).unwrap(), left);
    }
}

/// A database one schema behind, with an old column still to drop.
fn behind(path: &std::path::Path) {
    let c = db::open(path).unwrap();
    c.execute_batch(
        "ALTER TABLE board_views ADD COLUMN keyboard TEXT;
         CREATE TABLE _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER);
         CREATE TABLE _litestream_lock (id INTEGER);
         INSERT INTO _litestream_seq VALUES (1, 1);
         PRAGMA user_version=64;",
    )
    .unwrap();
}

/// Another connection as Litestream opens it.
fn litestream(path: &std::path::Path) -> rusqlite::Connection {
    let c = rusqlite::Connection::open(path).unwrap();
    c.busy_timeout(std::time::Duration::from_secs(1)).unwrap();
    c.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    c
}

/// Litestream holds the write lock while it takes a snapshot: the migration
/// waits for it (SQLite error 5 before task 4745).
#[test]
fn a_migration_waits_for_another_writers_lock() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    behind(&path);
    let other = litestream(&path);
    other
        .execute_batch("BEGIN; INSERT INTO _litestream_lock VALUES (1);")
        .unwrap();
    let held = std::time::Duration::from_millis(500);
    let release = std::thread::spawn(move || {
        std::thread::sleep(held);
        other.execute_batch("ROLLBACK").unwrap();
    });
    let asked = std::time::Instant::now();
    let c = db::open(&path).unwrap();
    assert!(asked.elapsed() >= held / 2, "it waited");
    assert_eq!(user_version(&c), db::SCHEMA_VERSION);
    release.join().unwrap();
}

/// Commits and checkpoints between the migration's first read and its first
/// write do not fail it (SQLite error 517 before task 4745).
#[test]
fn a_migration_survives_another_writers_commits() {
    use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    behind(&path);
    // Rows for the foreign key check, so the first read takes a while.
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "INSERT INTO tasks (id, title, state, created_at, updated_at)
          VALUES (1, 't', 'pending', 'x', 'x');
         WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
          INSERT INTO events (task_id, at, actor, kind) SELECT 1, 'x', 'x', 'x' FROM n;",
    )
    .unwrap();
    drop(c);
    let stop = AtomicBool::new(false);
    std::thread::scope(|s| {
        s.spawn(|| {
            let other = litestream(&path);
            // No fsync: many commits fall inside the migration's first read.
            other.pragma_update(None, "synchronous", "OFF").unwrap();
            while !stop.load(Relaxed) {
                // Busy while the migration runs, as Litestream sees it.
                let _ = other.execute("UPDATE _litestream_seq SET seq = seq + 1", []);
                let _ = other.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
        });
        let opened: Vec<_> = (0..5)
            .map(|_| {
                let c = rusqlite::Connection::open(&path)?;
                c.busy_timeout(std::time::Duration::from_secs(5))?;
                c.pragma_update(None, "user_version", 64)?;
                drop(c);
                db::open(&path).map(|c| user_version(&c))
            })
            .collect();
        stop.store(true, Relaxed);
        for v in opened {
            assert_eq!(v.unwrap(), db::SCHEMA_VERSION);
        }
    });
}
