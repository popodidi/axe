//! `axe label rename`: every list, subscription, rule and routine naming the
//! label and its docs move at once; refusals; dry-run counts.
mod common;

use axe::db::{self, Actor, Fields, NewTask};
use axe::doc::{Body, Scope, Store};
use axe::label::{self, Request};
use common::Server;
use rusqlite::{params, Connection};
use serde_json::{json, Value};

const NOW: &str = "2026-01-01T00:00:00Z";

fn task(conn: &mut Connection, state: &str, labels: &[&str]) -> i64 {
    common::add_task_full(
        conn,
        &Actor::new("human"),
        &NewTask {
            agent: None,
            title: "t",
            detail: "",
            state,
        },
        &[],
        None,
        None,
        &Fields {
            node: None,
            owner: None,
            repos: None,
            labels: labels.iter().map(|l| l.to_string()).collect(),
            uses: None,
        },
    )
    .unwrap()
}

fn exec(conn: &Connection, sql: &str, p: impl rusqlite::Params) -> i64 {
    conn.execute(sql, p).unwrap();
    conn.last_insert_rowid()
}

/// A database with one of everything naming label `old`, plus rows of
/// label `keep` that must not move, and a doc store with `old/` docs.
fn fixture(dir: &std::path::Path) -> (Connection, Store, i64) {
    let mut c = db::open(&dir.join("axe.db")).unwrap();
    let t1 = task(&mut c, "pending", &["old", "x"]);
    task(&mut c, "done", &["old"]);
    // A task with the label later in its list: it moves in place.
    let other = task(&mut c, "pending", &["keep", "old"]);
    task(&mut c, "pending", &["keep", "x"]);
    exec(
        &c,
        "INSERT INTO runs (task_id, agent, mode, claim, started_at, ended_at, log_path)
         VALUES (?1, 'a', 'fresh', 'c', ?2, ?2, 'l')",
        params![t1, NOW],
    );
    let bot = exec(
        &c,
        "INSERT INTO bots (name, agent, state, created_at, updated_at, labels, node)
         VALUES ('b', 'a', 'active', ?1, ?1, '[\"old\"]','node:default')",
        [NOW],
    );
    exec(
        &c,
        "INSERT INTO bots (name, agent, state, created_at, updated_at, labels, node)
         VALUES ('k', 'a', 'active', ?1, ?1, '[\"keep\"]','node:default')",
        [NOW],
    );
    for p in ["old", "keep"] {
        exec(
            &c,
            "INSERT INTO subscriptions (principal, bot_id, target_kind, target_id, wake_events,
             ride_events, batch_seconds, created_at, updated_at)
             VALUES ('bot:b', ?1, 'label', ?2, '[]', '[]', 300, ?3, ?3)",
            params![bot, p, NOW],
        );
    }
    exec(
        &c,
        "INSERT INTO bot_feed (bot_id, event_id, source_kind, source_id, labels, task_id, event,
           title, mode, at)
         VALUES (?1, 1, 'task', ?2, '[\"old\"]', ?2, 'new', 't', 'ride', ?3)",
        params![bot, t1, NOW],
    );
    exec(
        &c,
        "INSERT INTO goals (name, state, created_at, updated_at, labels)
         VALUES ('g', 'active', ?1, ?1, '[\"old\",\"y\"]')",
        [NOW],
    );
    exec(
        &c,
        "INSERT INTO services (owner, name, command, restart, enabled, created_at, updated_at,
           labels, node)
         VALUES ('bot:b', 'feed', 'true', 'never', 1, ?1, ?1, '[\"old\"]', 'node:default')",
        [NOW],
    );
    let routine = json!({"name": "r", "cron": "0 9 * * *", "timezone": "UTC",
           "title": "t", "detail": "d", "labels": ["old", "y"]})
    .to_string();
    let r = exec(
        &c,
        "INSERT INTO routines (config, enabled, next_at, created_at, updated_at)
         VALUES (?1, 1, 0, ?2, ?2)",
        params![routine, NOW],
    );
    exec(
        &c,
        "INSERT INTO routine_occurrences (routine_id, identity, task_id, snapshot, created_at)
         VALUES (?1, 'i', ?2, ?3, ?4)",
        params![r, t1, routine, NOW],
    );
    exec(
        &c,
        "INSERT INTO rules (matcher, uses, created_at) VALUES (?1, '[]', ?2)",
        params![json!({"label": "old"}).to_string(), NOW],
    );
    exec(
        &c,
        "INSERT INTO rules (matcher, uses, created_at) VALUES (?1, '[]', ?2)",
        params![json!({"label": "keep"}).to_string(), NOW],
    );

    let store = Store::open(&Default::default(), &dir.join("axe.db")).unwrap();
    let doc = |s: &str| Body::Doc(s.to_string());
    for p in [
        "old/docs/index.md",
        "old/docs/ops/run.md",
        "older/x.md",
        "keep/y.md",
    ] {
        store.put(p, &doc(p), None, "human", "add").unwrap();
    }
    store
        .attach(
            "old/docs/index.md",
            &Scope::parse("label:old").unwrap(),
            true,
            "h",
        )
        .unwrap();
    store
        .attach("keep/y.md", &Scope::parse("label:old").unwrap(), true, "h")
        .unwrap();
    store
        .attach("old/docs", &Scope::parse("owner:bot:k").unwrap(), true, "h")
        .unwrap();
    store
        .attach("older/x.md", &Scope::parse("global").unwrap(), true, "h")
        .unwrap();
    (c, store, other)
}

