//! The OSS upgrade path in one hop: a v31 database with real rows
//! (`fixtures/schema-v31.sql` as a fresh v31 server creates it, plus
//! `fixtures/data-v31.sql`) is upgraded to the current schema when `axe
//! server` starts on it. Nothing is lost: every project is a label, the
//! legacy columns are gone, colliding bot services get unique names, legacy
//! subscription keys are typed, and tasks, bots, goals, routines, services,
//! subscriptions, the board and the cost view all work through the CLI and
//! the API.
mod common;

use common::Server;
use rusqlite::Connection;
use serde_json::{json, Value};

/// Row counts of every table the fixture fills.
const TABLES: [&str; 17] = [
    "tasks",
    "events",
    "runs",
    "bots",
    "bot_runs",
    "run_usage",
    "run_usage_models",
    "goals",
    "goal_bots",
    "routines",
    "routine_occurrences",
    "services",
    "bot_subscriptions",
    "bot_feed",
    "rules",
    "board_items",
    "sessions",
];

fn count(c: &Connection, table: &str) -> i64 {
    c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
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

/// The v31 database at `dir/t.db` (where `Server` opens it), with its
/// table counts.
fn v31(dir: &std::path::Path) -> Vec<(&'static str, i64)> {
    let c = Connection::open(dir.join("t.db")).unwrap();
    c.execute_batch(include_str!("fixtures/schema-v31.sql"))
        .unwrap();
    c.execute_batch(include_str!("fixtures/data-v31.sql"))
        .unwrap();
    c.pragma_update(None, "user_version", 31).unwrap();
    TABLES.iter().map(|t| (*t, count(&c, t))).collect()
}

fn json_of(out: &str) -> Value {
    serde_json::from_str(out).unwrap_or_else(|e| panic!("{e}: {out}"))
}

fn labels(v: &Value) -> Vec<String> {
    serde_json::from_value(v["labels"].clone()).unwrap()
}

#[test]
fn a_v31_database_upgrades_in_one_hop_on_server_start_with_no_data_loss() {
    let dir = tempfile::tempdir().unwrap();
    let before = v31(dir.path());
    let srv = Server::start(dir.path());

    // The schema: current version, legacy columns gone, no new FK
    // violations, every row kept.
    {
        let c = Connection::open(&srv.db).unwrap();
        let v: i64 = c
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, 63);
        for t in ["tasks", "runs", "bots", "goals"] {
            let cols = columns(&c, t);
            assert!(!cols.contains(&"project".to_string()), "{t}: {cols:?}");
            assert!(cols.contains(&"labels".to_string()) || t == "runs", "{t}");
        }
        assert!(!columns(&c, "services").contains(&"bot_id".to_string()));
        assert!(!columns(&c, "subscriptions").contains(&"project".to_string()));
        assert!(!columns(&c, "bot_feed").contains(&"project".to_string()));
        let fk: i64 = c
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(fk, 0);
        // v36 gives the one task without an owner its creator, with an
        // `owner` event.
        let after: Vec<(&str, i64)> = TABLES
            .iter()
            // v54 moved the bot subscriptions to `subscriptions`.
            .map(|t| {
                let now = if *t == "bot_subscriptions" {
                    "subscriptions"
                } else {
                    t
                };
                // v63 gives each of the 2 bots a `bot=<name>` rule holding
                // its runtime (it was `bots.agent`).
                let added = match *t {
                    "events" => 1,
                    "rules" => 2,
                    _ => 0,
                };
                (*t, count(&c, now) - added)
            })
            .collect();
        assert_eq!(after, before, "every row kept");
        let leftover: i64 = c
            .query_row(
                "SELECT (SELECT COUNT(*) FROM routines WHERE json_type(config,'$.project') IS NOT NULL)
                      + (SELECT COUNT(*) FROM routine_occurrences
                         WHERE json_type(snapshot,'$.project') IS NOT NULL)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(leftover, 0, "no project left in routine JSON");
        // Indexes the rebuilt tables had are back.
        let idx: Vec<String> = c
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runs' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(idx, ["runs_session", "runs_task"]);
    }

    // Tasks: each project is the first label, once; ids, owners, repos,
    // details and history as they were, and task 2 (no owner) is its
    // creator's.
    let tasks = json_of(&srv.ok(&["task", "list", "--all", "--json"]));
    let got: Vec<(i64, Vec<String>, Value, Value)> = tasks
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            assert!(t.get("project").is_none(), "{t}");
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
            (1, s(&["truenorth"]), json!("bot:cos"), json!(["axe"])),
            (2, s(&["truenorth", "infra"]), json!("human"), Value::Null),
            (3, s(&["axe-os", "web"]), json!("bot:ops"), json!([])),
            (
                4,
                s(&["trading", "truenorth"]),
                json!("bot:cos"),
                Value::Null
            ),
        ]
    );
    let show = srv.ok(&["task", "show", "1"]);
    assert!(
        show.contains("labels: truenorth") && !show.contains("project"),
        "{show}"
    );
    assert!(show.ends_with("## Outcome\nsigned\n") || show.contains("## Outcome\nsigned"));
    let log = srv.ok(&["task", "log", "2"]);
    assert!(log.contains("blocked: vendor"), "{log}");
    let by_label = srv.ok(&["task", "list", "--all", "--label", "truenorth"]);
    assert_eq!(
        by_label.lines().count(),
        4,
        "header and tasks 1, 2, 4: {by_label}"
    );
    // Runs keep their task and agent.
    let runs = srv.get("/api/runs?task=3");
    assert_eq!(runs[0]["agent"], "codex");
    assert!(runs[0].get("project").is_none());

    // New tasks: labels only; `--project` is an alias of `--label`.
    let id = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "fresh",
        "--label",
        "truenorth",
    ]);
    let legacy = srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--project",
        "trading",
        "--title",
        "old habit",
    ]);
    let t = srv.get(&format!("/api/tasks/{}", legacy.trim()));
    assert_eq!(labels(&t), ["trading"]);
    srv.ok(&["task", "set", id.trim(), "--label", "infra"]);

    // Bots: their project is their label; subscriptions are typed.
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
            ("cos".to_string(), s(&["truenorth"])),
            ("ops".to_string(), s(&["axe-os"])),
            // The tests' owner of the new tasks above (task 3390).
            ("fixture".to_string(), vec![])
        ]
    );
    let cos = json_of(&srv.ok(&["bot", "show", "cos", "--json"]));
    assert_eq!(cos["identity"], "Chief of staff");
    assert_eq!(cos["repos"], json!(["axe"]));
    assert!(cos.get("project").is_none());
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
        ("label", "truenorth"),
    ] {
        assert!(
            subs.contains(&(want.0.to_string(), want.1.to_string())),
            "{want:?} in {subs:?}"
        );
    }
    let ops = json_of(&srv.ok(&["bot", "show", "ops", "--json"]));
    let ops_subs = ops["subscriptions"].to_string();
    assert!(ops_subs.contains("\"service\":\"ops-feed\""), "{ops_subs}");
    // A bot subscribes to its first label by default; `--project` still
    // names a label.
    srv.ok(&[
        "bot",
        "subscribe",
        "ops",
        "--project",
        "web",
        "--why",
        "follow web",
    ]);

    // Goals.
    let goals = json_of(&srv.ok(&["goal", "list", "--json"]));
    assert_eq!(labels(&goals[0]), ["truenorth"]);
    assert_eq!(goals[0]["bots"], json!(["cos"]));

    // Routines: the template's project joins its labels; a trigger makes a
    // task with them.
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
    let r1 = by_id(1);
    assert!(r1.get("project").is_none(), "{r1}");
    assert_eq!(labels(&r1), ["trading", "truenorth"]);
    assert_eq!(labels(&by_id(2)), ["axe-os"]);
    let fired = json_of(&srv.ok(&["routine", "trigger", "1", "--key", "after-upgrade"]));
    let task = srv.get(&format!("/api/tasks/{}", fired["task_id"]));
    assert_eq!(labels(&task), ["trading", "truenorth"]);
    assert_eq!(task["owner"], "bot:cos");
    let tasks = json_of(&srv.ok(&["routine", "tasks", "1"]));
    assert_eq!(tasks.as_array().unwrap().len(), 2, "{tasks}");

    // Services: owners from their bots; the second `feed` was renamed.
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
            .any(|r| r["match"] == json!({"label": "truenorth"})),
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
        ("truenorth", 11.0),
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

    // The label rename replaces the project rename.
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
    assert_eq!(labels(&r), ["markets", "truenorth"]);
}
