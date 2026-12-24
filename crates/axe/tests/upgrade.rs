//! Upgrades: real databases of the oldest schema this build opens (v50), of
//! v0.15 (v58) and of v0.16 (v64), written by those releases
//! (`fixtures/upgrade-v*.sql`), reach the current schema when `axe server`
//! starts on them. No row or value is lost, and tasks, bots, goals, routines,
//! services, subscriptions, the board and the cost view work through the CLI
//! and the API. An older schema is refused and its file left as it was.
mod common;

use std::collections::BTreeMap;
use std::path::Path;

use common::Server;
use rusqlite::types::Value as Sql;
use rusqlite::Connection;
use serde_json::{json, Value};

const DUMPS: [(i64, &str); 3] = [
    (50, include_str!("fixtures/upgrade-v50.sql")),
    (58, include_str!("fixtures/upgrade-v58.sql")),
    (64, include_str!("fixtures/upgrade-v64.sql")),
];

/// Writes `dump` to `path` and returns the open database.
fn restore(path: &Path, dump: &str) -> Connection {
    let c = Connection::open(path).unwrap();
    c.pragma_update(None, "foreign_keys", "OFF").unwrap();
    c.execute_batch(&format!("BEGIN; {dump} COMMIT;")).unwrap();
    c
}

fn user_version(c: &Connection) -> i64 {
    c.query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

fn columns(c: &Connection, table: &str) -> Vec<String> {
    c.prepare("SELECT name FROM pragma_table_info(?1)")
        .unwrap()
        .query_map([table], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

/// Every table's columns.
fn tables(c: &Connection) -> BTreeMap<String, Vec<String>> {
    c.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|t: rusqlite::Result<String>| t.map(|t| (t.clone(), columns(c, &t))).unwrap())
        .collect()
}

fn rows(c: &Connection, table: &str, cols: &[String]) -> Vec<Vec<Sql>> {
    c.prepare(&format!(
        "SELECT {} FROM {table} ORDER BY rowid",
        cols.join(", ")
    ))
    .unwrap()
    .query_map([], |r| (0..cols.len()).map(|i| r.get(i)).collect())
    .unwrap()
    .collect::<rusqlite::Result<_>>()
    .unwrap()
}

/// Every index, table column and column type, whatever their order.
fn shape(c: &Connection) -> Vec<String> {
    let mut out: Vec<String> = c
        .prepare(
            "SELECT 'index ' || sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL
             UNION ALL
             SELECT m.name || '.' || t.name || ' ' || t.type || ' ' || t.\"notnull\" || ' '
               || COALESCE(t.dflt_value, '-') || ' ' || t.pk
             FROM sqlite_master m, pragma_table_info(m.name) t
             WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    out.sort();
    out
}

#[test]
fn every_supported_schema_reaches_the_current_one_with_its_data() {
    let dir = tempfile::tempdir().unwrap();
    let fresh = axe::db::open(&dir.path().join("fresh.db")).unwrap();
    for (from, dump) in DUMPS {
        let path = dir.path().join(format!("v{from}.db"));
        let old = restore(&path, dump);
        assert_eq!(user_version(&old), from);
        let before: Vec<(String, Vec<String>, Vec<Vec<Sql>>)> = tables(&old)
            .into_iter()
            .map(|(t, cols)| {
                let r = rows(&old, &t, &cols);
                (t, cols, r)
            })
            .collect();
        drop(old);

        let c = axe::db::open(&path).unwrap();
        assert_eq!(user_version(&c), axe::db::SCHEMA_VERSION);
        assert_eq!(shape(&c), shape(&fresh), "v{from}");
        let bad: i64 = c
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(bad, 0, "v{from}");

        let now = tables(&c);
        let mut dropped = Vec::new();
        for (table, cols, old_rows) in before {
            // v54 moved the bot subscriptions to `subscriptions`.
            let to = match table.as_str() {
                "bot_subscriptions" => "subscriptions",
                t => t,
            };
            // v51 places a bot on the only node; v52 makes a bot-to-bot chat
            // the owner reads a direct one, which the owner leaves.
            let rewritten: &[&str] = match (from, to) {
                (50, "bots") => &["node"],
                (50, "chats") => &["kind"],
                (50, "chat_members") => &["left_at"],
                _ => &[],
            };
            let mut keep = Vec::new();
            for (i, col) in cols.iter().enumerate() {
                if !now[to].contains(col) {
                    dropped.push(format!("{to}.{col}"));
                } else if !rewritten.contains(&col.as_str()) {
                    keep.push(i);
                }
            }
            let kept: Vec<String> = keep.iter().map(|i| cols[*i].clone()).collect();
            let want: Vec<Vec<Sql>> = old_rows
                .iter()
                .map(|r| keep.iter().map(|i| r[*i].clone()).collect())
                .collect();
            let mut got = rows(&c, to, &kept);
            // v63 adds a `bot=<name>` rule (and its event) per bot, holding
            // the runtime that was `bots.agent`.
            if from < 63 && to.starts_with("rule") {
                assert_eq!(got.len(), want.len() + 2, "v{from} {to}");
                got.truncate(want.len());
            }
            assert_eq!(got, want, "v{from} {to}");
        }
        let mut gone = vec![
            "board_views.keyboard",
            "bots.heartbeat_seconds",
            "bots.glossary",
        ];
        if from < 63 {
            gone = vec![
                "board_views.keyboard",
                "bots.agent",
                "bots.heartbeat_seconds",
                "bots.backup",
                "bots.glossary",
            ];
        }
        assert_eq!(dropped, gone, "v{from}");
    }
}

/// Below the floor nothing is written: not the schema, not the WAL switch.
#[test]
fn a_schema_below_v50_is_refused_and_its_file_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    for version in [0, 31, 49] {
        let path = dir.path().join(format!("v{version}.db"));
        let c = restore(&path, DUMPS[0].1);
        c.pragma_update(None, "user_version", version).unwrap();
        drop(c);
        let before = std::fs::read(&path).unwrap();
        let err = format!("{:#}", axe::db::open(&path).unwrap_err());
        assert!(
            err.contains(&format!("database schema {version} is too old"))
                && err.contains("Start axe v0.16 on it once"),
            "{err}"
        );
        assert!(std::fs::read(&path).unwrap() == before, "v{version}");
    }
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
}

fn json_of(out: &str) -> Value {
    serde_json::from_str(out).unwrap_or_else(|e| panic!("{e}: {out}"))
}

fn labels(v: &Value) -> Vec<String> {
    serde_json::from_value(v["labels"].clone()).unwrap()
}

#[test]
fn an_upgraded_server_works_on_the_old_data() {
    std::thread::scope(|s| {
        for (_, dump) in DUMPS {
            s.spawn(move || works(dump));
        }
    });
}

fn works(dump: &str) {
    let dir = tempfile::tempdir().unwrap();
    // Where `Server` opens it.
    drop(restore(&dir.path().join("t.db"), dump));
    let srv = Server::start(dir.path());

    // Tasks.
    let tasks = json_of(&srv.ok(&["task", "list", "--all", "--json"]));
    let got: Vec<(i64, Vec<String>, Value, Value)> = tasks
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["id"].as_i64().unwrap(),
                labels(t),
                t["owner"].clone(),
                t["repos"].clone(),
            )
        })
        .collect();
    let s = |l: &[&str]| l.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    assert_eq!(
        got,
        [
            (1, s(&["acme"]), json!("bot:cos"), json!(["axe"])),
            (2, s(&["acme", "infra"]), json!("human"), Value::Null),
            (3, s(&["axe-os", "web"]), json!("bot:ops"), json!([])),
            (4, s(&["trading", "acme"]), json!("bot:cos"), Value::Null),
        ]
    );
    let show = srv.ok(&["task", "show", "1"]);
    assert!(show.contains("labels: acme"), "{show}");
    assert!(show.ends_with("## Outcome\nsigned\n") || show.contains("## Outcome\nsigned"));
    let log = srv.ok(&["task", "log", "2"]);
    assert!(log.contains("blocked: vendor"), "{log}");
    let by_label = srv.ok(&["task", "list", "--all", "--label", "acme"]);
    assert_eq!(
        by_label.lines().count(),
        4,
        "header and tasks 1, 2, 4: {by_label}"
    );
    // Runs keep their task and agent.
    let runs = srv.get("/api/runs?task=3");
    assert_eq!(runs[0]["agent"], "codex");

    // New tasks.
    let id = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "fresh",
        "--label",
        "acme",
    ]);
    srv.ok(&["task", "set", id.trim(), "--label", "infra"]);

    // Bots and their subscriptions.
    let bots = json_of(&srv.ok(&["bot", "list", "--all", "--json"]));
    let got: Vec<(String, Vec<String>)> = bots
        .as_array()
        .unwrap()
        .iter()
        .map(|b| (b["name"].as_str().unwrap().to_string(), labels(b)))
        .collect();
    assert_eq!(
        got,
        [
            ("cos".to_string(), s(&["acme"])),
            ("ops".to_string(), s(&["axe-os"])),
            // The tests' owner of the new tasks above (task 3390).
            ("fixture".to_string(), vec![])
        ]
    );
    let cos = json_of(&srv.ok(&["bot", "show", "cos", "--json"]));
    assert_eq!(cos["identity"], "Chief of staff");
    assert_eq!(cos["repos"], json!(["axe"]));
    let subs: Vec<(String, String)> = cos["subscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["target_kind"].as_str().unwrap().to_string(),
                s["target_id"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    for want in [
        ("all", "*"),
        ("task", "2"),
        ("service", "feed"),
        ("routine", "1"),
        ("label", "acme"),
    ] {
        assert!(
            subs.contains(&(want.0.to_string(), want.1.to_string())),
            "{want:?} in {subs:?}"
        );
    }
    let ops = json_of(&srv.ok(&["bot", "show", "ops", "--json"]));
    let ops_subs = ops["subscriptions"].to_string();
    assert!(ops_subs.contains("\"service\":\"ops-feed\""), "{ops_subs}");
    // A bot subscribes to its first label by default.
    srv.ok(&[
        "bot",
        "subscribe",
        "ops",
        "--label",
        "web",
        "--why",
        "follow web",
    ]);

    // Goals.
    let goals = json_of(&srv.ok(&["goal", "list", "--json"]));
    assert_eq!(labels(&goals[0]), ["acme"]);
    assert_eq!(goals[0]["bots"], json!(["cos"]));

    // Routines: a trigger makes a task with the template's labels.
    let routines = json_of(&srv.ok(&["routine", "list", "--json"]));
    let by_id = |id: i64| {
        routines
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap()
            .clone()
    };
    assert_eq!(labels(&by_id(1)), ["trading", "acme"]);
    assert_eq!(labels(&by_id(2)), ["axe-os"]);
    let fired = json_of(&srv.ok(&["routine", "trigger", "1", "--key", "after-upgrade"]));
    let task = srv.get(&format!("/api/tasks/{}", fired["task_id"]));
    assert_eq!(labels(&task), ["trading", "acme"]);
    assert_eq!(task["owner"], "bot:cos");
    let tasks = json_of(&srv.ok(&["routine", "tasks", "1"]));
    assert_eq!(tasks.as_array().unwrap().len(), 2, "{tasks}");

    // Services.
    let services = json_of(&srv.ok(&["service", "list", "--all", "--json"]));
    let got: Vec<(String, String, String)> = services
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["name"].as_str().unwrap().to_string(),
                s["owner"].as_str().unwrap_or("bot").to_string(),
                s["bot"].as_str().unwrap_or_default().to_string(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            ("feed".into(), "bot".into(), "cos".into()),
            ("ops-feed".into(), "bot".into(), "ops".into()),
            ("web".into(), "bot".into(), "ops".into()),
        ],
        "{services}"
    );
    let feed = json_of(&srv.ok(&["service", "show", "feed", "--json"]));
    assert_eq!(feed["command"], "cos-feed --watch");
    assert_eq!(feed["env"], json!({"MODE": "live"}));
    srv.ok(&["service", "stop", "web"]);

    // Rules keep their label.
    let rules = json_of(&srv.ok(&["rule", "list", "--json"]));
    assert!(
        rules
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["match"] == json!({"label": "acme"})),
        "{rules}"
    );

    // The board: the bot's stored line, the escalated task.
    let board = srv.get("/api/bots/cos/board");
    assert!(board.to_string().contains("Pick the vendor"), "{board}");

    // Cost: by label (task 4 counts under both of its labels), by owner.
    let cost = srv.get(
        "/api/stats/cost?since=2026-10-01T00:00:00Z&until=2026-12-01T00:00:00Z&breakdown=label",
    );
    let by: Vec<(String, f64)> = cost["breakdowns"]["label"]
        .as_array()
        .unwrap_or_else(|| panic!("{cost}"))
        .iter()
        .map(|r| {
            (
                r["key"].as_str().unwrap().to_string(),
                r["cost"].as_f64().unwrap(),
            )
        })
        .collect();
    for want in [
        ("acme", 11.0),
        ("trading", 2.0),
        ("axe-os", 5.0),
        ("web", 5.0),
    ] {
        assert!(
            by.contains(&(want.0.to_string(), want.1)),
            "{want:?} in {by:?}"
        );
    }
    let total: f64 = cost["total"]["cost"]
        .as_f64()
        .unwrap_or_else(|| panic!("{cost}"));
    assert_eq!(total, 16.0);
    let filtered = srv
        .get("/api/stats/cost?since=2026-10-01T00:00:00Z&until=2026-12-01T00:00:00Z&label=trading");
    assert_eq!(filtered["total"]["cost"], 2.0);

    // A label rename reaches them all.
    let plan = json_of(&srv.ok(&[
        "label",
        "rename",
        "trading",
        "markets",
        "--why",
        "clearer",
        "--dry-run",
        "--json",
    ]));
    assert_eq!(plan["renamed"]["tables"]["routines"], 1, "{plan}");
    srv.ok(&["label", "rename", "trading", "markets", "--why", "clearer"]);
    let r = json_of(&srv.ok(&["routine", "show", "1"]));
    assert_eq!(labels(&r), ["markets", "acme"]);
}
