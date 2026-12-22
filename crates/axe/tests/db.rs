mod common;
use axe::db::{self, Actor, Changes, Claim, NewTask};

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
    assert_eq!(user_version(&conn), 64);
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
    assert_eq!(user_version(&conn), 64);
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
fn migrates_v8_to_one_session_per_task() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v8.db");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(include_str!("fixtures/schema-v8.sql"))
        .unwrap();
    conn.pragma_update(None, "user_version", 8).unwrap();
    conn.execute_batch(
        "INSERT INTO tasks (id, project, title, detail, owner, state, claimed_by, runs, created_at, updated_at, not_before) VALUES
           (1,'orchid','all three','spec','delivery','escalated',NULL,4,'c1','u1',NULL),
           (2,'orchid','no builder','','verifier','pending',NULL,2,'c2','u2','2030-01-01T00:00:00Z'),
           (3,'fern','no session','','builder','done',NULL,1,'c3','u3',NULL);
         INSERT INTO events (id, task_id, at, actor, kind, body) VALUES
           (1,1,'a','ops','note','kept'),(2,2,'a','ops','note','kept'),(3,3,'a','ops','note','kept');
         INSERT INTO sessions (task_id, persona, agent, session_id, last_event_id, resume_count, detail) VALUES
           (1,'verifier','codex','v-1',9,0,''),
           (1,'builder','claude','b-1',5,3,''),
           (1,'delivery','claude','d-1',12,1,''),
           (2,'verifier','codex','v-2',4,1,''),
           (2,'delivery','claude','d-2',8,2,'');
         INSERT INTO runs (id, task_id, project, persona, agent, mode, session_id, claim, started_at, ended_at, exit_code, log_path, current_activity, last_activity_at) VALUES
           (1,1,'orchid','builder','claude','fresh','b-1','dispatch:a','s1','e1',0,'/l/1-1.log','Bash: ls','t1'),
           (2,1,'orchid','verifier','codex','fresh','v-1','dispatch:b','s2','e2',0,'/l/1-2.log',NULL,NULL),
           (3,2,'orchid','delivery','claude','fresh','d-2','dispatch:c','s3',NULL,NULL,'/l/2-1.log',NULL,NULL);
         INSERT INTO dispatch_runs VALUES (1,'d','g','finished');
         INSERT INTO deps (task_id, prereq_id, created_at) VALUES (2,1,'c');
         INSERT INTO rr (rule, next) VALUES ('defaults', 5);
         INSERT INTO dream_attempts (project, day, task_id, proposal, revision, disposition, reserved_at, actor, event_id)
           VALUES ('orchid','2026-10-01',1,'p',1,'delivered','before','ops',1);",
    )
    .unwrap();
    drop(conn);

    let mut conn = db::open(&path).unwrap();
    assert_eq!(user_version(&conn), 64);
    assert!(!tables(&conn).contains(&"dream_attempts".to_string()));
    // The v8 persona `owner` is dropped; v17 adds an empty follow-up owner
    // and v36 fills it from each task's creator.
    let unowned: i64 = conn
        .query_row("SELECT COUNT(*) FROM tasks WHERE owner IS NULL", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(unowned, 0);
    assert!(!columns(&conn, "runs").contains(&"persona".to_string()));
    let index: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'tasks_owner_state'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(index, 0);

    // Every row survives with its id; sessions collapse to one per task.
    for (table, n) in [
        ("tasks", 3),
        // Plus v36's backfilled `owner` event per task.
        ("events", 6),
        ("runs", 3),
        ("dispatch_runs", 1),
        ("deps", 1),
        ("rr", 1),
        ("sessions", 2),
    ] {
        assert_eq!(count(&conn, table), n, "{table}");
    }
    let t = db::get_task(&conn, 1).unwrap();
    assert_eq!(
        (
            t.title.as_str(),
            t.detail.as_str(),
            t.state.as_str(),
            t.runs,
            t.created_at.as_str(),
            t.updated_at.as_str()
        ),
        ("all three", "spec", "escalated", 4, "c1", "u1")
    );
    let t2 = db::get_task(&conn, 2).unwrap();
    assert_eq!(t2.not_before.as_deref(), Some("2030-01-01T00:00:00Z"));
    assert_eq!(t2.waiting_on, [1]);

    // The builder session wins; without one, the most recently prompted session.
    let s1 = db::session(&conn, 1).unwrap().unwrap();
    assert_eq!(
        (s1.agent.as_str(), s1.session_id.as_str(), s1.resume_count),
        ("claude", "b-1", 3)
    );
    let s2 = db::session(&conn, 2).unwrap().unwrap();
    assert_eq!(
        (s2.agent.as_str(), s2.session_id.as_str(), s2.resume_count),
        ("claude", "d-2", 2)
    );
    assert!(db::session(&conn, 3).unwrap().is_none());

    let runs = db::list_runs(
        &conn,
        &db::RunFilter {
            limit: 10,
            ..Default::default()
        },
    )
    .unwrap();
    let ids: Vec<i64> = runs.iter().map(|r| r.id).collect();
    assert_eq!(ids, [3, 2, 1]);
    let r1 = &runs[2];
    assert_eq!(
        (
            r1.agent.as_str(),
            r1.session_id.as_deref(),
            r1.claim.as_str(),
            r1.exit_code,
            r1.current_activity.as_deref()
        ),
        (
            "claude",
            Some("b-1"),
            "dispatch:a",
            Some(0),
            Some("Bash: ls")
        )
    );
    assert!(runs[0].live);
    let fk: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(fk, 0);

    // The migrated schema accepts new rows and reopens as a no-op.
    common::add_task(&mut conn, &Actor::new("human"), &new_task()).unwrap();
    db::save_session(
        &conn,
        3,
        &db::Session {
            agent: "codex".into(),
            session_id: "s-3".into(),
            resume_count: 0,
        },
    )
    .unwrap();
    drop(conn);
    let conn = db::open(&path).unwrap();
    assert_eq!(count(&conn, "tasks"), 4);
    assert_eq!(count(&conn, "sessions"), 3);
}

