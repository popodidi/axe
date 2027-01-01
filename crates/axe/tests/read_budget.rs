//! Rule R6 (docs/user/guides/development.md): the reads every open app
//! repeats stay cheap on a database with a long history. Each has a budget
//! of SQLite VM steps, the same on every machine (never wall time), and
//! none scans a table that grows with history.
mod common;

use std::cell::RefCell;

use axe::usage::{self, CostCache, CostQuery};
use axe::{bot, channels, db, node_bind};
use axe_core::setup;
use common::vm_steps;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use rusqlite::{params, Connection, StatementStatus};
use serde_json::json;

const BOTS: i64 = 10;
const TASKS: i64 = 5_000;
/// Rows of each history table.
const HISTORY: i64 = 50_000;
/// Rows one statement may read without an index: small tables (bots, nodes).
const FEW: i32 = 500;
/// The open tasks have no index: these reads walk the `tasks` table, a few
/// steps a row and never its history (events, runs).
const EVERY_TASK: i32 = TASKS as i32;
/// 2026-12-01T00:00:00Z.
const NOW: i64 = 1_796_083_200;

thread_local! {
    static SCANS: RefCell<Vec<(i32, String)>> = const { RefCell::new(Vec::new()) };
}

/// Notes each statement that ends having stepped through a table or an
/// index without a constraint on it.
fn note(e: TraceEvent) {
    if let TraceEvent::Profile(s, _) = e {
        let rows = s.get_status(StatementStatus::FullscanStep);
        if rows > 0 {
            SCANS.with_borrow_mut(|v| v.push((rows, s.sql().into_owned())));
        }
    }
}

/// Ten bots on two nodes, 5,000 tasks and 50,000 rows of each history, a
/// few of them live.
fn seeded(c: &mut Connection) {
    let me = db::Actor::new("test");
    for i in 1..=BOTS {
        let new = json!({"name": format!("b{i}"), "labels": ["a"], "agent": "claude"});
        bot::create(c, &me, &serde_json::from_value(new).unwrap(), NOW).unwrap();
        let tx = c.transaction().unwrap();
        let node = format!("node:n{}", i % 2 + 1);
        node_bind::set_allowed(&tx, &format!("b{i}"), &[node]).unwrap();
        tx.commit().unwrap();
    }
    for n in ["n1", "n2"] {
        node_bind::enroll(c, n).unwrap();
    }
    let rows = |sql: &str, n: i64| {
        let sql = format!(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?1),
               t AS (SELECT i, strftime('%Y-%m-%dT%H:%M:%SZ', ?2 - (?1 - i) * 100, 'unixepoch')
                 AS at FROM n) {sql}"
        );
        c.execute(&sql, params![n, NOW]).unwrap();
    };
    c.execute_batch("PRAGMA synchronous=OFF; BEGIN").unwrap();
    rows(
        "INSERT INTO tasks (id, title, detail, state, created_at, updated_at, owner, labels)
         SELECT i, 'task', 'detail', CASE WHEN i % 50 = 0 THEN 'pending' ELSE 'done' END, at, at,
           'bot:b' || (i % 10 + 1), '[\"a\"]' FROM t",
        TASKS,
    );
    rows(
        "INSERT INTO deps (task_id, prereq_id, created_at) SELECT i * 10, i * 10 - 1, at FROM t",
        TASKS / 10,
    );
    rows(
        "INSERT INTO events (task_id, at, actor, kind, to_value)
         SELECT i / 10 % 5000 + 1, at, 'test',
           CASE i % 10 WHEN 0 THEN 'state' WHEN 1 THEN 'workload' ELSE 'note' END,
           CASE i % 10 WHEN 0 THEN 'done' WHEN 1 THEN 'fix' END FROM t",
        HISTORY,
    );
    rows(
        "INSERT INTO runs (id, task_id, agent, mode, claim, started_at, ended_at, log_path)
         SELECT i, i % 5000 + 1, 'claude', 'fresh', 'c', at, CASE WHEN i < ?1 THEN at END, 'l'
         FROM t",
        HISTORY,
    );
    rows(
        "INSERT INTO dispatch_runs (run_id, dispatcher, generation)
         SELECT i, 'n1', 'g' FROM t",
        HISTORY,
    );
    rows(
        "INSERT INTO bot_runs (id, bot_id, agent, mode, claim, dispatcher, generation, started_at,
           ended_at) SELECT i, i % 10 + 1, 'claude', 'fresh', 'c', 'n1', 'g', at,
           CASE WHEN i < ?1 THEN at END FROM t",
        HISTORY,
    );
    rows(
        "INSERT INTO bot_events (bot_id, at, actor, kind)
         SELECT i % 10 + 1, at, 'test', 'run_end' FROM t",
        HISTORY,
    );
    rows(
        "INSERT INTO bot_wakes (bot_id, kind, key, due_at, created_at, actor, run_id)
         SELECT i % 10 + 1, 'wake', 'k' || i, at, at, 'test', i FROM t",
        HISTORY,
    );
    for kind in ["task", "bot"] {
        rows(
            &format!(
                "INSERT INTO run_usage (kind, run_id, status, source, recorded_at)
                 SELECT '{kind}', i, 'known', 'log', at FROM t"
            ),
            HISTORY - 1,
        );
        rows(
            &format!(
                "INSERT INTO run_usage_models (kind, run_id, model, total_input, total_output,
                   total_thinking, total_cache_read, total_cache_write, total_cost)
                 SELECT '{kind}', i, 'm', 1, 1, 0, 0, 0, 0.1 FROM t"
            ),
            HISTORY - 1,
        );
    }
    c.execute_batch(
        "INSERT INTO bot_contexts (bot_id, context_key, channel, live_run_id, created_at)
           SELECT bot_id, 'live', 'background', id, started_at FROM bot_runs
           WHERE ended_at IS NULL;
         INSERT INTO work_leases VALUES ('task', '1', 'n1', 'g', 1, 'running', 0, 4000000000);
         COMMIT",
    )
    .unwrap();
}