fn req<'a>(from: &'a str, to: &'a str, dry_run: bool) -> Request<'a> {
    Request {
        from,
        to,
        why: "clearer",
        owner_ref: None,
        dry_run,
    }
}

fn n(c: &Connection, sql: &str) -> i64 {
    c.query_row(sql, [], |r| r.get(0)).unwrap()
}

/// Rows still naming `name`, over every column a rename moves.
fn left(c: &Connection, name: &str) -> i64 {
    let q = |sql: &str| -> i64 { c.query_row(sql, [name], |r| r.get(0)).unwrap() };
    let mut total = 0;
    for table in ["tasks", "bots", "goals", "services", "bot_feed"] {
        total += q(&format!(
            "SELECT COUNT(*) FROM {table} WHERE labels LIKE '%\"' || ?1 || '\"%'"
        ));
    }
    total
        + q("SELECT COUNT(*) FROM subscriptions WHERE target_kind='label' AND target_id=?1")
        + q("SELECT COUNT(*) FROM routines WHERE config LIKE '%\"' || ?1 || '\"%'")
        + q("SELECT COUNT(*) FROM routine_occurrences WHERE snapshot LIKE '%\"' || ?1 || '\"%'")
        + q("SELECT COUNT(*) FROM rules WHERE matcher LIKE '%\"' || ?1 || '\"%'")
}