#[test]
fn schemas_older_than_v8_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v7.db");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(include_str!("fixtures/schema-v8.sql"))
        .unwrap();
    conn.pragma_update(None, "user_version", 7).unwrap();
    drop(conn);
    let err = db::open(&path).unwrap_err();
    assert!(err.to_string().contains("too old"), "{err}");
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
fn migrates_v10_agent_column_and_retains_it_after_compatibility_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v10.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch("ALTER TABLE tasks DROP COLUMN agent; PRAGMA user_version=10;")
        .unwrap();
    let before: String = c
        .query_row("SELECT title FROM tasks WHERE id=?1", [id], |r| r.get(0))
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(db::get_task(&c, id).unwrap().title, before);
    assert_eq!(db::get_task(&c, id).unwrap().agent, None);
    c.execute("UPDATE tasks SET agent='claude' WHERE id=?1", [id])
        .unwrap();
    c.pragma_update(None, "user_version", 10).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        db::get_task(&c, id).unwrap().agent.as_deref(),
        Some("claude")
    );
}

/// v24 only adds the node metrics tables: a v23 database gains them with its
/// rows intact, and a database lowered to v23 keeps its samples.
#[test]
fn migrates_v23_to_v24_node_metrics_tables_and_keeps_samples_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v23.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch("DROP TABLE node_samples; DROP TABLE node_rollups; PRAGMA user_version=23;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["node_samples", "node_rollups"] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    let cfg = axe::config::NodeMetrics::default();
    axe::node_metrics::record(&c, "n1", 1_800_000_000, Default::default(), &cfg).unwrap();
    c.pragma_update(None, "user_version", 23).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::node_metrics::latest(&c, "n1").unwrap().unwrap().at,
        1_800_000_000
    );
}

#[test]
fn migrates_v12_to_v14_subscription_tables_and_keeps_rows_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v12.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch("DROP TABLE bot_feed; DROP TABLE subscriptions; PRAGMA user_version=12;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["bot_feed", "subscriptions"] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    c.pragma_update(None, "user_version", 12).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
}

#[test]
fn migrates_v11_to_v12_bot_tables_and_retains_them_after_compatibility_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v11.db");
    let c = db::open(&path).unwrap();
    // A row as a v11 server wrote it (no bot to own it then).
    c.execute(
        "INSERT INTO tasks(title, detail, state, created_at, updated_at, owner, labels)
          VALUES('t','','pending','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','human','[]')",
        [],
    )
    .unwrap();
    let id = c.last_insert_rowid();
    c.execute_batch(
        "DROP TABLE bot_feed; DROP TABLE subscriptions; DROP TABLE bot_events; DROP TABLE bot_wakes; DROP TABLE bot_runs; DROP TABLE bot_messages;
         DROP TABLE bots; PRAGMA user_version=11;",
    )
    .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in [
        "bots",
        "bot_messages",
        "bot_wakes",
        "bot_runs",
        "bot_events",
    ] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    let bot = axe::bot::NewBot {
        name: "b".into(),
        agent: None,
        identity: "i".into(),
        conduct: "c".into(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["orchid".into()],
    };
    axe::bot::create(&mut c, &Actor::new("test"), &bot, 1_800_000_000).unwrap();
    // Compatibility downgrade: lowering user_version keeps every bot row, and the
    // next open upgrades in place without losing them.
    c.pragma_update(None, "user_version", 11).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(count(&c, "bots"), 1);
    assert_eq!(count(&c, "bot_wakes"), 1);
}

#[test]
fn migrates_v16_task_fields_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v16.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch(
        "ALTER TABLE tasks DROP COLUMN owner; ALTER TABLE tasks DROP COLUMN repos;
         ALTER TABLE tasks DROP COLUMN labels; PRAGMA user_version=16;",
    )
    .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for col in ["owner", "repos", "labels"] {
        assert!(columns(&c, "tasks").contains(&col.to_string()), "{col}");
    }
    // An old task has no repos or labels; v36 gives it its creator as owner.
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(
        (t.owner.as_deref(), t.repos, t.labels),
        (Some("test"), None, vec![])
    );
    common::ensure_bot(&mut c, "b");
    db::set_task(
        &mut c,
        &Actor::new("test"),
        id,
        &db::Changes {
            owner: Some("bot:b".into()),
            repos: Some(vec!["a".into(), "b".into()]),
            add_labels: vec!["x".into()],
            ..Default::default()
        },
    )
    .unwrap();
    // Compatibility downgrade keeps the columns and values; the next open
    // upgrades in place.
    c.pragma_update(None, "user_version", 16).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let t = db::get_task(&c, id).unwrap();
    assert_eq!(t.owner.as_deref(), Some("bot:b"));
    assert_eq!(t.repos, Some(vec!["a".to_string(), "b".to_string()]));
    assert_eq!(t.labels, vec!["x".to_string()]);
}

#[test]
fn migrates_v17_bot_repos_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v17.db");
    let mut c = db::open(&path).unwrap();
    let bot = axe::bot::NewBot {
        name: "b".into(),
        agent: None,
        identity: String::new(),
        conduct: String::new(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["orchid".into()],
    };
    axe::bot::create(&mut c, &Actor::new("test"), &bot, 1_800_000_000).unwrap();
    c.execute_batch("ALTER TABLE bots DROP COLUMN repos; PRAGMA user_version=17;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(columns(&c, "bots").contains(&"repos".to_string()));
    // An existing bot has no repo list: a run folder with no repos.
    assert_eq!(axe::bot::get(&c, "b").unwrap().repos, None);
    let edit = axe::bot::Edit {
        repos: Some(vec!["a".into(), "b".into()]),
        ..Default::default()
    };
    axe::bot::edit(&mut c, &Actor::new("test"), "b", &edit, "test", &|_, _| {
        Ok(())
    })
    .unwrap();
    c.pragma_update(None, "user_version", 17).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::bot::get(&c, "b").unwrap().repos,
        Some(vec!["a".to_string(), "b".to_string()])
    );
}

