//! Every task has an owner (task 3143): the server defaults it from the
//! creator, refuses to clear it, and the v36 upgrade backfills tasks stored
//! without one.
mod common;

use axe::db::{self, Actor, Changes, NewTask};
use axe::routine::{self, Template};
use common::Server;
use serde_json::{json, Value};

fn task(title: &str) -> NewTask<'_> {
    NewTask {
        agent: None,
        title,
        detail: "",
        state: "pending",
    }
}

fn actor(name: &str, session: Option<&str>) -> Actor {
    Actor {
        name: name.into(),
        session: session.map(Into::into),
    }
}

fn owner(c: &rusqlite::Connection, id: i64) -> Option<String> {
    db::get_task(c, id).unwrap().owner
}

fn template(owner: Option<&str>) -> Template {
    let mut t = json!({"name": "r", "cron": "0 0 1 1 *", "title": "r", "detail": "d"});
    if let Some(o) = owner {
        t["owner"] = json!(o);
    }
    serde_json::from_value(t).unwrap()
}

#[test]
fn a_task_without_an_owner_gets_its_creator() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    let add = |c: &mut rusqlite::Connection, a: &Actor| db::add_task(c, a, &task("t")).unwrap();

    // A person, a bot, and actors that are not a person.
    let human = add(&mut c, &actor("human", None));
    assert_eq!(owner(&c, human).as_deref(), Some("human"));
    let alice = add(&mut c, &actor("alice", None));
    assert_eq!(owner(&c, alice).as_deref(), Some("alice"));
    let bot = add(&mut c, &actor("bot:ops", Some("b1")));
    assert_eq!(owner(&c, bot).as_deref(), Some("bot:ops"));
    for name in ["scheduler", "pre-check", "service:web", "ops", "builder"] {
        let id = add(&mut c, &actor(name, None));
        assert_eq!(owner(&c, id).as_deref(), Some("human"), "{name}");
    }

    // A task session: the owner of the task its session runs, matched by
    // session id or by claim.
    let parent = db::add_task_full(
        &mut c,
        &actor("human", None),
        &task("parent"),
        &[],
        None,
        None,
        &db::Fields {
            owner: Some("bot:tn".into()),
            ..Default::default()
        },
    )
    .unwrap();
    db::insert_run(
        &c,
        &db::NewRun {
            task_id: parent,
            agent: "claude",
            mode: "fresh",
            session_id: Some("sess-1"),
            claim: "dispatch:abc",
            log_path: "/dev/null",
        },
    )
    .unwrap();
    for s in ["sess-1", "dispatch:abc"] {
        let id = add(&mut c, &actor("agent", Some(s)));
        assert_eq!(owner(&c, id).as_deref(), Some("bot:tn"), "{s}");
    }
    // An unknown session or none: not a person, so `human`.
    let lost = add(&mut c, &actor("agent", Some("other")));
    assert_eq!(owner(&c, lost).as_deref(), Some("human"));
    let bare = add(&mut c, &actor("agent", None));
    assert_eq!(owner(&c, bare).as_deref(), Some("human"));

    // The default is an `owner` event, as a given owner is.
    let ev = db::events(&c, bot).unwrap();
    assert_eq!(
        ev.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
        ["created", "owner"]
    );
    assert_eq!(ev[1].to_value.as_deref(), Some("bot:ops"));

    // A given owner wins over the default.
    let given = db::add_task_full(
        &mut c,
        &actor("bot:ops", None),
        &task("given"),
        &[],
        None,
        None,
        &db::Fields {
            owner: Some("bot:other".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(owner(&c, given).as_deref(), Some("bot:other"));
}

#[test]
fn a_routine_task_takes_the_routine_owner_else_its_creator() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    let owned = routine::save(
        &mut c,
        &actor("human", None),
        None,
        &template(Some("bot:tn")),
        0,
    )
    .unwrap();
    let unowned = routine::save(
        &mut c,
        &actor("bot:cos", Some("s")),
        None,
        &template(None),
        0,
    )
    .unwrap();
    // Fired by the scheduler or by another bot: the routine decides.
    for (r, by, want) in [
        (owned, "scheduler", "bot:tn"),
        (owned, "bot:x", "bot:tn"),
        (unowned, "scheduler", "bot:cos"),
        (unowned, "human", "bot:cos"),
    ] {
        let id = routine::trigger(&mut c, &actor(by, None), r, &format!("{by}-{r}")).unwrap();
        assert_eq!(owner(&c, id).as_deref(), Some(want), "routine {r} by {by}");
    }
}

#[test]
fn a_task_owner_cannot_be_cleared() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    let h = actor("human", None);
    let id = db::add_task(&mut c, &h, &task("t")).unwrap();
    for o in ["none", ""] {
        let err = db::set_task(
            &mut c,
            &h,
            id,
            &Changes {
                owner: Some(o.into()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("owner is required"), "{err:#}");
        assert_eq!(owner(&c, id).as_deref(), Some("human"));
    }
    // Changing it still works.
    db::set_task(
        &mut c,
        &h,
        id,
        &Changes {
            owner: Some("bot:ops".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(owner(&c, id).as_deref(), Some("bot:ops"));
}

/// A v35 database with tasks stored without an owner, as servers before
/// task 3143 left them: the upgrade gives each the owner its `created`
/// event implies.
#[test]
fn upgrading_backfills_tasks_without_an_owner() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.db");
    let mut c = db::open(&path).unwrap();
    let owned_routine = routine::save(
        &mut c,
        &actor("human", None),
        None,
        &template(Some("bot:tn")),
        0,
    )
    .unwrap();
    let bot_routine =
        routine::save(&mut c, &actor("bot:cos", None), None, &template(None), 0).unwrap();
    let parent = db::add_task(&mut c, &actor("bot:axe", None), &task("parent")).unwrap();
    db::insert_run(
        &c,
        &db::NewRun {
            task_id: parent,
            agent: "claude",
            mode: "fresh",
            session_id: Some("sess-p"),
            claim: "dispatch:p",
            log_path: "/dev/null",
        },
    )
    .unwrap();
    // Rows as an older server wrote them: no owner, a `created` event only.
    let old = |c: &rusqlite::Connection, actor: &str, session: Option<&str>, body: &str| -> i64 {
        c.execute(
            "INSERT INTO tasks (title, detail, state, created_at, updated_at, owner, labels)
             VALUES ('old', '', 'done', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', NULL, '[]')",
            [],
        )
        .unwrap();
        let id = c.last_insert_rowid();
        c.execute(
            "INSERT INTO events (task_id, at, actor, session, kind, to_value, body)
             VALUES (?1, '2026-11-01T00:00:00Z', ?2, ?3, 'created', 'old', ?4)",
            rusqlite::params![id, actor, session, body],
        )
        .unwrap();
        id
    };
    let cases = [
        (
            old(
                &c,
                "scheduler",
                None,
                &format!("state=pending routine={owned_routine} occurrence=scheduled:1"),
            ),
            "bot:tn",
        ),
        (
            old(
                &c,
                "scheduler",
                None,
                &format!("state=pending routine={bot_routine} occurrence=scheduled:1"),
            ),
            "bot:cos",
        ),
        (
            old(
                &c,
                "scheduler",
                None,
                "state=pending routine=999 occurrence=x",
            ),
            "human",
        ),
        (old(&c, "bot:tt", Some("b"), "state=pending"), "bot:tt"),
        (old(&c, "human", None, "state=pending"), "human"),
        (old(&c, "ops", None, "state=pending"), "human"),
        (old(&c, "agent", Some("sess-p"), "state=pending"), "bot:axe"),
        (old(&c, "agent", Some("gone"), "state=pending"), "human"),
        (old(&c, "agent", None, "state=pending"), "human"),
    ];
    // A task created by the session of a task that itself had no owner
    // takes that task's backfilled owner (id order).
    let unowned_parent = old(&c, "bot:chain", None, "state=pending");
    db::insert_run(
        &c,
        &db::NewRun {
            task_id: unowned_parent,
            agent: "claude",
            mode: "fresh",
            session_id: Some("sess-chain"),
            claim: "dispatch:chain",
            log_path: "/dev/null",
        },
    )
    .unwrap();
    let child = old(&c, "agent", Some("dispatch:chain"), "state=pending");
    // No `created` event at all.
    c.execute(
        "INSERT INTO tasks (title, detail, state, created_at, updated_at, owner, labels)
         VALUES ('bare', '', 'done', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '', '[]')",
        [],
    )
    .unwrap();
    let bare = c.last_insert_rowid();
    let events_before: i64 = c
        .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
        .unwrap();
    c.pragma_update(None, "user_version", 35).unwrap();
    drop(c);

    let c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 47);
    for (id, want) in cases {
        assert_eq!(owner(&c, id).as_deref(), Some(want), "task {id}");
    }
    assert_eq!(owner(&c, unowned_parent).as_deref(), Some("bot:chain"));
    assert_eq!(owner(&c, child).as_deref(), Some("bot:chain"));
    assert_eq!(owner(&c, bare).as_deref(), Some("human"));
    let none: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM tasks WHERE owner IS NULL OR owner = ''",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(none, 0);
    // One `owner` event by `migrate` per backfilled task.
    let backfilled = cases.len() as i64 + 3;
    let (events_after, by_migrate): (i64, i64) = c
        .query_row(
            "SELECT COUNT(*), SUM(actor = 'migrate' AND kind = 'owner') FROM events",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        (events_after - events_before, by_migrate),
        (backfilled, backfilled)
    );
    let ev = db::events(&c, child).unwrap();
    assert_eq!(ev.last().unwrap().actor, "migrate");
    assert_eq!(ev.last().unwrap().to_value.as_deref(), Some("bot:chain"));
    drop(c);

    // Idempotent: lowered to 35 again, nothing changes.
    let c = rusqlite::Connection::open(&path).unwrap();
    c.pragma_update(None, "user_version", 35).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    let again: i64 = c
        .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))
        .unwrap();
    assert_eq!(again, events_after);
}

/// Through the server, as a released CLI without the default sends it: no
/// `owner` in the body.
#[test]
fn the_server_defaults_the_owner_and_refuses_to_clear_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    // A bot writes with its own key: no credential takes a self-declared actor.
    let post = |body: Value| -> Value {
        let bearer = match body["actor"].as_str() {
            Some(a) if a.starts_with("bot:") => common::key_for(&srv.db, a),
            _ => srv.token().unwrap(),
        };
        ureq::post(&format!("{}/api/tasks", srv.url))
            .set("Authorization", &format!("Bearer {bearer}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    };
    let bot = post(json!({"title": "b", "actor": "bot:ops", "session": "s1"}));
    assert_eq!(bot["task"]["owner"], "bot:ops");
    let human = post(json!({"title": "h", "actor": "human"}));
    assert_eq!(human["task"]["owner"], "human");
    let anon = post(json!({"title": "a"}));
    assert_eq!(anon["task"]["owner"], "human");

    // The CLI: the default, and no way to clear it.
    let id = srv.ok(&["task", "add", "--title", "cli"]);
    let id = id.trim();
    let shown: Value = serde_json::from_str(&srv.ok(&["task", "show", id, "--json"])).unwrap();
    assert_eq!(shown["owner"], "human");
    let out = srv.run(&["task", "set", id, "--owner", "none"]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("owner is required"),
        "{out:?}"
    );
    let out = srv
        .cli_as("bot:cos", &["task", "add", "--title", "from bot"])
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let shown: Value = serde_json::from_str(&srv.ok(&[
        "task",
        "show",
        String::from_utf8(out.stdout).unwrap().trim(),
        "--json",
    ]))
    .unwrap();
    assert_eq!(shown["owner"], "bot:cos");

    // An old CLI's `task set --owner none` reaches the server: refused.
    let mut r = ureq::request("PATCH", &format!("{}/api/tasks/{id}", srv.url));
    if let Some(t) = srv.token() {
        r = r.set("Authorization", &format!("Bearer {t}"));
    }
    let err = r
        .send_json(json!({"owner": "none", "actor": "human"}))
        .unwrap_err();
    match err {
        ureq::Error::Status(code, resp) => {
            assert_eq!(code, 400);
            assert!(resp.into_string().unwrap().contains("owner is required"));
        }
        e => panic!("{e}"),
    }
}