#[test]
fn rename_moves_every_list_and_the_docs() {
    let dir = tempfile::tempdir().unwrap();
    let (mut c, store, other) = fixture(dir.path());
    let human = Actor::new("human");

    let plan = label::rename(&mut c, &human, &req("old", "new", true), Some(&store)).unwrap();
    assert!(plan.dry_run);
    let want: Value = json!({
        "tasks.labels": 3, "bots.labels": 1, "goals.labels": 1, "services.labels": 1,
        "bot_feed.labels": 1, "subscriptions": 1, "routines": 1,
        "routine_occurrences": 1, "rules": 1,
    });
    assert_eq!(serde_json::to_value(&plan.tables).unwrap(), want);
    let docs = plan.docs.clone().unwrap();
    assert_eq!(docs.docs, ["old/docs/index.md", "old/docs/ops/run.md"]);
    let moved: Vec<(String, String)> = docs
        .attachments
        .iter()
        .map(|a| (a.scope.clone(), a.path.clone()))
        .collect();
    assert_eq!(
        moved,
        [
            ("label:old".to_string(), "old/docs/index.md".to_string()),
            ("owner:bot:k".to_string(), "old/docs".to_string()),
        ]
    );
    assert_eq!(docs.label_attachments, 2);
    assert_eq!(docs.version, None);
    // The dry run changed nothing.
    assert_eq!(left(&c, "old"), 11);
    assert_eq!(left(&c, "new"), 0);
    assert!(store.version("old/docs/index.md").unwrap().is_some());

    let done = label::rename(&mut c, &human, &req("old", "new", false), Some(&store)).unwrap();
    assert!(!done.dry_run);
    assert_eq!(done.tables, plan.tables, "dry-run counts match the rename");
    assert_eq!(left(&c, "old"), 0);
    assert_eq!(left(&c, "new"), 11);
    // Other labels stay; the label moves in place in each list.
    assert_eq!(left(&c, "keep"), 5);
    assert_eq!(db::get_task(&c, other).unwrap().labels, ["keep", "new"]);
    assert_eq!(db::get_task(&c, 1).unwrap().labels, ["new", "x"]);
    assert_eq!(axe::bot::get(&c, "b").unwrap().labels, ["new"]);
    assert_eq!(axe::goal::get(&c, "g").unwrap().labels, ["new", "y"]);
    assert_eq!(axe::service::get(&c, "feed").unwrap().labels, ["new"]);
    let e = db::events(&c, 1).unwrap().pop().unwrap();
    assert_eq!(
        (
            e.kind.as_str(),
            e.from_value.as_deref(),
            e.to_value.as_deref()
        ),
        ("labels", Some("old,x"), Some("new,x"))
    );
    assert_eq!(
        n(&c, "SELECT COUNT(*) FROM bot_events WHERE kind='labels'"),
        1
    );
    assert_eq!(
        n(&c, "SELECT COUNT(*) FROM goal_events WHERE kind='labels'"),
        1
    );
    assert_eq!(
        n(
            &c,
            "SELECT COUNT(*) FROM routine_events WHERE kind='label-renamed'"
        ),
        1
    );
    assert_eq!(
        n(
            &c,
            "SELECT COUNT(*) FROM rule_events WHERE kind='label-renamed'"
        ),
        1
    );

    // Docs: moved with their content; history stays at the old path.
    let docs = done.docs.unwrap();
    assert!(docs.version.is_some());
    assert!(store.version("old/docs/index.md").unwrap().is_none());
    let got = store.get("new/docs/ops/run.md", None).unwrap();
    assert!(
        format!("{got:?}").contains("old/docs/ops/run.md"),
        "{got:?}"
    );
    assert!(store.version("older/x.md").unwrap().is_some());
    let att = |s: &str| -> Vec<String> {
        store
            .attachments(Some(&Scope::parse(s).unwrap()))
            .unwrap()
            .into_iter()
            .map(|a| {
                assert!(a.exists, "{a:?}");
                a.path
            })
            .collect()
    };
    assert!(att("label:old").is_empty());
    assert_eq!(att("label:new"), ["keep/y.md", "new/docs/index.md"]);
    assert_eq!(att("owner:bot:k"), ["new/docs"]);
    assert_eq!(att("global"), ["older/x.md"]);
}