#[test]
fn migrates_v19_bot_retro_and_keeps_it_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v19.db");
    let mut c = db::open(&path).unwrap();
    let bot = axe::bot::NewBot {
        name: "b".into(),
        agent: None,
        identity: String::new(),
        conduct: String::new(),
        notes: String::new(),
        heartbeat: None,
        nudge_after: None,
        labels: vec!["orchid".into()],
    };
    axe::bot::create(&mut c, &Actor::new("test"), &bot, 1_800_000_000).unwrap();
    c.execute_batch("ALTER TABLE bots DROP COLUMN retro; PRAGMA user_version=19;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(columns(&c, "bots").contains(&"retro".to_string()));
    // An existing bot has no stored retro: it keeps the defaults.
    let stored: Option<String> = c
        .query_row("SELECT retro FROM bots WHERE name='b'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(stored, None);
    assert_eq!(
        axe::bot::get(&c, "b").unwrap().retro,
        Some(axe::ask::RetroConfig::default())
    );
    let edit = axe::bot::Edit {
        retro: Some(axe::bot::RetroEdit {
            every: Some("14d".into()),
            ..Default::default()
        }),
        ..Default::default()
    };
    axe::bot::edit(&mut c, &Actor::new("human"), "b", &edit, "test", &|_, _| {
        Ok(())
    })
    .unwrap();
    c.pragma_update(None, "user_version", 19).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(axe::bot::get(&c, "b").unwrap().retro.unwrap().every, "14d");
}

#[test]
fn migrates_v20_to_the_repo_registry_and_keeps_it_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v20.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    // A v20 database: everything but the repos table.
    c.execute_batch("DROP TABLE repos; PRAGMA user_version=20;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        columns(&c, "repos"),
        ["name", "url", "default_branch", "created_at", "updated_at"]
    );
    assert_eq!(count(&c, "repos"), 0);
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    let new = axe::repo::NewRepo {
        url: "https://example.com/a.git".into(),
        default_branch: None,
    };
    axe::repo::put(&c, "a", &new).unwrap();
    // Compatibility downgrade keeps the table and its rows; the next open
    // upgrades in place.
    c.pragma_update(None, "user_version", 20).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(axe::repo::get(&c, "a").unwrap().unwrap().url, new.url);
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

/// v25 only adds `bots.backup`, backfilled from each bot's latest `backup`
/// event (the events stay); a database lowered to v24 keeps the column.
#[test]
fn migrates_v24_to_v25_bot_backup_from_its_events_and_keeps_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v24.db");
    let mut c = db::open(&path).unwrap();
    for name in ["a", "b"] {
        let bot = axe::bot::NewBot {
            name: name.into(),
            agent: None,
            identity: String::new(),
            conduct: String::new(),
            notes: String::new(),
            heartbeat: None,
            nudge_after: None,
            labels: vec!["orchid".into()],
        };
        axe::bot::create(&mut c, &Actor::new("test"), &bot, 1_800_000_000).unwrap();
    }
    // A v24 database: `agent`, no `backup`; bot a's backup is its latest
    // backup event (v63 then folds both into its rule).
    c.execute_batch(
        "ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
         PRAGMA user_version=24;",
    )
    .unwrap();
    let a: i64 = c
        .query_row("SELECT id FROM bots WHERE name='a'", [], |r| r.get(0))
        .unwrap();
    for to in ["\"codex-1\"", "null", "\"claude-2\""] {
        c.execute(
            "INSERT INTO bot_events (bot_id, at, actor, kind, body) VALUES (?1, 't', 'human', 'backup', ?2)",
            rusqlite::params![a, format!("{{\"to\":{to}}}")],
        )
        .unwrap();
    }
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::bot::get(&c, "a").unwrap().backup.as_deref(),
        Some("claude-2")
    );
    assert_eq!(axe::bot::get(&c, "b").unwrap().backup, None);
    let events: i64 = c
        .query_row(
            "SELECT count(*) FROM bot_events WHERE kind='backup'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(events, 3, "the events stay");
    c.pragma_update(None, "user_version", 24).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::bot::get(&c, "a").unwrap().backup.as_deref(),
        Some("claude-2")
    );
}

/// v27 only adds `bot_schedules.uses` and `bot_wakes.uses`: a v26 database
/// gains them with its rows intact, and a database lowered to v26 keeps the
/// stored lists.
#[test]
fn migrates_v26_to_v27_use_columns_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v26.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch(
        "ALTER TABLE bot_schedules DROP COLUMN uses; ALTER TABLE bot_wakes DROP COLUMN uses;
         PRAGMA user_version=26;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    for t in ["bot_schedules", "bot_wakes"] {
        let has: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='uses')",
                [t],
                |r| r.get(0),
            )
            .unwrap();
        assert!(has, "{t}");
    }
    c.pragma_update(None, "user_version", 26).unwrap();
    drop(c);
    assert_eq!(user_version(&db::open(&path).unwrap()), 64);
}

/// v28 only adds the tunnel tables: a v27 database gains them with its rows
/// intact, and a database lowered to v27 keeps its tunnels.
#[test]
fn migrates_v27_to_v28_tunnel_tables_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v27.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    c.execute_batch("DROP TABLE tunnel_events; DROP TABLE tunnels; PRAGMA user_version=27;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    let t = axe::tunnel::add(
        &mut c,
        &Actor::new("test"),
        &axe::tunnel::NewTunnel {
            target: "3000".into(),
            owner: format!("task:{id}"),
            ..Default::default()
        },
        None,
        axe::tunnel::DEFAULT_TTL,
        axe::tunnel::Caps::default(),
        axe::remote::epoch(),
    )
    .unwrap();
    c.pragma_update(None, "user_version", 27).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(axe::tunnel::get(&c, &t.id).unwrap().state, "open");
}

/// v29 adds only the tunnel access log and byte meter: a v28 database
/// (tunnels without them) upgrades in place with its tunnels intact, and a
/// database lowered to v28 keeps its access lines.
#[test]
fn migrates_v28_to_v29_tunnel_access_log_and_keeps_it_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v28.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    let t = axe::tunnel::add(
        &mut c,
        &Actor::new("test"),
        &axe::tunnel::NewTunnel {
            target: "3000".into(),
            owner: format!("task:{id}"),
            ..Default::default()
        },
        None,
        axe::tunnel::DEFAULT_TTL,
        axe::tunnel::Caps::default(),
        axe::remote::epoch(),
    )
    .unwrap();
    // v28's shape: no access log, no meter columns.
    c.execute_batch(
        "DROP TABLE tunnel_requests; ALTER TABLE tunnels DROP COLUMN bytes_in;
         ALTER TABLE tunnels DROP COLUMN bytes_out; PRAGMA user_version=28;",
    )
    .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(tables(&c).contains(&"tunnel_requests".to_string()));
    let line = axe::tunnel::Request {
        at: axe::tunnel::at(axe::remote::epoch()),
        method: "GET".into(),
        path: "/".into(),
        status: 200,
        bytes_in: 1,
        bytes_out: 2,
        duration_ms: 3,
        who: "owner".into(),
        client_ip: "127.0.0.1".into(),
        websocket: false,
    };
    axe::tunnel::log_request(&mut c, &t.id, &line).unwrap();
    c.pragma_update(None, "user_version", 28).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let t = axe::tunnel::get(&c, &t.id).unwrap();
    assert_eq!((t.state.as_str(), t.bytes_in, t.bytes_out), ("open", 1, 2));
    assert_eq!(axe::tunnel::requests(&c, &t.id, 10).unwrap(), vec![line]);
}

