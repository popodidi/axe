//! Every task has an owner (task 3143), an active bot (task 3390): the
//! caller's own bot by default, required from anyone else, never cleared;
//! the v36 upgrade still backfills tasks stored without one from history.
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

/// `db::add_task_full` with owner `owner`.
fn add_owned(
    c: &mut rusqlite::Connection,
    a: &Actor,
    title: &str,
    owner: Option<&str>,
) -> anyhow::Result<i64> {
    db::add_task_full(
        c,
        a,
        &task(title),
        &[],
        None,
        None,
        &db::Fields {
            owner: owner.map(Into::into),
            ..Default::default()
        },
    )
}

const MISSING: &str =
    "missing required --owner bot:<name>: non-bot callers must name an owning bot";

#[test]
fn a_task_without_an_owner_gets_its_callers_bot_and_nobody_else_guesses() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    let add = |c: &mut rusqlite::Connection, a: &Actor| db::add_task(c, a, &task("t"));

    // No bot yet: how to make the first one.
    let err = add(&mut c, &actor("human", None)).unwrap_err();
    assert_eq!(
        format!("{err:#}"),
        format!("{MISSING}; no bots exist yet; create one first with 'axe bot add cos'")
    );
    common::ensure_bot(&mut c, "ops");
    common::ensure_bot(&mut c, "tn");
    // A bot owns what it makes.
    let bot = add(&mut c, &actor("bot:ops", Some("b1"))).unwrap();
    assert_eq!(owner(&c, bot).as_deref(), Some("bot:ops"));
    // A person, a shell and the node's own actors have no bot: refused.
    for name in [
        "human",
        "alice",
        "scheduler",
        "pre-check",
        "service:web",
        "ops",
    ] {
        let err = add(&mut c, &actor(name, None)).unwrap_err();
        assert_eq!(
            format!("{err:#}"),
            format!("{MISSING}; active bots: ops, tn"),
            "{name}"
        );
    }

    // A task session: the bot that owns the task its session runs, matched
    // by session id or by claim.
    let parent = add_owned(&mut c, &actor("human", None), "parent", Some("bot:tn")).unwrap();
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
        let id = add(&mut c, &actor("agent", Some(s))).unwrap();
        assert_eq!(owner(&c, id).as_deref(), Some("bot:tn"), "{s}");
    }
    // An unknown session or none: no bot, refused.
    assert!(add(&mut c, &actor("agent", Some("other"))).is_err());
    assert!(add(&mut c, &actor("agent", None)).is_err());

    // The owner is an `owner` event, given or not.
    let ev = db::events(&c, bot).unwrap();
    assert_eq!(
        ev.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
        ["created", "owner"]
    );
    assert_eq!(ev[1].to_value.as_deref(), Some("bot:ops"));

    // A given owner wins over the caller's bot.
    let given = add_owned(&mut c, &actor("bot:ops", None), "given", Some("bot:tn")).unwrap();
    assert_eq!(owner(&c, given).as_deref(), Some("bot:tn"));
}

#[test]
fn a_work_owner_is_an_active_bot_and_nothing_is_coerced() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    common::ensure_bot(&mut c, "cos");
    common::ensure_bot(&mut c, "old");
    axe::bot_archive::archive(&mut c, &actor("human", None), "old", None, None).unwrap();
    let h = actor("human", None);
    for o in ["human", "none", "cos", "", "task:1"] {
        let err = add_owned(&mut c, &h, "t", Some(o)).unwrap_err();
        assert_eq!(
            format!("{err:#}"),
            format!("invalid owner {o:?}: work must be owned by an active bot in the form bot:<name> (e.g. bot:cos); \"human\" and \"none\" are not valid work owners")
        );
    }
    for o in ["bot:typo", "bot:old", "bot:"] {
        let err = add_owned(&mut c, &h, "t", Some(o)).unwrap_err();
        assert_eq!(
            format!("{err:#}"),
            format!("owner {o:?} not found (or archived); active bots: cos")
        );
    }
    // An archived bot's own runs make nothing either.
    assert!(db::add_task(&mut c, &actor("bot:old", None), &task("t")).is_err());
    assert!(add_owned(&mut c, &h, "t", Some("bot:cos")).is_ok());
}