/// A repeated read: its name, the steps it may take, the rows one of its
/// statements may scan, and what it asks.
type Read<'a> = (&'a str, u64, i32, Box<dyn Fn(&Connection) + 'a>);

#[test]
fn repeated_reads_stay_within_their_step_budgets() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    seeded(&mut c);
    let nodes = node_bind::list(&c, false).unwrap();
    assert_eq!((nodes[0].live_runs, nodes[0].live_bot_runs), (1, 1));
    assert_eq!((nodes[1].live_runs, nodes[1].live_bot_runs), (0, 0));

    let cost = CostCache::default();
    let costs = |c: &Connection| {
        let build = || usage::cost_stats(c, NOW - 7 * 86_400, NOW, Some(1), &CostQuery::default());
        cost.report(c, "7d".into(), NOW, build).unwrap();
    };
    // The first report builds; the ones after it are what open apps repeat.
    costs(&c);
    let list = |c: &Connection, all: bool, since: Option<i64>| {
        let filter = db::Filter {
            include_done: all,
            ..Default::default()
        };
        let mut out = Vec::new();
        db::write_task_list(c, &filter, db::ListShape::Summary, since, None, &mut out).unwrap();
    };
    let reads: Vec<Read> = vec![
        (
            "nodes",
            2_500,
            FEW,
            Box::new(|c| drop(node_bind::list(c, false).unwrap())),
        ),
        (
            "bots",
            6_000,
            FEW,
            Box::new(|c| {
                bot::list(c).unwrap();
                channels::list(c).unwrap();
            }),
        ),
        (
            "setup",
            40_000,
            EVERY_TASK,
            Box::new(|c| {
                bot::list(c).unwrap();
                channels::list(c).unwrap();
                setup::unowned_work(c).unwrap();
            }),
        ),
        ("cost stats, unchanged", 1_000, FEW, Box::new(costs)),
        (
            "tasks, open",
            120_000,
            EVERY_TASK,
            Box::new(|c| list(c, false, None)),
        ),
        // The scheduler's, several times a second while a node has room.
        (
            "ready tasks",
            60_000,
            EVERY_TASK,
            Box::new(|c| assert!(db::ready_tasks(c).unwrap().len() > 50)),
        ),
        (
            "what the plans of ready tasks share",
            2_000,
            FEW,
            Box::new(|c| assert!(!axe_core::placement::shared_key(c).unwrap().is_empty())),
        ),
        (
            "tasks, changed since",
            20_000,
            FEW,
            Box::new(|c| list(c, true, Some(HISTORY - 20))),
        ),
        // A node's housekeeping, every tick.
        (
            "states of 200 tasks",
            30_000,
            FEW,
            Box::new(|c| {
                let ids: Vec<i64> = (1..=200).collect();
                assert_eq!(db::task_states(c, &ids).unwrap().tasks.len(), 200);
            }),
        ),
    ];
    let mut over = Vec::new();
    c.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(note));
    for (name, budget, scan, read) in &reads {
        SCANS.with_borrow_mut(Vec::clear);
        let steps = vm_steps(&c, || read(&c));
        if steps > *budget {
            over.push(format!("{name}: {steps} VM steps, budget {budget}"));
        }
        for (rows, sql) in SCANS.with_borrow(Clone::clone) {
            if rows <= *scan {
                continue;
            }
            over.push(format!("{name}: scans {rows} rows: {sql}"));
        }
    }
    assert!(over.is_empty(), "\n{}", over.join("\n"));
}