/// v31 adds only the channel tables: a v30 database (no channel tables)
/// upgrades in place, and one lowered to v30 keeps its channels.
#[test]
fn migrates_v30_to_v31_channel_tables_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v30.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE channel_events; DROP TABLE owner_identities; DROP TABLE channel_pairings;
         DROP TABLE channel_secrets; DROP TABLE channel_chats; DROP TABLE channels;
         PRAGMA user_version=30;",
    )
    .unwrap();
    let id: i64 = {
        c.execute(
            "INSERT INTO bots (name, state, created_at, updated_at, node)
             VALUES ('cos', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'node:default')",
            [],
        )
        .unwrap();
        c.last_insert_rowid()
    };
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in [
        "channels",
        "channel_chats",
        "channel_secrets",
        "channel_pairings",
        "owner_identities",
        "channel_events",
    ] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    let ch = axe::channels::insert(
        &c,
        &axe::channels::NewChannel {
            bot_id: id,
            kind: "telegram",
            external_id: None,
            username: None,
            state: "active",
            ops: true,
            options: Default::default(),
            last_error: None,
        },
    )
    .unwrap();
    axe::channels::add_chat(&c, ch, 111, None).unwrap();
    c.pragma_update(None, "user_version", 30).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let list = axe::channels::list(&c).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(
        (list[0].bot.as_str(), list[0].chats.clone()),
        ("cos", vec![111])
    );
}

/// v32 adds `labels` to bots, goals and services and backfills each bot's
/// and goal's project as its one label: a real v31 database
/// (`fixtures/schema-v31.sql`, as a fresh v31 server creates it) with bots,
/// goals and services upgrades in place (on to v35, which drops the
/// project columns); reopening changes nothing.
#[test]
fn migrates_v31_to_v32_labels_with_project_backfill_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v31.db");
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(include_str!("fixtures/schema-v31.sql"))
        .unwrap();
    c.pragma_update(None, "user_version", 31).unwrap();
    c.execute_batch(
        "INSERT INTO bots (name, project, agent, state, created_at, updated_at, repos)
           VALUES ('cos', 'truenorth', 'claude', 'active', 'x', 'x', '[\"axe\"]'),
                  ('ops', 'axe-os', 'claude', 'paused', 'x', 'x', NULL);
         INSERT INTO goals (name, project, state, created_at, updated_at)
           VALUES ('cut-cost', 'truenorth', 'active', 'x', 'x');
         INSERT INTO services (bot_id, name, command, restart, enabled, created_at, updated_at)
           VALUES (1, 'feed', 'sleep 1', 'always', 1, 'x', 'x');",
    )
    .unwrap();
    assert!(!columns(&c, "bots").contains(&"labels".to_string()));
    drop(c);

    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["bots", "goals", "services"] {
        assert!(columns(&c, t).contains(&"labels".to_string()), "{t}");
    }
    let cos = axe::bot::get(&c, "cos").unwrap();
    assert_eq!(cos.labels, ["truenorth"]);
    assert_eq!(cos.repos.as_deref(), Some(&["axe".to_string()][..]));
    assert_eq!(axe::bot::get(&c, "ops").unwrap().labels, ["axe-os"]);
    assert_eq!(
        axe::goal::get(&c, "cut-cost").unwrap().labels,
        ["truenorth"]
    );
    let svc = axe::service::get(&c, "feed").unwrap();
    assert!(svc.labels.is_empty());
    // Every other row is as it was.
    assert_eq!(count(&c, "bots"), 2);
    assert_eq!(count(&c, "goals"), 1);
    assert_eq!(count(&c, "services"), 1);
    assert_eq!(svc.spec.command, "sleep 1");

    // v35 then drops the project columns (and `services.bot_id`).
    assert!(!columns(&c, "bots").contains(&"project".to_string()));
    assert!(!columns(&c, "services").contains(&"bot_id".to_string()));

    // Idempotent: a relabelled bot keeps its labels when reopened.
    let a = db::Actor::new("human");
    axe::bot::edit(
        &mut { c },
        &a,
        "cos",
        &axe::bot::Edit {
            add_labels: vec!["trading".into()],
            remove_labels: vec!["truenorth".into()],
            ..Default::default()
        },
        "split",
        &|_, _| Ok(()),
    )
    .unwrap();
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(axe::bot::get(&c, "cos").unwrap().labels, ["trading"]);
    assert_eq!(axe::bot::get(&c, "ops").unwrap().labels, ["axe-os"]);
}

/// A task still leased (its run ending after a hand-back, or pushed to a
/// node) is not its owner's head: the owner's next ready task is, so one
/// task cannot hold back the rest of its owner's queue. It is the head
/// again once its lease is gone.
#[test]
fn a_leased_task_does_not_head_its_owners_queue() {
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
    let heads = |conn: &rusqlite::Connection| -> Vec<i64> {
        db::ready_heads(conn)
            .unwrap()
            .iter()
            .map(|r| r.id)
            .collect()
    };
    assert_eq!(heads(&conn), [a1, b1]);
    let work = a1.to_string();
    let fence = axe::lease::offer(&conn, axe::lease::TASK, &work, "n1", "g1", 0, 60)
        .unwrap()
        .unwrap();
    assert_eq!(heads(&conn), [a2, b1], "the owner's next ready task heads");
    conn.execute(
        "DELETE FROM work_leases WHERE work_kind='task' AND work_id=?1 AND fence_token=?2",
        rusqlite::params![work, fence],
    )
    .unwrap();
    assert_eq!(heads(&conn), [a1, b1]);
}