#[test]
fn a_routine_task_takes_the_routine_owner() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    common::ensure_bot(&mut c, "tn");
    common::ensure_bot(&mut c, "cos");
    let owned = routine::save(
        &mut c,
        &actor("human", None),
        None,
        &template(Some("bot:tn")),
        0,
    )
    .unwrap();
    // Saved by a bot with no owner: the bot's, stored on the template.
    let by_bot = routine::save(
        &mut c,
        &actor("bot:cos", Some("s")),
        None,
        &template(None),
        0,
    )
    .unwrap();
    assert_eq!(
        routine::get(&c, by_bot).unwrap().template.owner.as_deref(),
        Some("bot:cos")
    );
    // From a shell, the owner is required.
    let err = routine::save(&mut c, &actor("human", None), None, &template(None), 0).unwrap_err();
    assert!(format!("{err:#}").starts_with(MISSING), "{err:#}");
    let err = routine::save(
        &mut c,
        &actor("human", None),
        None,
        &template(Some("human")),
        0,
    )
    .unwrap_err();
    assert!(
        format!("{err:#}").starts_with("invalid owner \"human\""),
        "{err:#}"
    );
    // Replaced without an owner, it keeps its own.
    routine::save(
        &mut c,
        &actor("human", None),
        Some(owned),
        &template(None),
        0,
    )
    .unwrap();
    assert_eq!(
        routine::get(&c, owned).unwrap().template.owner.as_deref(),
        Some("bot:tn")
    );
    // Fired by the scheduler or by another bot: the routine decides.
    for (r, by, want) in [
        (owned, "scheduler", "bot:tn"),
        (owned, "bot:x", "bot:tn"),
        (by_bot, "scheduler", "bot:cos"),
        (by_bot, "human", "bot:cos"),
    ] {
        let id = routine::trigger(&mut c, &actor(by, None), r, &format!("{by}-{r}")).unwrap();
        assert_eq!(owner(&c, id).as_deref(), Some(want), "routine {r} by {by}");
    }
}

#[test]
fn a_task_owner_cannot_be_cleared() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    common::ensure_bot(&mut c, "ops");
    common::ensure_bot(&mut c, "tn");
    let h = actor("human", None);
    let id = add_owned(&mut c, &h, "t", Some("bot:tn")).unwrap();
    for o in ["none", "", "human"] {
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
        assert!(err.to_string().contains("invalid owner"), "{err:#}");
        assert_eq!(owner(&c, id).as_deref(), Some("bot:tn"));
    }
    // Changing it to another active bot still works.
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
    for b in ["tn", "cos", "axe"] {
        common::ensure_bot(&mut c, b);
    }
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
    assert_eq!(v, 48);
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

/// Through the server API: a bot's own key owns what it makes; anyone else
/// names an active bot, and an owner cannot be cleared.
#[test]
fn the_server_asserts_the_owner_and_refuses_to_clear_it() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    common::seed_bot(&srv.db, "ops");
    common::seed_bot(&srv.db, "cos");
    // A bot writes with its own key: no credential takes a self-declared actor.
    let post = |body: Value| -> (u16, String) {
        let bearer = match body["actor"].as_str() {
            Some(a) if a.starts_with("bot:") => common::key_for(&srv.db, a),
            _ => srv.token().unwrap(),
        };
        match ureq::post(&format!("{}/api/tasks", srv.url))
            .set("Authorization", &format!("Bearer {bearer}"))
            .send_json(body)
        {
            Ok(r) => (r.status(), r.into_string().unwrap()),
            Err(ureq::Error::Status(code, r)) => (code, r.into_string().unwrap()),
            Err(e) => panic!("{e}"),
        }
    };
    let (code, bot) = post(json!({"title": "b", "actor": "bot:ops", "session": "s1"}));
    assert_eq!(code, 201, "{bot}");
    let bot: Value = serde_json::from_str(&bot).unwrap();
    assert_eq!(bot["task"]["owner"], "bot:ops");
    for body in [
        json!({"title": "h", "actor": "human"}),
        json!({"title": "a"}),
    ] {
        let (code, text) = post(body);
        assert_eq!(code, 400, "{text}");
        assert!(
            text.contains("missing required --owner bot:<name>"),
            "{text}"
        );
        assert!(text.contains("active bots: ops, cos"), "{text}");
    }
    let (code, text) = post(json!({"title": "h", "owner": "human"}));
    assert_eq!(code, 400, "{text}");
    let err: Value = serde_json::from_str(&text).unwrap();
    assert!(
        err["error"]
            .as_str()
            .unwrap()
            .starts_with("invalid owner \"human\": work must be owned by an active bot"),
        "{text}"
    );

    // The CLI: --owner from a shell, and no way to clear it.
    let out = srv
        .cli_strict(&["task", "add", "--title", "cli"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let id = srv.ok(&["task", "add", "--title", "cli", "--owner", "bot:ops"]);
    let id = id.trim();
    let shown: Value = serde_json::from_str(&srv.ok(&["task", "show", id, "--json"])).unwrap();
    assert_eq!(shown["owner"], "bot:ops");
    let out = srv.run(&["task", "set", id, "--owner", "none"]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("invalid owner \"none\""),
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
}