#[test]
fn rename_refusals_change_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (mut c, store, _) = fixture(dir.path());
    let human = Actor::new("human");
    let mut err = |r: Request, actor: &Actor| -> String {
        format!(
            "{:#}",
            label::rename(&mut c, actor, &r, Some(&store)).unwrap_err()
        )
    };
    // NEW in use as a label or a doc folder.
    assert!(err(req("old", "keep", false), &human).contains("label keep is already in use"));
    assert!(err(req("old", "x", false), &human).contains("label x is already in use"));
    assert!(err(req("old", "older", false), &human).contains("docs under older/ already exist"));
    assert!(err(req("old", "old", false), &human).contains("already has that name"));
    assert!(err(req("nope", "new", false), &human).contains("label nope not found"));
    assert!(err(req("old", "bad name", false), &human).contains("invalid label"));
    assert!(err(req("old", "new", false), &Actor::new("bot:b")).contains("--owner-ref"));
    let mut no_why = req("old", "new", false);
    no_why.why = " ";
    assert!(err(no_why, &human).contains("--why"));
    drop(err);

    // A task in progress, then a live bot run.
    let t = task(&mut c, "pending", &["old"]);
    c.execute("UPDATE tasks SET state='in_progress' WHERE id=?1", [t])
        .unwrap();
    let e = label::rename(&mut c, &human, &req("old", "new", true), Some(&store)).unwrap_err();
    assert!(format!("{e:#}").contains("1 task(s) in progress"), "{e:#}");
    c.execute("UPDATE tasks SET state='pending' WHERE id=?1", [t])
        .unwrap();
    exec(
        &c,
        "INSERT INTO bot_runs (bot_id, agent, mode, claim, dispatcher, generation, started_at)
         VALUES ((SELECT id FROM bots WHERE name='b'), 'a', 'fresh', 'c', 'd', 'g', ?1)",
        [NOW],
    );
    let e = label::rename(&mut c, &human, &req("old", "new", false), Some(&store)).unwrap_err();
    assert!(format!("{e:#}").contains("1 live run(s)"), "{e:#}");

    assert_eq!(left(&c, "new"), 0);
    assert!(store.version("old/docs/index.md").unwrap().is_some());
    assert!(store.version("new/docs/index.md").unwrap().is_none());
}

/// The CLI and route: dry run, then the rename, as the owner. `axe project
/// rename` is gone.
#[test]
fn cli_dry_run_then_rename() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "old",
        "--title",
        "a",
    ]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "old,x",
        "--title",
        "b",
    ]);
    let note = dir.path().join("n.md");
    std::fs::write(&note, "hi\n").unwrap();
    srv.ok(&["doc", "set", "old/docs/n.md", note.to_str().unwrap()]);
    srv.ok(&["doc", "attach", "old/docs/n.md", "label:old"]);

    let rename = |extra: &[&str]| {
        let mut a = vec!["label", "rename", "old", "new", "--why", "clearer"];
        a.extend_from_slice(extra);
        srv.ok(&a)
    };
    let plan: Value = serde_json::from_str(&rename(&["--dry-run", "--json"])).unwrap();
    let r = &plan["renamed"];
    assert_eq!(r["dry_run"], true);
    assert_eq!(r["tables"], json!({"tasks.labels": 2}));
    assert_eq!(r["docs"]["docs"], json!(["old/docs/n.md"]));
    assert_eq!(r["docs"]["label_attachments"], 1);
    assert!(
        srv.ok(&["task", "list", "--label", "new"]).lines().count() <= 1,
        "nothing moved yet"
    );

    let out = rename(&[]);
    assert!(out.contains("label old renamed to new"), "{out}");
    assert!(out.contains("tasks.labels           2"), "{out}");
    let listed = srv.ok(&["task", "list", "--label", "new"]);
    assert_eq!(listed.lines().count(), 3, "{listed}");
    assert_eq!(srv.ok(&["doc", "show", "new/docs/n.md"]), "hi\n");
    assert!(srv
        .ok(&["doc", "list", "--scope", "label:new"])
        .contains("new/docs/n.md"));

    // Again: the old label is gone, the new one is in use.
    let out = srv.run(&["label", "rename", "new", "x", "--why", "w"]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("already in use"), "{err}");
    let out = srv.run(&["label", "rename", "old", "z", "--why", "w"]);
    assert!(!out.status.success());
    assert!(!srv
        .run(&["project", "rename", "new", "z", "--why", "w"])
        .status
        .success());
}