/// Admission is fair by owner: one ready task per owner, the owner with the
/// fewest tasks in progress first, ties to the oldest; unowned tasks share
/// one first-in-first-out queue. A claim by task takes that task only while
/// it is still ready.
#[test]
fn ready_heads_are_fair_by_owner_and_claims_take_that_task() {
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
    let heads = |conn: &rusqlite::Connection| -> Vec<i64> {
        db::ready_heads(conn)
            .unwrap()
            .iter()
            .map(|r| r.id)
            .collect()
    };
    // Nothing runs: oldest first, one per owner.
    assert_eq!(heads(&conn), [a1, b1, u1]);
    let first = &db::ready_heads(&conn).unwrap()[0];
    assert_eq!(first.owner.as_deref(), Some("bot:a"));
    assert_eq!(first.labels, ["x", "p"], "the task's labels, in order");
    // bot:a has one in progress: the others go first.
    let tx = conn.transaction().unwrap();
    let claimed = db::claim_in(&tx, &a, db::Pick::Task(a1), "n", None).unwrap();
    tx.commit().unwrap();
    assert!(matches!(claimed, Claim::Claimed(t) if t.id == a1));
    assert_eq!(heads(&conn), [b1, u1, a2]);
    // A task no longer ready is not claimed by id.
    let tx = conn.transaction().unwrap();
    let again = db::claim_in(&tx, &a, db::Pick::Task(a1), "n", None).unwrap();
    tx.commit().unwrap();
    assert!(matches!(again, Claim::None));
    // Unowned tasks queue first in first out.
    let tx = conn.transaction().unwrap();
    db::claim_in(&tx, &a, db::Pick::Task(u1), "n", None).unwrap();
    tx.commit().unwrap();
    assert_eq!(heads(&conn), [b1, a2, u2]);
}

/// v37 only adds two indexes (`events(kind, task_id)`, `bot_events(bot_id,
/// kind)`, task 3146): a v36 database gains them with its rows intact, a
/// database lowered to v36 upgrades again, and the board and goal queries
/// use them. `task_id` is in the events index because SQLite (no
/// `ANALYZE` stats) picks a plain `events(kind)` over `events_task` for a
/// per-task `task_id=? AND kind=?` lookup, which then reads every event of
/// that kind.
#[test]
fn migrates_v36_to_v37_kind_indexes_and_reopens_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v36.db");
    let mut c = db::open(&path).unwrap();
    let id = common::add_task(&mut c, &Actor::new("test"), &new_task()).unwrap();
    let indexes = |c: &rusqlite::Connection| -> Vec<String> {
        c.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%_kind'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(indexes(&c), ["events_kind", "bot_events_kind"]);
    c.execute_batch("DROP INDEX events_kind; DROP INDEX bot_events_kind; PRAGMA user_version=36;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(indexes(&c), ["events_kind", "bot_events_kind"]);
    assert_eq!(db::get_task(&c, id).unwrap().title, "t");
    c.pragma_update(None, "user_version", 36).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(indexes(&c).len(), 2);
    // A goal-link scan reads only `goal` events; a bot's rename and rotation
    // lookups read only that kind of its events (archive lookups use the
    // `bot_events_archive` index instead).
    let plan = |sql: &str| -> String {
        c.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("; ")
    };
    let p = plan("SELECT task_id FROM events WHERE kind='goal' AND to_value='g'");
    assert!(p.contains("events_kind"), "{p}");
    let p = plan("SELECT MAX(id) FROM bot_events WHERE bot_id=1 AND kind='renamed'");
    assert!(p.contains("bot_events_kind"), "{p}");
    // A per-task lookup of one kind seeks both columns.
    let p = plan(
        "SELECT to_value FROM events WHERE task_id=1 AND kind='goal' ORDER BY id DESC LIMIT 1",
    );
    assert!(
        p.contains("events_kind (kind=? AND task_id=?)") || p.contains("events_task"),
        "{p}"
    );
}

/// v38 only adds the node network columns (`node_samples.net_rx`,
/// `net_tx`) and `node_net_rollups`: a v37 database gains them with its
/// samples intact and a database lowered to v37 upgrades again. (A v37
/// binary's positional `node_rollups` insert fit until v53 keyed the
/// rollups by node: `migrates_v52_to_v53_...`.)
#[test]
fn migrates_v37_to_v38_node_network_and_reopens_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v37.db");
    let c = db::open(&path).unwrap();
    let cfg = axe::config::NodeMetrics::default();
    axe::node_metrics::record(&c, "n1", 1_800_000_000, Default::default(), &cfg).unwrap();
    c.execute_batch(
        "DROP TABLE node_net_rollups; ALTER TABLE node_samples DROP COLUMN net_rx;
         ALTER TABLE node_samples DROP COLUMN net_tx; PRAGMA user_version=37;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let cols = columns(&c, "node_samples");
    assert!(cols.contains(&"net_rx".to_string()) && cols.contains(&"net_tx".to_string()));
    assert!(tables(&c).contains(&"node_net_rollups".to_string()));
    assert_eq!(count(&c, "node_samples"), 1);
    let sample = axe::node_metrics::Sample {
        net_rx_bytes_per_second: Some(512.0),
        ..Default::default()
    };
    axe::node_metrics::record(&c, "n1", 1_800_000_015, sample, &cfg).unwrap();
    c.pragma_update(None, "user_version", 37).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let rx: f64 = c
        .query_row("SELECT rx_max FROM node_net_rollups", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rx, 512.0);
}

/// v39 only adds the IAM tables (`principals`, `tokens`, `iam_bindings`,
/// `iam_events`) and seeds the `owner` and `ops` principals: a v38
/// database gains them with its rows intact, a database lowered to v38
/// upgrades again without duplicating the seed, and its tokens stay.
#[test]
fn migrates_v38_to_v39_iam_and_reopens_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v38.db");
    let mut c = db::open(&path).unwrap();
    let t = common::add_task(
        &mut c,
        &Actor::new("human"),
        &NewTask {
            title: "keep me",
            ..new_task()
        },
    )
    .unwrap();
    c.execute_batch(
        "DROP TABLE principals; DROP TABLE tokens; DROP TABLE iam_bindings;
         DROP TABLE iam_events; PRAGMA user_version=38;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["principals", "tokens", "iam_bindings", "iam_events"] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    assert_eq!(db::get_task(&c, t).unwrap().title, "keep me");
    let bindings: Vec<(String, String)> = c
        .prepare("SELECT principal, grant_name FROM iam_bindings ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        bindings,
        [
            ("owner".to_string(), "roles/owner".to_string()),
            ("ops".to_string(), "roles/ops.login_minter".to_string())
        ]
    );
    let (_, secret) = axe::iam::mint(
        &c,
        &axe::iam::NewToken {
            principal: "owner".into(),
            kind: "api_key".into(),
            ..Default::default()
        },
        &axe::iam::By::system(),
        1_800_000_000,
    )
    .unwrap();
    c.pragma_update(None, "user_version", 38).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(count(&c, "iam_bindings"), 2);
    assert!(axe::iam::resolve(&c, &secret, 1_800_000_001)
        .unwrap()
        .is_some());
}

/// v41 only adds the `axe_chat` tables (`chats`, `chat_members`,
/// `chat_messages`) and the nullable `bot_wakes.chat_message_ref`: a real
/// v40 database gains them with its rows intact, and a v41 database lowered
/// to 40 upgrades again in place, its chats kept.
#[test]
fn migrates_v40_to_v41_axe_chat_and_reopens_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v40.db");
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(include_str!("fixtures/schema-v40.sql"))
            .unwrap();
        c.execute_batch(
            "PRAGMA user_version=40;
             INSERT INTO bots (id, name, agent, state, created_at, updated_at)
             VALUES (1,'cos','claude','active','2026-12-01T00:00:00Z','x');
             INSERT INTO bot_contexts (id, bot_id, context_key, channel, created_at)
             VALUES (1,1,'background','background','2026-12-01T00:00:00Z');
             INSERT INTO bot_wakes (bot_id, kind, key, body, due_at, created_at, actor, context_id)
             VALUES (1,'wake','w1','keep me','2026-12-10T00:00:00Z','2026-12-10T00:00:00Z',
               'human',1);",
        )
        .unwrap();
    }
    let mut c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["chats", "chat_members", "chat_messages"] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    let body: String = c
        .query_row(
            "SELECT body FROM bot_wakes WHERE key='w1' AND chat_message_ref IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(body, "keep me");
    let sink = axe::messaging::NoopSink;
    let chat = axe::messaging::create(
        &mut c,
        &sink,
        "owner",
        &axe::messaging::NewChat {
            title: None,
            with: vec!["cos".into()],
            bot_wake: None,
        },
        1_800_000_000,
    )
    .unwrap()
    .id;
    c.pragma_update(None, "user_version", 40).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(count(&c, "chats"), 1);
    assert_eq!(
        axe::messaging::get(&c, "owner", chat)
            .unwrap()
            .members
            .len(),
        2
    );
}

/// v42 adds `goals.owner` (store doc
/// harvis/docs/decisions/axe-principal-isolation.md §6 "Goal ownership"):
/// a real v41 goal's owner is the first bot linked to it (the earliest
/// join), else `human`. A v42 database lowered to 41 still opens with that
/// binary (its new goals get `human`), and upgrading again keeps every
/// owner.
#[test]
fn migrates_v41_to_v42_goal_owners_and_reopens_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v41.db");
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch(include_str!("fixtures/schema-v41.sql"))
            .unwrap();
        c.execute_batch(
            "PRAGMA user_version=41;
             INSERT INTO bots (id, name, agent, state, created_at, updated_at) VALUES
              (1,'cos','claude','active','2026-12-01T00:00:00Z','x'),
              (2,'ops','claude','active','2026-12-01T00:00:00Z','x');
             INSERT INTO goals (id, name, state, created_at, updated_at) VALUES
              (1,'grow','active','2026-12-01T00:00:00Z','x'),
              (2,'ship','proposed','2026-12-01T00:00:00Z','x'),
              (3,'t1415-rename-done','dropped','2026-12-01T00:00:00Z','x'),
              (4,'tie','active','2026-12-01T00:00:00Z','x');
             -- ops joined grow later than cos; ship has only ops; tie joined
             -- at the same time: the first linked row wins.
             INSERT INTO goal_bots (goal_id, bot_id, joined_at) VALUES
              (1,2,'2026-12-05T00:00:00Z'), (1,1,'2026-12-02T00:00:00Z'),
              (2,2,'2026-12-03T00:00:00Z'),
              (4,2,'2026-12-04T00:00:00Z'), (4,1,'2026-12-04T00:00:00Z');",
        )
        .unwrap();
    }
    let owners = |c: &rusqlite::Connection| -> Vec<(String, String)> {
        c.prepare("SELECT name, owner FROM goals ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let want = |rows: &[(&str, &str)]| -> Vec<(String, String)> {
        rows.iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    };
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let backfilled = want(&[
        ("grow", "bot:cos"),
        ("ship", "bot:ops"),
        ("t1415-rename-done", "human"),
        ("tie", "bot:ops"),
    ]);
    assert_eq!(owners(&c), backfilled);
    assert_eq!(axe::goal::get(&c, "grow").unwrap().owner, "bot:cos");
    // Lowered to 41: that binary's insert names no owner and still works.
    c.pragma_update(None, "user_version", 41).unwrap();
    c.execute(
        "INSERT INTO goals (name, state, intent, deadline, budget_cost_week,
           budget_attention_week, created_at, updated_at, labels)
         VALUES ('old-binary','proposed','',NULL,NULL,NULL,'x','x','[]')",
        [],
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let mut again = backfilled;
    again.push(("old-binary".into(), "human".into()));
    assert_eq!(owners(&c), again);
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

/// v43 only adds `bots.glossary` (default empty; retired with voice
/// correction, the column stays): a v42 database gains it with its bots
/// kept, and lowered to 42 it still takes a v42 binary's insert, which
/// names no glossary.
#[test]
fn v43_adds_the_bot_glossary_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let mut c = db::open(&path).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("human"),
        &axe::bot::NewBot {
            name: "cos".into(),
            agent: None,
            identity: "I".into(),
            conduct: "C".into(),
            notes: String::new(),
            heartbeat: None,
            nudge_after: None,
            labels: vec![],
        },
        1_800_000_000,
    )
    .unwrap();
    c.execute_batch("ALTER TABLE bots DROP COLUMN glossary; PRAGMA user_version=42;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let b = axe::bot::get(&c, "cos").unwrap();
    assert_eq!(b.identity, "I");
    let glossary = |c: &rusqlite::Connection, name: &str| -> String {
        c.query_row("SELECT glossary FROM bots WHERE name=?1", [name], |r| {
            r.get(0)
        })
        .unwrap()
    };
    assert_eq!(glossary(&c, "cos"), "");
    c.execute_batch(OLD_BOT_RUNTIMES).unwrap();
    c.pragma_update(None, "user_version", 42).unwrap();
    // Since v51 every insert names the node (`bots.node` has no default).
    c.execute(
        "INSERT INTO bots (name, agent, state, created_at, updated_at, node)
         VALUES ('old','claude','active','x','x','node:default')",
        [],
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(glossary(&c, "old"), "");
}

/// v44 only adds `services.api_token` (default off): a v43 database gains
/// it with its services kept and off, and lowered to 43 it still takes a
/// v43 binary's insert, which names no `api_token`.
#[test]
fn v44_adds_the_service_api_token_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    // Since v62 (`services.node` NOT NULL, one-way) a row names its node.
    let insert = |c: &rusqlite::Connection, name: &str| {
        c.execute(
            "INSERT INTO services (owner, name, command, restart, enabled, created_at, updated_at, node)
             VALUES ('human', ?1, 'sleep 1', 'never', 1, 'x', 'x', 'node:none')",
            [name],
        )
        .unwrap();
    };
    let c = db::open(&path).unwrap();
    insert(&c, "kept");
    c.execute_batch("ALTER TABLE services DROP COLUMN api_token; PRAGMA user_version=43;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(!axe::service::get(&c, "kept").unwrap().spec.api_token);
    c.pragma_update(None, "user_version", 43).unwrap();
    insert(&c, "old");
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(!axe::service::get(&c, "old").unwrap().spec.api_token);
}

/// v45 adds `bots.node`, backfilled to the node holding the dispatcher
/// lease (every bot ran there), and `tokens.node`. Lowered to 44 it still
/// takes a v44 binary's bot insert, which names no node (`node:default`).
#[test]
fn v45_binds_bots_to_the_lease_node_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "ALTER TABLE bots ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude';
         ALTER TABLE bots ADD COLUMN backup TEXT;
         INSERT INTO bots (name, state, created_at, updated_at, node)
          VALUES ('a','active','x','x','x'), ('b','active','x','x','x');
         INSERT INTO dispatcher VALUES ('n1', 'g', 0);
         DROP INDEX tokens_node; ALTER TABLE bots DROP COLUMN node;
         ALTER TABLE tokens DROP COLUMN node;
         PRAGMA user_version=44;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for b in ["a", "b"] {
        assert_eq!(
            axe::bot::get(&c, b).unwrap().node.as_deref(),
            Some("node:n1")
        );
    }
    assert!(columns(&c, "tokens").contains(&"node".to_string()));
    // A bot added with no node (as a v45-v50 binary did) goes to the
    // only node at v51 (`node_bind::migrate_place_bots`).
    c.execute_batch(OLD_BOT_RUNTIMES).unwrap();
    c.pragma_update(None, "user_version", 44).unwrap();
    c.execute(
        "INSERT INTO bots (name, agent, state, created_at, updated_at, node)
         VALUES ('old','claude','active','x','x','node:default')",
        [],
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::bot::get(&c, "old").unwrap().node.as_deref(),
        Some("node:n1")
    );
    assert_eq!(
        axe::bot::get(&c, "a").unwrap().node.as_deref(),
        Some("node:n1")
    );
    // A database with no lease (no node ever registered) binds to the
    // default, which the first node to register takes.
    let fresh = dir.path().join("f.db");
    let c = db::open(&fresh).unwrap();
    c.execute_batch(OLD_BOT_RUNTIMES).unwrap();
    c.execute_batch(
        "INSERT INTO bots (name, state, created_at, updated_at, node)
          VALUES ('a','active','x','x','x');
         ALTER TABLE bots DROP COLUMN node; PRAGMA user_version=44;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&fresh).unwrap();
    assert_eq!(
        axe::bot::get(&c, "a").unwrap().node.as_deref(),
        Some("node:default")
    );
}

/// v46 only adds `tunnels.visibility` (default `private`) and
/// `services.tunnel_public` (default off): a v45 database gains both with
/// its tunnels and services kept private, and lowered to 45 it still takes
/// a v45 binary's inserts, which name neither.
#[test]
fn v46_adds_tunnel_visibility_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    // Since v62 (`services.node` NOT NULL, one-way) a row names its node.
    let insert = |c: &rusqlite::Connection, name: &str| {
        c.execute(
            "INSERT INTO services (owner, name, command, restart, enabled, created_at, updated_at, node)
             VALUES ('human', ?1, 'sleep 1', 'never', 1, 'x', 'x', 'node:none')",
            [name],
        )
        .unwrap();
        c.execute(
            "INSERT INTO tunnels (id, name, owner, node, target, host_header, expires_at,
             created_by, created_at, state) VALUES (?1, NULL, 'bot:x', NULL,
             'http://127.0.0.1:1', 'target', '2099-01-01T00:00:00Z', 'h', 'x', 'open')",
            [name],
        )
        .unwrap();
    };
    let c = db::open(&path).unwrap();
    insert(&c, "kept");
    c.execute_batch(
        "ALTER TABLE services DROP COLUMN tunnel_public;
         ALTER TABLE tunnels DROP COLUMN visibility; PRAGMA user_version=45;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(!axe::service::get(&c, "kept").unwrap().spec.tunnel_public);
    assert_eq!(axe::tunnel::get(&c, "kept").unwrap().visibility, "private");
    c.pragma_update(None, "user_version", 45).unwrap();
    insert(&c, "old");
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(!axe::service::get(&c, "old").unwrap().spec.tunnel_public);
    assert_eq!(axe::tunnel::get(&c, "old").unwrap().visibility, "private");
    // Only the two visibilities are stored.
    let bad = c.execute("UPDATE tunnels SET visibility='open' WHERE id='old'", []);
    assert!(bad.is_err());
}

/// v47 (task 3319): the `dispatcher` lease table loses its `singleton=1`
/// key (one row per node, keyed by id; the current row is kept) and the
/// `nodes` table is seeded with every node the database knows: the lease
/// holder and each node a bot or key is bound to. A one-way rebuild: a
/// lowered `user_version` reopens without change.
#[test]
fn v47_keys_the_lease_by_node_and_seeds_nodes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE nodes;
         DROP TABLE dispatcher;
         CREATE TABLE dispatcher (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL,
          generation TEXT NOT NULL, expires INTEGER NOT NULL);
         INSERT INTO dispatcher VALUES(1, 'hlab', 'g1', 99);
         INSERT INTO bots(name, state, created_at, updated_at, node)
          VALUES('x','active','x','x','node:hlab'),
                ('y','active','x','x','node:other');
         PRAGMA user_version=46;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert_eq!(columns(&c, "dispatcher"), ["id", "generation", "expires"]);
    let lease: (String, String, i64) = c
        .query_row("SELECT id, generation, expires FROM dispatcher", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert_eq!(lease, ("hlab".into(), "g1".into(), 99));
    let names: Vec<String> = axe::node_bind::list(&c, true)
        .unwrap()
        .into_iter()
        .map(|n| {
            assert_eq!(n.state, "active");
            n.name
        })
        .collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(sorted, ["hlab", "other"]);
    let hlab = axe::node_bind::get(&c, "hlab").unwrap();
    assert_eq!(hlab.bots, ["x"]);
    // A second node holds its own lease beside the first.
    c.execute("INSERT INTO dispatcher VALUES('b', 'g2', 99)", [])
        .unwrap();
    c.pragma_update(None, "user_version", 46).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let n: i64 = c
        .query_row("SELECT COUNT(*) FROM dispatcher", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 2);
}

/// v48 only adds `chat_messages.client` (default empty): a v47 database
/// gains it with its messages kept (empty client), and lowered to 47 it
/// still takes a v47 binary's insert, which names none.
#[test]
fn v48_adds_the_chat_message_client_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let insert = |c: &rusqlite::Connection| {
        c.execute_batch(
            "INSERT OR IGNORE INTO chats (id, kind, created_by, created_at, updated_at)
              VALUES (1, 'direct', 'owner', 'x', 'x');
             INSERT INTO chat_messages (chat_id, sender, kind, text, at)
              VALUES (1, 'owner', 'text', 'hi', 'x');",
        )
        .unwrap();
    };
    let c = db::open(&path).unwrap();
    insert(&c);
    c.execute_batch("ALTER TABLE chat_messages DROP COLUMN client; PRAGMA user_version=47;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    c.pragma_update(None, "user_version", 47).unwrap();
    insert(&c);
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let clients: Vec<String> = c
        .prepare("SELECT client FROM chat_messages ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(clients, ["", ""]);
}

/// v49 only adds the nullable `rules.owner` (task 3422): a v48 database
/// gains it with every rule the owner's, and a v49 database lowered to 48
/// still takes a v48 binary's insert, which names none.
#[test]
fn v49_adds_rule_owners_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let insert = |c: &rusqlite::Connection| {
        c.execute_batch(
            "INSERT INTO rules (matcher, uses, priority, created_at)
              VALUES ('{\"label\":\"a\"}', '[{\"harness\":\"codex\"}]', 0, 'x');",
        )
        .unwrap();
    };
    let c = db::open(&path).unwrap();
    insert(&c);
    c.execute_batch("ALTER TABLE rules DROP COLUMN owner; PRAGMA user_version=48;")
        .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    c.pragma_update(None, "user_version", 48).unwrap();
    insert(&c);
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    let rules = axe::rule::list(&c).unwrap();
    assert_eq!(rules.len(), 2);
    assert!(rules.iter().all(|r| r.owner.is_none()), "{rules:?}");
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&db::open(&one).unwrap()), 64);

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
    assert_eq!(user_version(&c), 64);
    assert_eq!(node(&c, "a"), "node:n2");
}

/// v50 only adds the doc comment tables and `bot_wakes.client` (task 3489):
/// a v49 database gains them, and a v50 database lowered to 49 still takes
/// a v49 binary's wake insert, which names no client.
#[test]
fn v50_adds_doc_comments_and_wake_client_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "DROP TABLE doc_comment_replies; DROP TABLE doc_comments;
         ALTER TABLE bot_wakes DROP COLUMN client; PRAGMA user_version=49;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    for t in ["doc_comments", "doc_comment_replies"] {
        assert!(tables(&c).contains(&t.to_string()), "{t}");
    }
    assert!(columns(&c, "bot_wakes").contains(&"client".to_string()));
    c.pragma_update(None, "user_version", 49).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(columns(&c, "bot_wakes").contains(&"client".to_string()));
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
    assert_eq!(
        axe::node_bind::stt_model(&c, "n1").unwrap().as_deref(),
        Some("whisper-small")
    );
}

/// v57 (task 3819): `chat_messages.client_version` and
/// `bot_wakes.client_version`, each client's build version. A v56 database
/// keeps its messages (no version), a versioned post reads back, and
/// lowered to 56 it reopens with the version kept.
#[test]
fn migrates_v56_to_v57_client_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v56.db");
    let c = db::open(&path).unwrap();
    c.execute_batch(
        "ALTER TABLE chat_messages DROP COLUMN client_version;
         ALTER TABLE bot_wakes DROP COLUMN client_version;
         PRAGMA user_version=56;",
    )
    .unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
    assert!(columns(&c, "chat_messages").contains(&"client_version".to_string()));
    assert!(columns(&c, "bot_wakes").contains(&"client_version".to_string()));
    c.pragma_update(None, "user_version", 56).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
    assert!(columns(&c, "work_leases").contains(&"fence_token".to_string()));
    assert!(axe::lease::list(&c).unwrap().is_empty());
    let fence = axe::lease::offer(&c, axe::lease::TASK, "1", "n1", "g", 100, 10)
        .unwrap()
        .unwrap();
    assert_eq!(fence, 1);
    c.pragma_update(None, "user_version", 58).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
    assert_eq!(user_version(&c), 64);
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
