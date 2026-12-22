use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const STATES: [&str; 5] = ["pending", "in_progress", "blocked", "escalated", "done"];
/// Why a task needs escalation: a legitimate human call, a worker capability gap,
/// a coordination failure, or an axe/infrastructure failure.
pub const ESCALATION_CLASSES: [&str; 4] = ["decision", "capability", "coordination", "runtime"];
pub const WORKLOADS: [&str; 4] = ["prod-bug", "infra", "feature", "ops"];

const SCHEMA_VERSION: i64 = 64;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS dispatcher (
 id TEXT PRIMARY KEY, generation TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_ops (
 id TEXT PRIMARY KEY, dispatcher TEXT NOT NULL, request TEXT NOT NULL, response TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_runs (
 run_id INTEGER PRIMARY KEY REFERENCES runs(id), dispatcher TEXT NOT NULL,
 generation TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'prepared'
);
CREATE TABLE IF NOT EXISTS dispatch_claims (
 claim TEXT PRIMARY KEY, dispatcher TEXT NOT NULL, generation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('pending','in_progress','blocked','escalated','done')),
  claimed_by TEXT, runs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  not_before TEXT,
  agent TEXT,
  owner TEXT, repos TEXT, labels TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id),
  at TEXT NOT NULL, actor TEXT NOT NULL,
  session TEXT,
  kind TEXT NOT NULL,
  from_value TEXT, to_value TEXT, body TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  agent TEXT NOT NULL, session_id TEXT NOT NULL, resume_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL, mode TEXT NOT NULL,
  session_id TEXT, claim TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, log_path TEXT NOT NULL,
  current_activity TEXT, last_activity_at TEXT
);
CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id);
CREATE INDEX IF NOT EXISTS runs_session ON runs(session_id);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id);
CREATE INDEX IF NOT EXISTS events_kind ON events(kind, task_id);
CREATE TABLE IF NOT EXISTS deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  prereq_id INTEGER NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, prereq_id),
  CHECK (task_id != prereq_id)
);
CREATE INDEX IF NOT EXISTS deps_prereq ON deps(prereq_id);
";

/// The v9 `tasks`, `sessions` and `runs` tables the v8 migration rebuilds
/// into ([`MIGRATE_V8`]): tasks and runs still carry `project`, which v35
/// merges into the task labels and drops ([`migrate_drop_project`]).
const V9_TABLES: &str = "
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('pending','in_progress','blocked','escalated','done')),
  claimed_by TEXT, runs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  not_before TEXT,
  agent TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id),
  agent TEXT NOT NULL, session_id TEXT NOT NULL, resume_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id),
  project TEXT NOT NULL, agent TEXT NOT NULL, mode TEXT NOT NULL,
  session_id TEXT, claim TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, exit_code INTEGER, log_path TEXT NOT NULL,
  current_activity TEXT, last_activity_at TEXT
);
";

/// v8 to v9: one agent per task. Drops `tasks.owner`, `runs.persona` and the retired
/// `dream_attempts` table, and keeps
/// one session per task: the builder's (the implementation session) when present,
/// else the most recently prompted one. v8 sessions carry no timestamp;
/// `last_event_id` is the event watermark of their latest prompt, so it orders them.
const MIGRATE_V8: &str = "
DROP INDEX IF EXISTS tasks_owner_state;
DROP TABLE IF EXISTS dream_attempts;
INSERT INTO tasks_new (id, project, title, detail, state, claimed_by, runs, created_at,
  updated_at, not_before)
SELECT id, project, title, detail, state, claimed_by, runs, created_at, updated_at, not_before
FROM tasks;
DROP TABLE tasks; ALTER TABLE tasks_new RENAME TO tasks;
INSERT INTO sessions_new (task_id, agent, session_id, resume_count)
SELECT task_id, agent, session_id, resume_count FROM (
  SELECT s.*, ROW_NUMBER() OVER (PARTITION BY task_id
    ORDER BY persona = 'builder' DESC, last_event_id DESC, rowid DESC) AS n
  FROM sessions s)
WHERE n = 1;
DROP TABLE sessions; ALTER TABLE sessions_new RENAME TO sessions;
INSERT INTO runs_new (id, task_id, project, agent, mode, session_id, claim, started_at,
  ended_at, exit_code, log_path, current_activity, last_activity_at)
SELECT id, task_id, project, agent, mode, session_id, claim, started_at, ended_at, exit_code,
  log_path, current_activity, last_activity_at
FROM runs;
DROP TABLE runs; ALTER TABLE runs_new RENAME TO runs;
";

/// v18: a bot's repo list, `bots.repos` (a JSON array; NULL means no repos). Additive and idempotent like
/// [`migrate_task_fields`].
fn migrate_bot_repos(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bots') WHERE name='repos')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE bots ADD COLUMN repos TEXT")?;
    }
    Ok(())
}

/// v20: a bot's retro card settings, `bots.retro` (a JSON object; NULL means
/// the defaults, `ask::RetroConfig::default`). Additive and idempotent like
/// [`migrate_bot_repos`].
/// v25: `bots.backup`, the bot's backup runtime (the bot layer of
/// `runtime_config`), backfilled from each bot's latest `backup` event's `to`
/// (the events stay). Additive and idempotent, so a lowered `user_version`
/// upgrades again.
fn migrate_bot_backup(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bots') WHERE name='backup')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch(
            "ALTER TABLE bots ADD COLUMN backup TEXT;
             UPDATE bots SET backup = (SELECT json_extract(e.body,'$.to') FROM bot_events e
               WHERE e.bot_id=bots.id AND e.kind='backup' ORDER BY e.id DESC LIMIT 1);",
        )?;
    }
    Ok(())
}

/// v27: `bot_schedules.uses` and `bot_wakes.uses`, the `use` list
/// (a JSON array of `HARNESS[:MODEL[:EFFORT]]` strings; NULL means none) a
/// schedule copies to its wakes and a wake gives its run (the use layer of
/// `runtime_config`). Additive and idempotent like [`migrate_bot_repos`].
fn migrate_uses(tx: &Transaction) -> Result<()> {
    for table in ["bot_schedules", "bot_wakes"] {
        let has: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='uses')",
            [table],
            |r| r.get(0),
        )?;
        if !has {
            tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN uses TEXT"))?;
        }
    }
    Ok(())
}

fn migrate_bot_retro(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bots') WHERE name='retro')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE bots ADD COLUMN retro TEXT")?;
    }
    Ok(())
}

/// v17: the task fields `owner` (who follows the task up; its creator stays the
/// first event), `repos` (a JSON array of repo names; NULL means the project's
/// own checkout, as before v17) and `labels` (a JSON array). Additive and
/// idempotent, so a lowered `user_version` upgrades again.
fn migrate_task_fields(tx: &Transaction) -> Result<()> {
    for (col, ddl) in [
        ("owner", "ALTER TABLE tasks ADD COLUMN owner TEXT"),
        ("repos", "ALTER TABLE tasks ADD COLUMN repos TEXT"),
        (
            "labels",
            "ALTER TABLE tasks ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'",
        ),
    ] {
        let has: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tasks') WHERE name=?1)",
            [col],
            |r| r.get(0),
        )?;
        if !has {
            tx.execute_batch(ddl)?;
        }
    }
    Ok(())
}

/// v32: `labels` (a JSON array, `'[]'` when none) on `bots`, `goals` and
/// `services`, the "what" a bot, goal or service is about (labels replace
/// the single `project`). Each bot and goal with no labels gets its project
/// as its one label, so a bot's runs keep the docs attached to
/// `label:<project>` (`context::bot_scopes`). Additive and idempotent: a
/// database lowered to `user_version` 31 still opens with that binary, and on
/// the next upgrade only rows still without labels are backfilled.
fn migrate_labels(tx: &Transaction) -> Result<()> {
    for table in ["bots", "goals", "services"] {
        let has: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='labels')",
            [table],
            |r| r.get(0),
        )?;
        if !has {
            tx.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN labels TEXT NOT NULL DEFAULT '[]'"
            ))?;
        }
    }
    for table in ["bots", "goals"] {
        // From v35 the column is gone, its value merged into the labels.
        if has_column(tx, table, "project")? {
            tx.execute_batch(&format!(
                "UPDATE {table} SET labels = json_array(project) WHERE labels = '[]' AND project != ''"
            ))?;
        }
    }
    Ok(())
}

pub(crate) fn has_column(tx: &Transaction, table: &str, col: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, col],
        |r| r.get(0),
    )?)
}

/// A request body or file written for a server before v35: its `project`
/// key joins its `labels` (first, unless already there) and is removed, as
/// the v35 migration merged stored projects. Anything else is unchanged.
pub fn fold_project(v: &mut serde_json::Value) {
    let Some(obj) = v.as_object_mut() else {
        return;
    };
    let Some(p) = obj.remove("project") else {
        return;
    };
    let p = p.as_str().unwrap_or_default().trim().to_string();
    let mut labels: Vec<serde_json::Value> = obj
        .get("labels")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !p.is_empty() && !labels.iter().any(|l| *l == p.as_str()) {
        labels.insert(0, serde_json::Value::from(p));
    }
    obj.insert("labels".into(), serde_json::Value::from(labels));
}

/// `labels` (a JSON array text, or NULL) with `first` in front unless it
/// is already there or empty; every other label once, in order.
fn merge_label(first: &str, labels: Option<&str>) -> String {
    let mut out: Vec<String> = Vec::new();
    if !first.trim().is_empty() {
        out.push(first.to_string());
    }
    for l in labels
        .and_then(|l| serde_json::from_str::<Vec<String>>(l).ok())
        .unwrap_or_default()
    {
        if !out.contains(&l) {
            out.push(l);
        }
    }
    serde_json::to_string(&out).expect("string list")
}

/// A routine template or occurrence snapshot with its `project` merged into
/// its `labels` (first) and removed; `None` when it has no `project`.
fn merge_template(text: &str) -> Option<String> {
    let mut v: serde_json::Value = serde_json::from_str(text).ok()?;
    let project = v.as_object_mut()?.remove("project")?;
    let project = project.as_str().unwrap_or_default();
    let labels = v.get("labels").map(|l| l.to_string());
    let merged: serde_json::Value =
        serde_json::from_str(&merge_label(project, labels.as_deref())).expect("list");
    v["labels"] = merged;
    Some(v.to_string())
}

/// Rebuilds `table` as `ddl` declares it (a `CREATE TABLE IF NOT EXISTS
/// <table> (...)` in a schema constant), copying every column the new table
/// has and keeping its indexes. The caller has foreign keys off and checks
/// them before committing.
fn rebuild(tx: &Transaction, schema: &str, table: &str) -> Result<()> {
    rebuild_table(tx, schema, table)
}

/// Rebuilds `table` as `schema` declares it, keeping its rows, ids and
/// indexes (columns by name). The caller turns foreign keys off.
pub(crate) fn rebuild_table(tx: &Transaction, schema: &str, table: &str) -> Result<()> {
    let indexes: Vec<String> = tx
        .prepare(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL",
        )?
        .query_map([table], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    tx.execute_batch(&format!("DROP TABLE IF EXISTS {table}_new"))?;
    tx.execute_batch(&new_table(schema, table))?;
    let cols: Vec<String> = tx
        .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")?
        .query_map([format!("{table}_new")], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let cols = cols.join(", ");
    tx.execute_batch(&format!(
        "INSERT INTO {table}_new ({cols}) SELECT {cols} FROM {table};
         DROP TABLE {table};
         ALTER TABLE {table}_new RENAME TO {table};"
    ))?;
    for sql in indexes {
        tx.execute_batch(&sql)?;
    }
    Ok(())
}

/// v35: the project noun is retired. Every task's, bot's and goal's project
/// joins its labels (first, unless it is already there), as does each
/// routine template's and occurrence snapshot's `project` (then removed from
/// the JSON); then `tasks`, `runs`, `bots` and `goals` are rebuilt without
/// `project`, and `services` without the legacy `bot_id` (and its
/// `UNIQUE(bot_id, name)`: the owner says which bot a service is). Rows,
/// ids and indexes stay. Idempotent: a table already without the column is
/// left alone. One-way: a binary before v35 cannot open the result, so going
/// back means restoring a backup taken before the upgrade (`axe backup`).
/// The caller turns foreign keys off around the transaction.
fn migrate_drop_project(tx: &Transaction) -> Result<()> {
    for table in ["tasks", "bots", "goals"] {
        if !has_column(tx, table, "project")? {
            continue;
        }
        let rows: Vec<(i64, String, Option<String>)> = tx
            .prepare(&format!("SELECT id, project, labels FROM {table}"))?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        for (id, project, labels) in rows {
            let merged = merge_label(&project, labels.as_deref());
            if labels.as_deref() != Some(merged.as_str()) {
                tx.execute(
                    &format!("UPDATE {table} SET labels=?2 WHERE id=?1"),
                    params![id, merged],
                )?;
            }
        }
    }
    for (table, col) in [("routines", "config"), ("routine_occurrences", "snapshot")] {
        let rows: Vec<(i64, String)> = tx
            .prepare(&format!(
                "SELECT id, {col} FROM {table} WHERE json_valid({col})
                   AND json_type({col}, '$.project') IS NOT NULL"
            ))?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        for (id, text) in rows {
            if let Some(new) = merge_template(&text) {
                tx.execute(
                    &format!("UPDATE {table} SET {col}=?2 WHERE id=?1"),
                    params![id, new],
                )?;
            }
        }
    }
    for (schema, table, col) in [
        (SCHEMA, "tasks", "project"),
        (SCHEMA, "runs", "project"),
        (crate::bot::SCHEMA, "bots", "project"),
        (crate::goal::SCHEMA, "goals", "project"),
        (crate::service::SCHEMA, "services", "bot_id"),
    ] {
        if has_column(tx, table, col)? {
            rebuild(tx, schema, table)?;
        }
    }
    Ok(())
}

/// The `CREATE TABLE` statement for `name` in `schema`, renamed to `<name>_new`.
fn new_table(schema: &str, name: &str) -> String {
    let head = format!("CREATE TABLE IF NOT EXISTS {name} (");
    let start = schema.find(&head).expect("table in schema");
    let len = schema[start..].find(");").expect("table end") + 2;
    schema[start..start + len].replace(&head, &format!("CREATE TABLE {name}_new ("))
}

pub fn default_path() -> Result<PathBuf> {
    if let Some(p) = std::env::var_os("AXE_DB").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    dirs::home_dir()
        .map(|h| h.join(".local/share/axe/axe.db"))
        .context("cannot determine home directory")
}

/// Every table and migration after the base schema, in order. Each step is
/// additive and idempotent (it checks before it adds) except the rebuilds,
/// which run only while the old shape is there, so every version from v9
/// on runs the same chain: v12, v13 and v15 only add bot tables
/// (`bot::SCHEMA`), v14 usage tables (`usage::SCHEMA`), v16 goal tables and
/// a nullable column (`goal::migrate`), v17 the task field columns
/// ([`migrate_task_fields`]), v18 `bots.repos` ([`migrate_bot_repos`]), v19
/// the rule tables (`rule::SCHEMA`), v20 `bots.retro`
/// ([`migrate_bot_retro`]), v21 the repo registry (`repo::SCHEMA`), v22 the
/// services table (`service::SCHEMA`), v23 `services.schedule`
/// (`service::migrate`), v24 the node metrics tables
/// (`node_metrics::SCHEMA`), v25 `bots.backup` ([`migrate_bot_backup`]),
/// v26 the board tables (`board::migrate`), v27 `bot_schedules.uses` and
/// `bot_wakes.uses` ([`migrate_uses`]), v28 and v29 the tunnel tables
/// (`tunnel::SCHEMA`, `tunnel::migrate`), v30 `services.tunnel` and
/// `services.tunnel_id`, v31 the channel tables (`channels::SCHEMA`), v32
/// bot, goal and service labels ([`migrate_labels`]); v33 rebuilds
/// `services` with an owner and globally unique names
/// (`service::migrate_owner`), v34 `bot_subscriptions` and `bot_feed` with
/// typed targets (`bot::migrate_targets`), v35 retires `project`
/// ([`migrate_drop_project`]), v36 backfills task owners
/// ([`migrate_task_owners`], data only) and v37 adds the
/// `events(kind, task_id)` and `bot_events(bot_id, kind)` indexes
/// (`SCHEMA`, `bot::SCHEMA`); v38 the node network columns and
/// `node_net_rollups` (`node_metrics::migrate`, `node_metrics::SCHEMA`);
/// v39 the IAM tables, with the `owner` and `ops` principals (`iam::SCHEMA`,
/// `iam::seed`); v40 the bot contexts, their columns on bots, wakes, runs,
/// schedules and subscriptions, and each bot's stored session moved into a
/// context (`bot_context::migrate`); v41 the `axe_chat` tables
/// (`messaging::migrate`); v42 `goals.owner`, backfilled
/// (`goal::migrate_owner`); v43 `bots.glossary` ([`migrate_bot_glossary`]);
/// v44 `services.api_token` (`service::migrate_api_token`); v45
/// `bots.node` and `tokens.node` (`node_bind`); v46
/// `tunnels.visibility` and `services.tunnel_public` (`tunnel::migrate`,
/// `service::migrate_tunnel_public`); v47 the `nodes` table
/// (`node_bind::migrate_nodes`) and `dispatcher` keyed by node id, one lease
/// per node (a one-way rebuild: a v46 binary takes one lease row only, so
/// going back means restoring the backup); v51 binds the bots on no node
/// and drops the `bots.node` default (`node_bind::migrate_place_bots`); v52
/// chat threads and two-member chats (`messaging::migrate`, rebuilds
/// `chats`); v54 the notification tables (`notification::SCHEMA`) and
/// the bot table of subscriptions keyed by principal
/// (`bot::migrate_principals`, a one-way rebuild). The base schemas declare the v35 tables, the v37 indexes and the v38
/// columns, so a fresh database skips every rebuild.
fn migrate_chain(tx: &Transaction) -> Result<()> {
    tx.execute_batch(crate::routine::SCHEMA)?;
    tx.execute_batch(crate::rule::SCHEMA)?;
    tx.execute_batch(crate::bot::SCHEMA)?;
    // v60's table, early: every bot read names it (`bot::BOT_COLS`).
    tx.execute_batch(crate::node_bind::BOT_NODES)?;
    tx.execute_batch(crate::usage::SCHEMA)?;
    crate::goal::migrate(tx)?;
    migrate_task_fields(tx)?;
    migrate_bot_repos(tx)?;
    migrate_bot_retro(tx)?;
    migrate_bot_backup(tx)?;
    tx.execute_batch(crate::repo::SCHEMA)?;
    tx.execute_batch(crate::service::SCHEMA)?;
    crate::service::migrate(tx)?;
    tx.execute_batch(crate::node_metrics::SCHEMA)?;
    crate::node_metrics::migrate(tx)?;
    crate::board::migrate(tx)?;
    migrate_uses(tx)?;
    tx.execute_batch(crate::tunnel::SCHEMA)?;
    crate::tunnel::migrate(tx)?;
    tx.execute_batch(crate::channels::SCHEMA)?;
    migrate_labels(tx)?;
    crate::service::migrate_owner(tx)?;
    crate::service::migrate_api_token(tx)?;
    crate::service::migrate_tunnel_public(tx)?;
    crate::bot::migrate_targets(tx)?;
    crate::bot_context::add_columns(tx)?;
    // Before the v35 rebuild, which copies the current `goals` columns.
    crate::goal::migrate_owner(tx)?;
    // v43, also before the v35 rebuild: `bot::SCHEMA` declares the column.
    migrate_bot_glossary(tx)?;
    // v45, also before the v35 rebuild.
    crate::node_bind::migrate_bots(tx)?;
    migrate_drop_project(tx)?;
    migrate_task_owners(tx)?;
    tx.execute_batch(crate::iam::SCHEMA)?;
    crate::node_bind::migrate_tokens(tx)?;
    crate::iam::seed(tx)?;
    crate::bot_context::migrate(tx)?;
    crate::messaging::migrate(tx)?;
    // v47: multi-node (store doc harvis/docs/decisions/axe-principal-isolation.md §3.3).
    if has_column(tx, "dispatcher", "singleton")? {
        rebuild(tx, SCHEMA, "dispatcher")?;
    }
    crate::node_bind::migrate_nodes(tx)?;
    // v49: rule owners (additive).
    crate::rule::migrate_owner(tx)?;
    // v50: doc comments and the wake client (additive; store doc
    // harvis/docs/decisions/axe-doc-comments.md).
    crate::doc_comment::migrate(tx)?;
    crate::bot::migrate_wake_client(tx)?;
    // v51: every bot lives on a node (task 3574).
    crate::node_bind::migrate_place_bots(tx)?;
    // v53: node metadata and identity, per-node metrics (store doc
    // harvis/docs/decisions/axe-multi-node-ux.md).
    crate::node_bind::migrate_meta(tx)?;
    crate::node_metrics::migrate_per_node(tx)?;
    // v54: principal-owned subscriptions and the notification log (store
    // doc harvis/docs/decisions/axe-desktop-notifications-design.md). Last:
    // every earlier step still names the old bot table.
    tx.execute_batch(crate::notification::SCHEMA)?;
    crate::bot::migrate_principals(tx)?;
    // v55: why each task run ended (task 3764). Added here, not in
    // `SCHEMA`, so the v35 `runs` rebuild above still copies by name.
    if !has_column(tx, "runs", "end_reason")? {
        tx.execute_batch("ALTER TABLE runs ADD COLUMN end_reason TEXT")?;
    }
    // v56: each node's speech-to-text model (task 3780).
    crate::node_bind::migrate_stt(tx)?;
    // v57: each message's and operator wake's client build version (task
    // 3819).
    crate::messaging::migrate_client_version(tx)?;
    // v58: shared metadata-only substring search index (task 3932).
    tx.execute_batch(crate::search::SCHEMA)?;
    // v59: work leases and fence tokens for pushed dispatch (store doc
    // harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, Phase 1).
    tx.execute_batch(crate::lease::SCHEMA)?;
    // v60: allowed nodes, task pins, service nodes and Stage 1 rules
    // (same store doc, Phase 2; additive).
    crate::node_bind::migrate_allowed(tx)?;
    // v61: the node of each bot context's session and each wake's node
    // (same store doc, Phase 3; additive).
    crate::bot_context::migrate_session_node(tx)?;
    // v62: services.node NOT NULL (same store doc, services and tunnels
    // ST-1 A; one-way rebuild).
    crate::service::migrate_node_not_null(tx)?;
    // v63: flat (node, runtime) tuple rules: Stage 1 rules, node keys and
    // each bot's primary and backup become tuples; their columns go (same
    // store doc, "Flat tuple rules"; destructive).
    crate::rule_migrate::migrate(tx)?;
    Ok(())
}

/// v43: `bots.glossary`, the voice glossary of the removed voice correction.
/// Additive; no longer read or written, kept to avoid a schema change.
fn migrate_bot_glossary(tx: &Transaction) -> Result<()> {
    let has: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('bots') WHERE name='glossary')",
        [],
        |r| r.get(0),
    )?;
    if !has {
        tx.execute_batch("ALTER TABLE bots ADD COLUMN glossary TEXT NOT NULL DEFAULT ''")?;
    }
    Ok(())
}

/// A value read from the database, shared by every reader until the next
/// committed change: the server's board passes all read the same escalated
/// tasks and goal spend after a change (task 3138), so the first pays and
/// the rest reuse it. The key is the connection (address and file), its own
/// changes (`total_changes`), other connections' commits (`data_version`)
/// and the caller's `slot` (a value that also moves with the clock). An
/// in-memory database is never shared.
pub struct Shared<T>(Mutex<Option<(SharedKey, Arc<T>)>>);

type SharedKey = (usize, String, u64, i64, i64);

impl<T> Shared<T> {
    pub const fn new() -> Self {
        Shared(Mutex::new(None))
    }
    /// `load`'s value, reused while the database is unchanged and `slot` is
    /// the same.
    pub fn get(
        &self,
        conn: &Connection,
        slot: i64,
        load: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<Arc<T>> {
        let path = conn.path().unwrap_or("").to_string();
        if path.is_empty() {
            return Ok(Arc::new(load(conn)?));
        }
        let version: i64 = conn.query_row("PRAGMA data_version", [], |r| r.get(0))?;
        let key: SharedKey = (
            std::ptr::from_ref(conn) as usize,
            path,
            conn.total_changes(),
            version,
            slot,
        );
        if let Some((k, v)) = &*self.0.lock().unwrap_or_else(|e| e.into_inner()) {
            if *k == key {
                return Ok(Arc::clone(v));
            }
        }
        let v = Arc::new(load(conn)?);
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some((key, Arc::clone(&v)));
        Ok(v)
    }
}

impl<T> Default for Shared<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// v36: every task has an owner (task 3143). A task stored with none gets
/// the owner it would get today from its `created` event: its routine's
/// (`routine=N` in the event body, `routine::owner`), else
/// [`legacy_owner`] of the event's actor and session; a task with no
/// `created` event gets `human`. In id order, so a task created by another
/// task's session takes that task's backfilled owner. Each change is an
/// `owner` event by `migrate`, written without the event fan-out (no bot
/// wakes). Data only and idempotent: a database lowered to 35 still opens
/// with a v35 binary and upgrades again in place.
fn migrate_task_owners(tx: &Transaction) -> Result<usize> {
    let ids: Vec<i64> = tx
        .prepare("SELECT id FROM tasks WHERE owner IS NULL OR owner = '' ORDER BY id")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for &id in &ids {
        let created: Option<(String, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT actor, session, body FROM events WHERE task_id=?1 AND kind='created'
                 ORDER BY id LIMIT 1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let owner = match created {
            None => "human".to_string(),
            Some((name, session, body)) => {
                let routine = body
                    .as_deref()
                    .and_then(|b| {
                        b.split_whitespace()
                            .find_map(|w| w.strip_prefix("routine="))
                    })
                    .and_then(|n| n.parse::<i64>().ok())
                    .and_then(|n| crate::routine::get(tx, n).ok());
                match routine {
                    Some(r) => crate::routine::owner(tx, &r)?,
                    None => legacy_owner(tx, &Actor { name, session })?,
                }
            }
        };
        tx.execute("UPDATE tasks SET owner=?2 WHERE id=?1", params![id, owner])?;
        tx.execute(
            "INSERT INTO events (task_id, at, actor, kind, from_value, to_value, body)
             VALUES (?1, ?2, 'migrate', 'owner', NULL, ?3, 'backfill: every task has an owner')",
            params![id, now(), owner],
        )?;
    }
    Ok(ids.len())
}

/// Page cache of every connection [`open`] makes, in KiB (as negative
/// `cache_size`). The server sizes its own with [`open_cached`].
const PAGE_CACHE_KIB: i64 = -64 * 1024;

/// Opens the database: creates a fresh v37 schema, or migrates v8-v36 to
/// v37 in one transaction ([`migrate_chain`]). Older schemas are refused;
/// migrate them to v8 with an earlier axe release first. Up to v33 each
/// version only added tables and columns (v33's `services` rebuild kept
/// `UNIQUE(bot_id, name)`), so a database lowered to an earlier
/// `user_version` still opened with that binary. v34 (typed subscriptions)
/// and v35 (no `project` columns, no `services.bot_id`) rebuild tables an
/// older binary cannot use: going back below v35 means restoring a backup
/// taken before the upgrade (`axe backup`). A database lowered to 36, 35, 34
/// or 33 upgrades again in place. v36 changes data only and v37 only adds
/// indexes (`events_kind`, `bot::SCHEMA`'s `bot_events_kind`), so a v37
/// database lowered to 36 or 35 still opens with that binary. v38 only
/// adds nullable `node_samples` columns (named in every insert) and the
/// `node_net_rollups` table, so a v38 database lowered to 37 does too. v39
/// only adds the IAM tables (`iam::SCHEMA`), so a v39 database lowered to 38
/// does too. v40 only adds `bot_contexts` and nullable or defaulted columns
/// (`bot_context::migrate`) and keeps `bots.session_*`, so a v40 database
/// lowered to 39 still opens with that binary (resuming the session each
/// bot had at the upgrade); upgraded again, its new wakes and runs join
/// contexts in place. v41 only adds the `axe_chat` tables and the nullable
/// `bot_wakes.chat_message_ref` (`messaging::migrate`), so a v41 database
/// lowered to 40 still opens with that binary. v42 only adds
/// `goals.owner` (default `human`, backfilled once: `goal::migrate_owner`),
/// so a v42 database lowered to 41 still opens with that binary. v43 only
/// adds `bots.glossary` (default empty), so a v43 database lowered to 42
/// still opens with that binary. v44 only adds `services.api_token`
/// (default off), so a v44 database lowered to 43 still opens with that
/// binary. v46 only adds `tunnels.visibility` (default `private`) and
/// `services.tunnel_public` (default off), so a v46 database lowered to 45
/// still opens with that binary (which treats every tunnel as private).
/// v48 only adds `chat_messages.client` (default empty,
/// `messaging::migrate`), so a v48 database lowered to 47 still opens with
/// that binary. v49 only adds the nullable `rules.owner`
/// (`rule::migrate_owner`), so a v49 database lowered to 48 does too. v50
/// only adds the doc comment tables (`doc_comment::migrate`) and
/// `bot_wakes.client` (default empty), so a v50 database lowered to 49 does
/// too. v51 binds bots to a node (data) and rebuilds `bots` without the
/// `node` default; a v50 binary still opens it (it names `node` on every
/// insert), so a v51 database lowered to 50 does too. v52 rebuilds `chats`
/// with the nullable thread columns and kind `thread` (`messaging::migrate`);
/// a v51 binary never names them, so a v52 database lowered to 51 still
/// opens with it. v53 adds node metadata and identity columns and
/// `node_join_codes` (additive) and rebuilds the node metrics tables keyed
/// by node (`node_metrics::migrate_per_node`): a v52 binary still opens a
/// v53 database lowered to 52, but its rollup writes fail (logged, node
/// samples are best effort), so going back means restoring a backup. v54
/// moves the bot table of subscriptions to one keyed by principal and adds
/// the notification tables: a v53 binary would find no bot subscriptions,
/// so going back means restoring the backup taken before the upgrade. v55
/// only adds the nullable `runs.end_reason`, so a v55 database lowered to
/// 54 still opens with that binary. v56 only adds the nullable
/// `nodes.stt_model`; a v56 database lowered to 55 still opens with that
/// binary (nodes fall back to the default model). v57 only adds
/// `chat_messages.client_version` and `bot_wakes.client_version` (default
/// empty, `messaging::migrate_client_version`), so a v57 database lowered
/// to 56 still opens with that binary. v59 only adds `work_leases` and
/// `work_fence` (`lease.rs`), so a v59 database lowered to 58 still opens
/// with that binary (which neither reads nor writes them: its nodes pull).
/// v60 only adds `bot_nodes`, the nullable `tasks.requested_node`,
/// `tasks.pinned_node`, `services.node` and (in its release)
/// `rules.on_nodes` (`node_bind::migrate_allowed`), so a v60 database
/// lowered to 59 still opens with that binary (which runs every bot on
/// `bots.node`, kept synced to the first allowed node).
/// v61 only adds the nullable `bot_contexts.session_node` and
/// `bot_wakes.node` (`bot_context::migrate_session_node`), so a v61
/// database lowered to 60 still opens with that binary (which rotates
/// sessions by `bot_runs.dispatcher` and ignores a wake's node). v62 stamps
/// every service's node and rebuilds `services` with `node` NOT NULL
/// (`service::migrate_node_not_null`): a v61 binary declares services
/// without a node, so going back below v62 means restoring the backup
/// taken before the upgrade. v63 rewrites rules as (node, runtime) tuples
/// and drops `rules.on_nodes`, `bots.agent` and `bots.backup`
/// (`rule_migrate`): going back below v63 also means restoring that backup.
/// v64 only adds the `bot_runs_end` and `bot_events_archive` indexes in
/// `bot::SCHEMA`; a database lowered to v63 still opens with that binary.
pub fn open(path: &Path) -> Result<Connection> {
    open_cached(path, PAGE_CACHE_KIB)
}

/// [`open`] with a page cache of `cache_kib` (as SQLite's `cache_size`:
/// negative is KiB, positive pages).
pub fn open_cached(path: &Path, cache_kib: i64) -> Result<Connection> {
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let conn = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // SQLite's default page cache is 2 MB: on a large database every scan
    // reads its pages again through syscalls. The server's reads touch tens
    // of MB (events, bot_events, tasks), so a bigger cache halves their CPU
    // (task 3138). Pages are allocated as used: small databases pay nothing.
    conn.pragma_update(None, "cache_size", cache_kib)?;
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version == SCHEMA_VERSION {
        return Ok(conn);
    }
    if version > SCHEMA_VERSION {
        bail!("database schema {version} is newer than supported {SCHEMA_VERSION}");
    }
    let empty: bool = conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks')",
        [],
        |r| r.get(0),
    )?;
    if empty {
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(SCHEMA)?;
        migrate_chain(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        return Ok(conn);
    }
    if version < 8 {
        bail!(
            "database schema {version} is too old; migrate it to schema 8 with an earlier axe release first"
        );
    }
    // SQLite drops columns by rebuilding tables. Disable FK enforcement outside the
    // transaction; retain child tables and validate before commit.
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let tx = conn.unchecked_transaction()?;
    let violations = |tx: &Transaction| -> Result<i64> {
        Ok(
            tx.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })?,
        )
    };
    // Only violations the migration adds fail it: a row an older binary
    // left dangling is not the upgrade's to judge.
    let before = violations(&tx)?;
    if version == 8 {
        for t in ["tasks", "sessions", "runs"] {
            tx.execute_batch(&new_table(V9_TABLES, t))?;
        }
        tx.execute_batch(MIGRATE_V8)?;
    }
    if version <= 10 {
        // A compatibility rollback can retain this additive column at v10.
        if !has_column(&tx, "tasks", "agent")? {
            tx.execute_batch("ALTER TABLE tasks ADD COLUMN agent TEXT")?;
        }
    }
    tx.execute_batch(SCHEMA)?;
    migrate_chain(&tx)?;
    let after = violations(&tx)?;
    if after > before {
        bail!(
            "schema migration found {} new foreign key violations",
            after - before
        );
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    Ok(conn)
}

/// Read-only connections a [`Db`] keeps beside its writer.
pub const READERS: usize = 4;

/// Page cache of each [`Db::open`] reader, in KiB (as negative
/// `cache_size`): half the writer's, so four readers add at most 128 MiB.
const READER_PAGE_CACHE_KIB: i64 = -32 * 1024;

/// The server's database, split for WAL (store doc
/// harvis/docs/decisions/axe-tokio-server.md §2.3): one writer connection
/// that every write goes through (`BEGIN IMMEDIATE`, `synchronous =
/// NORMAL`), and a few read-only connections (`SQLITE_OPEN_READ_ONLY`,
/// `query_only`) that reads use, so a read never queues behind a write or
/// another read. Each is a `Mutex<Connection>`: callers stay synchronous.
pub struct Db {
    writer: Mutex<Connection>,
    readers: Vec<Mutex<Connection>>,
    next: std::sync::atomic::AtomicUsize,
}

impl Db {
    /// [`open`]s (and migrates) the database at `path` as the writer, then
    /// opens `readers` read-only connections to it.
    pub fn open(path: &Path, readers: usize) -> Result<Db> {
        Db::with_writer(open(path)?, path, readers, READER_PAGE_CACHE_KIB)
    }

    /// A [`Db`] whose writer is `writer`, an [`open`]ed connection to `path`,
    /// and whose readers each get a page cache of `reader_cache_kib` (as
    /// SQLite's `cache_size`).
    pub fn with_writer(
        mut writer: Connection,
        path: &Path,
        readers: usize,
        reader_cache_kib: i64,
    ) -> Result<Db> {
        writer.pragma_update(None, "synchronous", "NORMAL")?;
        writer.set_transaction_behavior(TransactionBehavior::Immediate);
        let readers = (0..readers)
            .map(|_| open_reader(path, reader_cache_kib).map(Mutex::new))
            .collect::<Result<_>>()?;
        Ok(Db {
            writer: Mutex::new(writer),
            readers,
            next: Default::default(),
        })
    }

    /// The writer, and how long its lock took.
    pub fn write(&self) -> (std::sync::MutexGuard<'_, Connection>, std::time::Duration) {
        let asked = std::time::Instant::now();
        let conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        (conn, asked.elapsed())
    }

    /// A free reader (the writer when there are none), and how long it
    /// took. When every reader is busy it waits for the next one in turn.
    pub fn read(&self) -> (std::sync::MutexGuard<'_, Connection>, std::time::Duration) {
        use std::sync::atomic::Ordering::Relaxed;
        use std::sync::TryLockError;
        if self.readers.is_empty() {
            return self.write();
        }
        let asked = std::time::Instant::now();
        let first = self.next.fetch_add(1, Relaxed);
        let n = self.readers.len();
        for i in 0..n {
            match self.readers[(first + i) % n].try_lock() {
                Ok(conn) => return (conn, asked.elapsed()),
                Err(TryLockError::Poisoned(e)) => return (e.into_inner(), asked.elapsed()),
                Err(TryLockError::WouldBlock) => {}
            }
        }
        let conn = self.readers[first % n]
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        (conn, asked.elapsed())
    }
}

/// One of a [`Db`]'s read-only connections: it refuses any write
/// ([`is_read_only_error`]).
fn open_reader(path: &Path, cache_kib: i64) -> Result<Connection> {
    use rusqlite::OpenFlags;
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("open {} read-only", path.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "query_only", "ON")?;
    conn.pragma_update(None, "cache_size", cache_kib)?;
    Ok(conn)
}

/// The error is SQLite refusing a write on a read-only connection.
pub fn is_read_only_error(e: &anyhow::Error) -> bool {
    e.chain().any(|c| {
        matches!(
            c.downcast_ref::<rusqlite::Error>(),
            Some(rusqlite::Error::SqliteFailure(f, _))
                if f.code == rusqlite::ErrorCode::ReadOnly
        )
    })
}

/// Writes a consistent snapshot of the whole database, including commits still in
/// the WAL, to `to` with `VACUUM INTO`. Refuses to overwrite an existing file.
/// Unlike copying `tasks.db`, this never misses uncheckpointed transactions.
pub fn backup(conn: &Connection, to: &Path) -> Result<()> {
    if to.exists() {
        bail!("backup target {} already exists", to.display());
    }
    let target = to
        .to_str()
        .with_context(|| format!("backup path {} is not UTF-8", to.display()))?;
    conn.execute("VACUUM INTO ?1", [target])
        .with_context(|| format!("backup to {}", to.display()))?;
    Ok(())
}

/// [`backup`] of the database file `db` through a read-only connection of
/// its own, never a caller's shared one: a live server's connection is busy
/// serving requests (and `VACUUM` refuses a connection with statements in
/// progress), and would be held for the whole copy. In WAL mode the snapshot
/// is a read transaction, so writers carry on while it is taken.
pub fn backup_file(db: &Path, to: &Path) -> Result<()> {
    use rusqlite::OpenFlags;
    let conn = Connection::open_with_flags(
        db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("open {} for backup", db.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    backup(&conn, to)
}

/// Fixed-width UTC format for wake times; string order is time order.
const WAKE_FORMAT: &[time::format_description::FormatItem<'static>] =
    time::macros::format_description!("[year]-[month]-[day]T[hour]:[minute]:[second]Z");

fn wake_now() -> String {
    OffsetDateTime::now_utc()
        .format(WAKE_FORMAT)
        .expect("UTC formatting cannot fail")
}

/// Parses a wake time: RFC3339 (`2026-10-29T20:00:00Z`, `...T20:00Z`) or relative
/// (`+90s`, `+30m`, `+2h`, `+1d`). Returns fixed-width UTC.
pub fn parse_wake(s: &str) -> Result<String> {
    let s = s.trim();
    let at = if let Some(rel) = s.strip_prefix('+') {
        let (n, unit) = rel.split_at(rel.len().saturating_sub(1));
        let n: i64 = n
            .parse()
            .with_context(|| format!("bad relative wake time {s:?}"))?;
        let secs = match unit {
            "s" => n,
            "m" => n * 60,
            "h" => n * 3600,
            "d" => n * 86400,
            _ => bail!("bad relative wake time {s:?}: use s, m, h or d"),
        };
        if n <= 0 {
            bail!("relative wake time {s:?} must be positive");
        }
        OffsetDateTime::now_utc() + time::Duration::seconds(secs)
    } else {
        // Accept minute precision by adding seconds before RFC3339 parsing.
        let full = if s.len() == 17 && s.ends_with('Z') {
            format!("{}:00Z", &s[..16])
        } else {
            s.to_string()
        };
        OffsetDateTime::parse(&full, &Rfc3339)
            .with_context(|| format!("bad wake time {s:?}: use RFC3339 or +<n>[smhd]"))?
    };
    Ok(at.to_offset(time::UtcOffset::UTC).format(WAKE_FORMAT)?)
}

pub fn now() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .expect("RFC3339 formatting cannot fail for UTC")
}

/// Who is acting; recorded on every event.
#[derive(Debug, Clone)]
pub struct Actor {
    pub name: String,
    pub session: Option<String>,
}

impl Actor {
    pub fn new(name: &str) -> Self {
        Actor {
            name: name.to_string(),
            session: None,
        }
    }

    /// Whether this actor is not the human: a bot, a task run (`agent`),
    /// the node, a service or a pre-check. The owner-only decisions
    /// (approvals, taking over another principal's service) refuse them.
    pub fn is_machine(&self) -> bool {
        let n = self.name.as_str();
        matches!(n, "agent" | "dispatcher" | "pre-check")
            || ["bot:", "node:", "service:"]
                .iter()
                .any(|p| n.starts_with(p))
            || self
                .session
                .as_deref()
                .is_some_and(|s| s.starts_with("dispatch:"))
    }
}

/// SQL for a `tasks` row with no unfinished prerequisite. Dependency waits are never
/// stored: eligibility is always derived from the edges and prerequisite states.
const NO_UNMET: &str = "NOT EXISTS (SELECT 1 FROM deps d JOIN tasks p ON p.id = d.prereq_id
    WHERE d.task_id = tasks.id AND p.state != 'done')";

/// SQL for a `tasks` row whose wake time, if any, has passed. Wake times are stored
/// as fixed-width UTC (`WAKE_FORMAT`), so string comparison is time order.
const AWAKE: &str =
    "(tasks.not_before IS NULL OR tasks.not_before <= strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))";

/// Columns for [`Task::from_row`]: the stored row plus the derived `status`.
fn task_cols() -> String {
    format!(
        "tasks.*, CASE WHEN tasks.state = 'pending' AND NOT ({NO_UNMET} AND {AWAKE}) THEN 'blocked'
         ELSE tasks.state END AS status"
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Task {
    pub id: i64,
    pub title: String,
    pub detail: String,
    /// Stored state.
    pub state: String,
    #[serde(default)]
    pub agent: Option<String>,
    pub claimed_by: Option<String>,
    pub runs: i64,
    pub created_at: String,
    pub updated_at: String,
    /// Wake time: a pending task is not ready before it (UTC, `WAKE_FORMAT`).
    #[serde(default)]
    pub not_before: Option<String>,
    /// Derived state users see: `blocked` for a stored hold and for a pending task
    /// waiting on prerequisites; otherwise the stored state.
    #[serde(default)]
    pub status: String,
    /// Derived: prerequisites that are not done yet.
    #[serde(default)]
    pub waiting_on: Vec<i64>,
    #[serde(default)]
    pub deps: Deps,
    /// Who follows the task up: a bot (`bot:<name>`) or a person. The creator is
    /// the actor of the `created` event.
    #[serde(default)]
    pub owner: Option<String>,
    /// Repos the task works in, each a worktree in its run workspace. `None`
    /// (tasks from before repos existed) is the same as none.
    #[serde(default)]
    pub repos: Option<Vec<String>>,
    /// Free-form labels: what the task is about (docs attached to
    /// `label:<l>`, rules, subscriptions and filters match them).
    #[serde(default)]
    pub labels: Vec<String>,
    /// The node it was asked to run on before its first run (`--node`,
    /// v60): one of its owner's allowed nodes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub requested_node: Option<String>,
    /// The node its first run stamped (v60): it runs only there until
    /// `axe task set --unpin-node --reset-session` (OD-2, OD-3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub pinned_node: Option<String>,
}

impl Task {
    /// The task's owner key for node run counts: its owner, or `unowned`.
    pub fn owner_key(&self) -> String {
        self.owner.clone().unwrap_or_else(|| UNOWNED.into())
    }
}

/// The owner key of a task with no owner (node run counts, admission).
pub const UNOWNED: &str = "unowned";

/// Dependency edges of one task, both directions, with each other task's status.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Deps {
    /// Prerequisites: tasks that must be done before this one can be claimed.
    pub blocked_by: Vec<DepRef>,
    /// Dependents: tasks waiting on this one.
    pub blocks: Vec<DepRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DepRef {
    pub id: i64,
    pub title: String,
    pub state: String,
    pub status: String,
}

impl Task {
    fn from_row(r: &Row) -> rusqlite::Result<Self> {
        Ok(Task {
            id: r.get("id")?,
            title: r.get("title")?,
            detail: r.get("detail")?,
            state: r.get("state")?,
            agent: r.get("agent")?,
            claimed_by: r.get("claimed_by")?,
            runs: r.get("runs")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
            not_before: r.get("not_before")?,
            status: r.get("status")?,
            waiting_on: Vec::new(),
            deps: Deps::default(),
            owner: r.get("owner")?,
            repos: r
                .get::<_, Option<String>>("repos")?
                .map(|j| json_list(&j))
                .transpose()?,
            labels: json_list(&r.get::<_, String>("labels")?)?,
            // Absent before v60 (a read during an older migration step).
            requested_node: r.get("requested_node").unwrap_or(None),
            pinned_node: r.get("pinned_node").unwrap_or(None),
        })
    }

    /// Eligible to claim: stored pending, every prerequisite done, and awake.
    pub fn ready(&self) -> bool {
        self.state == "pending" && self.waiting_on.is_empty() && !self.sleeping()
    }

    /// Pending with a wake time still in the future.
    pub fn sleeping(&self) -> bool {
        self.not_before
            .as_deref()
            .is_some_and(|t| t > wake_now().as_str())
    }
}

fn json_list(text: &str) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
    })
}

/// Checks a repo or label name: a letter or digit, then letters, digits, `.`,
/// `_` or `-`, at most 64 characters. Repo names are directory names in a run
/// workspace.
/// Labels may also hold ':' (as in `runtime:<name>`, `rule.rs`).
pub fn validate_name(kind: &str, name: &str) -> Result<()> {
    let colon = kind == "label";
    let ok = name.len() <= 64
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && name.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') || (colon && c == ':')
        });
    if !ok {
        let colon = if colon { ", ':'" } else { "" };
        bail!("invalid {kind} {name:?}: use letters, digits, '.', '_'{colon} or '-', starting with a letter or digit, at most 64 characters");
    }
    Ok(())
}

/// Actors that are not a person and own nothing by themselves (the v36
/// owner backfill, [`legacy_owner`]): the node's task sessions (`agent`,
/// resolved through their session), its scheduler, pre-checks, forms and
/// migrations, and the v8-era agent personas.
const NOT_A_PERSON: [&str; 10] = [
    "agent",
    "scheduler",
    "dispatcher",
    "pre-check",
    "forms",
    "taskq-migrate",
    "ops",
    "builder",
    "verifier",
    "delivery",
];

/// The owner a task stored before v36 (or a routine saved without one)
/// reads as, from whoever created it: their bot, the creating task's
/// owner, the person, else `human`. History only: every new work item is
/// owned by an active bot ([`work_owner`]).
pub(crate) fn legacy_owner(conn: &Connection, actor: &Actor) -> Result<String> {
    if let Some(b) = caller_bot(conn, actor)? {
        return Ok(b);
    }
    let name = actor.name.as_str();
    let person =
        !NOT_A_PERSON.contains(&name) && !name.contains(':') && validate_owner(name).is_ok();
    Ok(if person { name.into() } else { "human".into() })
}

/// The bot a caller acts as for work it creates (store doc
/// harvis/docs/decisions/axe-bot-owned-primitives.md §1): `bot:<name>` for
/// a bot; for a node task session (`agent`), the bot that owns the task its
/// session runs; for a service process (`service:<name>`), the bot that owns
/// the service. `None` for anyone else (a person, a shell, CI).
pub fn caller_bot(conn: &Connection, actor: &Actor) -> Result<Option<String>> {
    let name = actor.name.as_str();
    if name.starts_with("bot:") && validate_owner(name).is_ok() {
        return Ok(Some(name.to_string()));
    }
    let owner: Option<String> = if name == "agent" {
        match &actor.session {
            Some(s) => conn
                .query_row(
                    "SELECT t.owner FROM runs r JOIN tasks t ON t.id = r.task_id
                     WHERE r.session_id = ?1 OR r.claim = ?1 ORDER BY r.id DESC LIMIT 1",
                    [s],
                    |r| r.get(0),
                )
                .optional()?
                .flatten(),
            None => None,
        }
    } else if let Some(svc) = name.strip_prefix("service:") {
        conn.query_row("SELECT owner FROM services WHERE name=?1", [svc], |r| {
            r.get(0)
        })
        .optional()?
        .flatten()
    } else {
        None
    };
    Ok(owner.filter(|o| o.starts_with("bot:")))
}

/// The names of the bots that may own work: every bot not archived.
pub fn active_bots(conn: &Connection) -> Result<Vec<String>> {
    Ok(crate::bot::list(conn)?
        .into_iter()
        .filter(|b| !b.archived)
        .map(|b| b.name)
        .collect())
}

/// `active bots: a, b`, or how to create the first one.
fn active_bots_hint(conn: &Connection) -> Result<String> {
    let bots = active_bots(conn)?;
    Ok(if bots.is_empty() {
        "no bots exist yet; create one first with 'axe bot add cos'".into()
    } else {
        format!("active bots: {}", bots.join(", "))
    })
}

/// Asserts a work owner (task, goal, routine, service, tunnel): exactly
/// `bot:<name>` of an existing bot that is not archived. Nothing is coerced:
/// `cos`, `human` and `none` are refused with what to pass instead.
pub fn check_work_owner(conn: &Connection, owner: &str) -> Result<()> {
    let Some(name) = owner.strip_prefix("bot:") else {
        bail!(
            "invalid owner {owner:?}: work must be owned by an active bot in the form bot:<name> (e.g. bot:cos); \"human\" and \"none\" are not valid work owners"
        );
    };
    let active = !name.is_empty()
        && crate::bot::id_of(conn, name)?.is_some()
        && !crate::bot::get(conn, name)?.archived;
    if !active {
        bail!(
            "owner {owner:?} not found (or archived); {}",
            active_bots_hint(conn)?
        );
    }
    Ok(())
}

/// The owner of a new work item: `given`, checked ([`check_work_owner`]);
/// else the caller's own bot ([`caller_bot`]); a caller with no bot (a
/// person, a shell, CI) must name one: no default is guessed.
pub fn work_owner(conn: &Connection, actor: &Actor, given: Option<&str>) -> Result<String> {
    let owner = match given {
        Some(o) => o.to_string(),
        None => match caller_bot(conn, actor)? {
            Some(b) => b,
            None => bail!(
                "missing required --owner bot:<name>: non-bot callers must name an owning bot; {}",
                active_bots_hint(conn)?
            ),
        },
    };
    check_work_owner(conn, &owner)?;
    Ok(owner)
}

/// Checks an owner's syntax for a filter or rule match: non-empty, no
/// whitespace, at most 128 characters. Writes use [`check_work_owner`].
pub fn validate_owner(owner: &str) -> Result<()> {
    if owner.is_empty()
        || owner.len() > 128
        || owner.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        bail!("invalid owner {owner:?}: a non-empty name without spaces");
    }
    Ok(())
}

/// The labels a list filter asks for: `label=a,b` (an API query; a CLI's
/// repeated `--label`), each validated. A list filter keeps only items
/// carrying every one ([`has_labels`]).
pub fn label_filter(q: Option<&str>) -> Result<Vec<String>> {
    let given: Vec<String> = q
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect();
    names("label", &given)
}

/// True when `have` holds every label in `want` (AND; none wanted: true).
pub fn has_labels(have: &[String], want: &[String]) -> bool {
    want.iter().all(|w| have.contains(w))
}

/// Validated, de-duplicated names in their given order.
pub(crate) fn names(kind: &str, list: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for n in list {
        validate_name(kind, n)?;
        if !out.contains(n) {
            out.push(n.clone());
        }
    }
    Ok(out)
}

fn fields_json(list: &[String]) -> String {
    serde_json::to_string(list).expect("a string list serialises")
}

fn fields_text(list: Option<&[String]>) -> Option<String> {
    list.map(|l| l.join(","))
}

fn dep_refs(conn: &Connection, join_on: &str, where_col: &str, id: i64) -> Result<Vec<DepRef>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM deps e JOIN tasks ON tasks.id = e.{join_on}
         WHERE e.{where_col} = ?1 ORDER BY tasks.id",
        task_cols()
    ))?;
    let rows = stmt.query_map([id], |r| {
        Ok(DepRef {
            id: r.get("id")?,
            title: r.get("title")?,
            state: r.get("state")?,
            status: r.get("status")?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Fills the derived dependency fields of `t`.
fn attach_deps(conn: &Connection, t: &mut Task) -> Result<()> {
    let blocked_by = dep_refs(conn, "prereq_id", "task_id", t.id)?;
    t.waiting_on = blocked_by
        .iter()
        .filter(|d| d.state != "done")
        .map(|d| d.id)
        .collect();
    t.deps = Deps {
        blocked_by,
        blocks: dep_refs(conn, "task_id", "prereq_id", t.id)?,
    };
    Ok(())
}

fn query_tasks(conn: &Connection, sql: &str, p: impl rusqlite::Params) -> Result<Vec<Task>> {
    let mut stmt = conn.prepare(sql)?;
    let mut tasks = stmt
        .query_map(p, Task::from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for t in &mut tasks {
        attach_deps(conn, t)?;
    }
    Ok(tasks)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Event {
    pub id: i64,
    pub task_id: i64,
    pub at: String,
    pub actor: String,
    pub session: Option<String>,
    pub kind: String,
    pub from_value: Option<String>,
    pub to_value: Option<String>,
    pub body: Option<String>,
}

pub fn validate_state(state: &str) -> Result<()> {
    if !STATES.contains(&state) {
        bail!(
            "invalid state {state:?} (expected one of {})",
            STATES.join(", ")
        );
    }
    Ok(())
}

pub fn validate_escalation_class(class: &str) -> Result<()> {
    if !ESCALATION_CLASSES.contains(&class) {
        bail!(
            "invalid escalation class {class:?} (expected one of {})",
            ESCALATION_CLASSES.join(", ")
        );
    }
    Ok(())
}

pub fn validate_workload(workload: &str) -> Result<()> {
    if !WORKLOADS.contains(&workload) {
        bail!(
            "invalid workload {workload:?} (expected one of {})",
            WORKLOADS.join(", ")
        );
    }
    Ok(())
}

/// A task event just written to `events`, as an event sink hears it.
pub struct NewEvent<'a> {
    pub id: i64,
    pub task_id: i64,
    pub actor: &'a str,
    pub kind: &'a str,
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub body: Option<&'a str>,
}

/// Hears every task event inside the transaction that wrote it, so whatever
/// it records (bot wakes) commits or rolls back with the event. Storage does
/// not choose the listener: the crate root binds it (`crate::EVENT_SINK`).
pub type EventSink = fn(&Connection, &NewEvent) -> Result<()>;

pub fn write_event(
    tx: &Transaction,
    actor: &Actor,
    task_id: i64,
    kind: &str,
    from: Option<&str>,
    to: Option<&str>,
    body: Option<&str>,
) -> Result<()> {
    tx.execute(
        "INSERT INTO events (task_id, at, actor, session, kind, from_value, to_value, body)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            task_id,
            now(),
            actor.name,
            actor.session,
            kind,
            from,
            to,
            body
        ],
    )?;
    let event = NewEvent {
        id: tx.last_insert_rowid(),
        task_id,
        actor: &actor.name,
        kind,
        from,
        to,
        body,
    };
    crate::EVENT_SINK(tx, &event)
}

/// Formats a block note: what blocks the task, who resolves it and how, and how
/// it resumes.
pub fn block_note(blocker: &str, resolver: &str, resume: &str) -> String {
    format!("blocked: {blocker}\nresolver: {resolver}\nresume: {resume}")
}

pub struct NewTask<'a> {
    pub agent: Option<&'a str>,
    pub title: &'a str,
    pub detail: &'a str,
    pub state: &'a str,
}

pub fn add_task(conn: &mut Connection, actor: &Actor, t: &NewTask) -> Result<i64> {
    add_task_with_deps(conn, actor, t, &[])
}

/// Creates a task and its `blocked_by` edges in one transaction; nothing is
/// written if any edge is invalid.
pub fn add_task_with_deps(
    conn: &mut Connection,
    actor: &Actor,
    t: &NewTask,
    blocked_by: &[i64],
) -> Result<i64> {
    add_classified_task(conn, actor, t, blocked_by, None)
}

/// [`add_task_with_deps`] that also records the task's workload.
pub fn add_classified_task(
    conn: &mut Connection,
    actor: &Actor,
    t: &NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
) -> Result<i64> {
    add_linked_task(conn, actor, t, blocked_by, workload, None)
}

/// Writes a `goal` event linking a task to a goal (`none` unlinks); the goal
/// must exist. The value is the goal name; the latest event wins.
fn link_goal(tx: &Transaction, actor: &Actor, id: i64, goal: &str) -> Result<bool> {
    let goal = crate::goal::resolve(tx, goal)?;
    let to = goal.as_ref().map(|g| g.name.clone());
    let from = current_goal(tx, id)?;
    if from == to {
        return Ok(false);
    }
    if let Some(g) = &goal {
        crate::goal::check_budget(tx, g)?;
    }
    write_event(tx, actor, id, "goal", from.as_deref(), to.as_deref(), None)?;
    Ok(true)
}

/// Writes a `use` event replacing task `id`'s `use` list (empty: clears
/// it). The latest event wins, as for workload and goal. Returns whether it
/// changed.
fn set_uses(tx: &Transaction, actor: &Actor, id: i64, uses: &[crate::rule::Use]) -> Result<bool> {
    let uses = &uses
        .iter()
        .map(crate::rule::Use::checked)
        .collect::<Result<Vec<_>>>()?;
    let from = current_uses(tx, id)?.map(|u| crate::rule::join_uses(&u));
    let to = (!uses.is_empty()).then(|| crate::rule::join_uses(uses));
    if from == to {
        return Ok(false);
    }
    write_event(tx, actor, id, "use", from.as_deref(), to.as_deref(), None)?;
    Ok(true)
}

/// Task `id`'s `use` list: the latest `use` event's value (`axe task add
/// --use`); `None` when unset or cleared. The rule resolver's use layer
/// (`runtime_config`).
pub fn current_uses(conn: &Connection, id: i64) -> Result<Option<Vec<crate::rule::Use>>> {
    let v: Option<String> = conn
        .query_row(
            "SELECT to_value FROM events WHERE task_id=?1 AND kind='use' ORDER BY id DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    v.map(|v| crate::rule::parse_uses(&v.split(',').collect::<Vec<_>>()))
        .transpose()
}

/// The goal a task is linked to: the latest `goal` event's value.
pub fn current_goal(conn: &Connection, id: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT to_value FROM events WHERE task_id=?1 AND kind='goal' ORDER BY id DESC LIMIT 1",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .flatten())
}

/// [`add_classified_task`] that also links the task to a goal.
pub fn add_linked_task(
    conn: &mut Connection,
    actor: &Actor,
    t: &NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
    goal: Option<&str>,
) -> Result<i64> {
    add_task_full(
        conn,
        actor,
        t,
        blocked_by,
        workload,
        goal,
        &Fields::default(),
    )
}

/// A task's owner, repos and labels (see [`Task`]).
#[derive(Debug, Default, Clone)]
pub struct Fields {
    pub owner: Option<String>,
    pub repos: Option<Vec<String>>,
    pub labels: Vec<String>,
    /// The task's `use` list (`axe task add --use`), a `use` event.
    pub uses: Option<Vec<crate::rule::Use>>,
    /// The node it must run on (`axe task add --node`): one of its owner's
    /// allowed nodes, a `node` event.
    pub node: Option<String>,
}

/// [`add_linked_task`] that also sets the task's [`Fields`]. Each set field is
/// recorded as its own event after `created`.
pub fn add_task_full(
    conn: &mut Connection,
    actor: &Actor,
    t: &NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
    goal: Option<&str>,
    f: &Fields,
) -> Result<i64> {
    validate_state(t.state)?;
    if let Some(w) = workload {
        validate_workload(w)?;
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let id = add_task_in(&tx, actor, t, blocked_by, workload, goal, f, None, &|_| {
        Ok(())
    })?;
    tx.commit()?;
    Ok(id)
}

/// The note a node leaves when it holds a task for a healthy runtime
/// (`dispatch.rs`); [`wake_held`] finds those tasks by it.
pub const HELD_NOTE: &str = "held for a healthy runtime";

/// Wakes every pending task whose latest event is the node's "held for a
/// healthy runtime" note and whose wake time is still ahead, so the next
/// claim can pick it up now. Returns their ids. A task the owner has since
/// rescheduled (a later event) keeps its wake time.
fn wake_held_in(tx: &Transaction, actor: &Actor) -> Result<Vec<i64>> {
    let ids: Vec<(i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT t.id, t.not_before FROM tasks t
             WHERE t.state = 'pending' AND t.not_before IS NOT NULL
               AND t.not_before > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
               AND (SELECT e.kind || ':' || COALESCE(e.body, '') FROM events e
                    WHERE e.task_id = t.id ORDER BY e.id DESC LIMIT 1)
                   LIKE 'note:' || ?1 || '%'",
        )?;
        let rows = stmt.query_map([HELD_NOTE], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut woken = vec![];
    for (id, was) in ids {
        tx.execute("UPDATE tasks SET not_before = NULL WHERE id = ?1", [id])?;
        write_event(tx, actor, id, "wake", Some(&was), None, None)?;
        woken.push(id);
    }
    Ok(woken)
}

/// [`wake_held_in`] in its own transaction.
pub fn wake_held(conn: &mut Connection, actor: &Actor) -> Result<Vec<i64>> {
    let tx = conn.transaction()?;
    let woken = wake_held_in(&tx, actor)?;
    tx.commit()?;
    Ok(woken)
}

/// Gives back the run a node counted for task `id` (a drain, an outage or a
/// release before any work).
pub fn refund_run(tx: &Transaction, id: i64) -> Result<()> {
    tx.execute(
        "UPDATE tasks SET runs = MAX(runs - 1, 0) WHERE id = ?1",
        [id],
    )?;
    Ok(())
}

/// Moves every task owned by `from` to `to` (a bot rename), with an `owner`
/// event on each, as any owner change has. Returns how many moved.
pub fn rename_owner(tx: &Transaction, actor: &Actor, from: &str, to: &str) -> Result<usize> {
    let ids: Vec<i64> = tx
        .prepare("SELECT id FROM tasks WHERE owner=?1 ORDER BY id")?
        .query_map([from], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for id in &ids {
        tx.execute("UPDATE tasks SET owner=?2 WHERE id=?1", params![id, to])?;
        write_event(
            tx,
            actor,
            *id,
            "owner",
            Some(from),
            Some(to),
            Some("bot renamed"),
        )?;
        crate::search::upsert_task(tx, *id)?;
    }
    Ok(ids.len())
}

/// The task action inside `tx`: validates, inserts, writes the creation
/// events (fanned out to subscribers) and the edges. `created` extends the
/// `created` event body (`state=...`), as routine occurrences do;
/// `inserted` runs between the insert and the events (a routine records its
/// occurrence there, so the `created` fan-out sees it).
#[allow(clippy::too_many_arguments)]
pub fn add_task_in(
    tx: &Transaction,
    actor: &Actor,
    t: &NewTask,
    blocked_by: &[i64],
    workload: Option<&str>,
    goal: Option<&str>,
    f: &Fields,
    created: Option<&str>,
    inserted: &dyn Fn(i64) -> Result<()>,
) -> Result<i64> {
    validate_state(t.state)?;
    if let Some(w) = workload {
        validate_workload(w)?;
    }
    // Every task is owned by an active bot: given, else the caller's own.
    let owner = work_owner(tx, actor, f.owner.as_deref())?;
    let repos = f.repos.as_deref().map(|r| names("repo", r)).transpose()?;
    let labels = names("label", &f.labels)?;
    let ts = now();
    tx.execute(
        "INSERT INTO tasks (title, detail, state, created_at, updated_at, agent,
           owner, repos, labels)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8)",
        params![
            t.title,
            t.detail,
            t.state,
            ts,
            t.agent,
            owner,
            repos.as_deref().map(fields_json),
            fields_json(&labels)
        ],
    )?;
    let id = tx.last_insert_rowid();
    crate::search::upsert_task(tx, id)?;
    inserted(id)?;
    let body = match created {
        Some(c) => format!("state={} {c}", t.state),
        None => format!("state={}", t.state),
    };
    write_event(tx, actor, id, "created", None, Some(t.title), Some(&body))?;
    write_event(tx, actor, id, "owner", None, Some(&owner), None)?;
    if let Some(r) = &repos {
        write_event(tx, actor, id, "repos", None, Some(&r.join(",")), None)?;
    }
    if !labels.is_empty() {
        write_event(tx, actor, id, "labels", None, Some(&labels.join(",")), None)?;
    }
    if let Some(w) = workload {
        write_event(tx, actor, id, "workload", None, Some(w), None)?;
    }
    if let Some(u) = &f.uses {
        set_uses(tx, actor, id, u)?;
    }
    if let Some(n) = &f.node {
        request_node(tx, actor, id, Some(n))?;
    }
    if let Some(g) = goal {
        link_goal(tx, actor, id, g)?;
    }
    for p in dedup(blocked_by) {
        add_dep_in(tx, actor, id, p)?;
    }
    Ok(id)
}

/// Sets task `id`'s requested node (`--node`; `None` or `none` clears it):
/// one of its owner's allowed nodes (G3, refused otherwise), and only
/// before its first run stamped a pinned node (OD-2). A `node` event.
fn request_node(tx: &Transaction, actor: &Actor, id: i64, node: Option<&str>) -> Result<()> {
    let t = crate::node_bind::task_fields(tx, id)?;
    let new = match node.map(str::trim) {
        None | Some("" | "none") => None,
        Some(n) => {
            let allowed = crate::node_bind::owner_nodes(tx, t.owner.as_deref())?;
            Some(crate::node_bind::check_allowed(&allowed, n)?)
        }
    };
    if new == t.requested {
        return Ok(());
    }
    if let Some(p) = &t.pinned {
        bail!(
            "task {id} already ran on {p} and is pinned there; `axe task set {id} --unpin-node --reset-session` moves it"
        );
    }
    tx.execute(
        "UPDATE tasks SET requested_node=?2 WHERE id=?1",
        params![id, new],
    )?;
    write_event(
        tx,
        actor,
        id,
        "node",
        t.requested.as_deref(),
        new.as_deref(),
        None,
    )?;
    Ok(())
}

/// Clears task `id`'s pinned node and its session (`axe task set
/// --unpin-node --reset-session`, OD-3): the session and worktree on the
/// old node are abandoned, and Stage 1 places its next run afresh. A
/// `node` event (`unpinned`) names what was left behind.
fn unpin_node(tx: &Transaction, actor: &Actor, id: i64) -> Result<bool> {
    let t = crate::node_bind::task_fields(tx, id)?;
    let Some(old) = t.pinned else {
        return Ok(false);
    };
    tx.execute("UPDATE tasks SET pinned_node=NULL WHERE id=?1", [id])?;
    tx.execute("DELETE FROM sessions WHERE task_id=?1", [id])?;
    write_event(
        tx,
        actor,
        id,
        "node",
        Some(&old),
        None,
        Some(&format!(
            "unpinned: its session and worktree on {old} are abandoned; the next run starts a fresh session"
        )),
    )?;
    Ok(true)
}

fn dedup(ids: &[i64]) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::new();
    for &i in ids {
        if !out.contains(&i) {
            out.push(i);
        }
    }
    out
}

/// Adds `task blocked_by prereq` inside `tx`; `Ok(false)` if the edge already
/// exists (adding is idempotent). Rejects missing tasks, self edges, cycles, and an
/// unfinished prerequisite on in_progress or done work, which would otherwise
/// strand a live worker or silently reopen completed work.
fn add_dep_in(tx: &Transaction, actor: &Actor, id: i64, prereq: i64) -> Result<bool> {
    let task = get_task_in(tx, id)?.with_context(|| format!("task {id} not found"))?;
    if prereq == id {
        bail!("task {id} cannot be blocked_by itself");
    }
    let Some(p) = get_task_in(tx, prereq)? else {
        bail!("prerequisite task {prereq} does not exist");
    };
    let exists: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM deps WHERE task_id = ?1 AND prereq_id = ?2)",
        [id, prereq],
        |r| r.get(0),
    )?;
    if exists {
        return Ok(false);
    }
    // A cycle exists if `id` is already a (transitive) prerequisite of `prereq`.
    let cycle: bool = tx.query_row(
        "WITH RECURSIVE up(id) AS (
           SELECT ?1 UNION SELECT d.prereq_id FROM deps d JOIN up ON d.task_id = up.id)
         SELECT EXISTS (SELECT 1 FROM up WHERE id = ?2)",
        [prereq, id],
        |r| r.get(0),
    )?;
    if cycle {
        bail!("task {id} blocked_by {prereq} would create a dependency cycle");
    }
    if p.state != "done" && (task.state == "in_progress" || task.state == "done") {
        bail!(
            "task {id} is {}; refusing to add unfinished prerequisite {prereq} ({}). \
             Block or finish the task first, or add the edge once {prereq} is done",
            task.state,
            p.state
        );
    }
    let ts = now();
    tx.execute(
        "INSERT INTO deps (task_id, prereq_id, created_at) VALUES (?1, ?2, ?3)",
        params![id, prereq, ts],
    )?;
    dep_events(tx, actor, "dep_add", id, prereq, &ts)?;
    Ok(true)
}

/// Removes `task blocked_by prereq` inside `tx`; `Ok(false)` if there was no edge.
fn remove_dep_in(tx: &Transaction, actor: &Actor, id: i64, prereq: i64) -> Result<bool> {
    get_task_in(tx, id)?.with_context(|| format!("task {id} not found"))?;
    if get_task_in(tx, prereq)?.is_none() {
        bail!("prerequisite task {prereq} does not exist");
    }
    let n = tx.execute(
        "DELETE FROM deps WHERE task_id = ?1 AND prereq_id = ?2",
        [id, prereq],
    )?;
    if n == 0 {
        return Ok(false);
    }
    dep_events(tx, actor, "dep_remove", id, prereq, &now())?;
    Ok(true)
}

/// Audits an edge change on both tasks: `blocked_by #P` on the dependent and
/// `blocks #T` on the prerequisite, each with the other task's id as `to_value`.
fn dep_events(
    tx: &Transaction,
    actor: &Actor,
    kind: &str,
    id: i64,
    prereq: i64,
    ts: &str,
) -> Result<()> {
    write_event(
        tx,
        actor,
        id,
        kind,
        None,
        Some(&prereq.to_string()),
        Some(&format!("blocked_by #{prereq}")),
    )?;
    write_event(
        tx,
        actor,
        prereq,
        kind,
        None,
        Some(&id.to_string()),
        Some(&format!("blocks #{id}")),
    )?;
    tx.execute(
        "UPDATE tasks SET updated_at = ?1 WHERE id IN (?2, ?3)",
        params![ts, id, prereq],
    )?;
    Ok(())
}

/// Adds and removes `blocked_by` edges of task `id` in one transaction. Returns
/// whether any edge changed; existing additions and missing removals are no-ops.
pub fn edit_deps(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    add: &[i64],
    remove: &[i64],
) -> Result<bool> {
    if let Some(both) = add.iter().find(|a| remove.contains(a)) {
        bail!("prerequisite {both} is both added and removed");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut changed = false;
    for p in dedup(remove) {
        changed |= remove_dep_in(&tx, actor, id, p)?;
    }
    for p in dedup(add) {
        changed |= add_dep_in(&tx, actor, id, p)?;
    }
    if !changed {
        // Still validate the task exists for a no-op edit.
        get_task_in(&tx, id)?.with_context(|| format!("task {id} not found"))?;
    }
    tx.commit()?;
    Ok(changed)
}

fn get_task_in(conn: &Connection, id: i64) -> Result<Option<Task>> {
    let mut t = conn
        .query_row(
            &format!("SELECT {} FROM tasks WHERE id = ?1", task_cols()),
            [id],
            Task::from_row,
        )
        .optional()?;
    if let Some(t) = &mut t {
        attach_deps(conn, t)?;
    }
    Ok(t)
}

/// Task `id`'s owner (`None`: no task, or one with no owner), for the
/// owned-work gate.
pub fn task_owner(conn: &Connection, id: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row("SELECT owner FROM tasks WHERE id=?1", [id], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten()
        .filter(|o| !o.is_empty()))
}

/// The owner of the task whose latest run has session `session` (`None` if
/// unknown or unowned), for open-server wake checks.
pub fn session_task_owner(conn: &Connection, session: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT t.owner FROM runs r JOIN tasks t ON t.id = r.task_id
             WHERE r.session_id = ?1 ORDER BY r.id DESC LIMIT 1",
            [session],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|o| !o.is_empty()))
}

pub fn get_task(conn: &Connection, id: i64) -> Result<Task> {
    get_task_in(conn, id)?.with_context(|| format!("task {id} not found"))
}

#[derive(Debug, Default)]
pub struct Filter<'a> {
    pub state: Option<&'a str>,
    pub include_done: bool,
    /// Labels the task must all carry (AND).
    pub labels: &'a [String],
    pub owner: Option<&'a str>,
    /// A repo the task works in.
    pub repo: Option<&'a str>,
    /// The node (`node:<id>`) it is pinned to, else requested on
    /// (`axe task list --node`).
    pub node: Option<&'a str>,
}

/// The [`Filter`] query over `cols` (each with the derived `status`), in id
/// order. `?6`, when set, keeps only tasks with an event after that id and
/// their dependency neighbours (whose derived fields name them).
fn list_sql(cols: &str) -> String {
    format!(
        "SELECT * FROM (SELECT {cols} FROM tasks)
         WHERE (?1 IS NULL OR status = ?1)
           AND (?1 IS NOT NULL OR ?2 OR state != 'done')
           AND NOT EXISTS (SELECT 1 FROM json_each(?3) want
                WHERE NOT EXISTS (SELECT 1 FROM json_each(labels) WHERE value = want.value))
           AND (?4 IS NULL OR owner = ?4)
           AND (?5 IS NULL OR EXISTS (SELECT 1 FROM json_each(COALESCE(repos, '[]'))
                WHERE value = ?5))
           AND (?7 IS NULL OR COALESCE(pinned_node, requested_node) = ?7)
           AND (?6 IS NULL
                OR id IN (SELECT task_id FROM events WHERE id > ?6)
                OR id IN (SELECT prereq_id FROM deps
                          WHERE task_id IN (SELECT task_id FROM events WHERE id > ?6))
                OR id IN (SELECT task_id FROM deps
                          WHERE prereq_id IN (SELECT task_id FROM events WHERE id > ?6)))
         ORDER BY id"
    )
}

/// [`task_cols`] with an empty `detail`: the list rows that never show it.
fn summary_cols() -> String {
    task_cols().replace(
        "tasks.*",
        "tasks.id, tasks.title, '' AS detail, tasks.state, tasks.claimed_by, tasks.runs,
         tasks.created_at, tasks.updated_at, tasks.not_before, tasks.agent, tasks.owner,
         tasks.repos, tasks.labels, tasks.requested_node, tasks.pinned_node",
    )
}

/// Lists tasks; the `state` filter matches the derived `status`, so `blocked`
/// includes dependency waits and `pending` is only work that can be claimed.
pub fn list_tasks(conn: &Connection, f: &Filter) -> Result<Vec<Task>> {
    query_tasks(
        conn,
        &list_sql(&task_cols()),
        params![
            f.state,
            f.include_done,
            serde_json::to_string(f.labels)?,
            f.owner,
            f.repo,
            None::<i64>,
            f.node
        ],
    )
}

/// A [`Task`] without its `detail`: a row of the portal's task list, which
/// reads the detail only of the task it opens (`GET /api/tasks/<id>`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TaskSummary {
    pub id: i64,
    pub title: String,
    pub state: String,
    #[serde(default)]
    pub agent: Option<String>,
    pub claimed_by: Option<String>,
    pub runs: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub not_before: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub waiting_on: Vec<i64>,
    #[serde(default)]
    pub deps: Deps,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    pub labels: Vec<String>,
    /// [`Task::requested_node`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub requested_node: Option<String>,
    /// [`Task::pinned_node`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub pinned_node: Option<String>,
}

impl From<Task> for TaskSummary {
    fn from(t: Task) -> Self {
        TaskSummary {
            id: t.id,
            title: t.title,
            state: t.state,
            agent: t.agent,
            claimed_by: t.claimed_by,
            runs: t.runs,
            created_at: t.created_at,
            updated_at: t.updated_at,
            not_before: t.not_before,
            status: t.status,
            waiting_on: t.waiting_on,
            deps: t.deps,
            owner: t.owner,
            repos: t.repos,
            labels: t.labels,
            requested_node: t.requested_node,
            pinned_node: t.pinned_node,
        }
    }
}

/// `GET /api/tasks?fields=list`: the task list in [`TaskSummary`] rows.
/// `cursor` is the last task event it includes; passed back as `since`, the
/// next list holds only the tasks that changed after it (every task write logs
/// an event on each task it changes) and their dependency neighbours, to
/// replace by id. `full` says the list is whole (no `since`, or one this
/// database never reached).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TaskList {
    pub cursor: i64,
    pub full: bool,
    pub tasks: Vec<TaskSummary>,
}

/// How [`write_task_list`] writes the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListShape {
    /// The [`list_tasks`] array, byte for byte.
    Full,
    /// A [`TaskList`].
    Summary,
}

/// Every task's dependency edges, in [`attach_deps`] order, from two queries
/// instead of two per task.
fn dep_index(conn: &Connection) -> Result<std::collections::HashMap<i64, Deps>> {
    use std::collections::HashMap;
    let mut refs: HashMap<i64, DepRef> = HashMap::new();
    let mut stmt = conn.prepare(&format!(
        "SELECT id, title, state, status FROM (SELECT {} FROM tasks)
         WHERE id IN (SELECT task_id FROM deps UNION SELECT prereq_id FROM deps)",
        summary_cols()
    ))?;
    let rows = stmt.query_map([], |r| {
        Ok(DepRef {
            id: r.get(0)?,
            title: r.get(1)?,
            state: r.get(2)?,
            status: r.get(3)?,
        })
    })?;
    for d in rows {
        let d = d?;
        refs.insert(d.id, d);
    }
    let mut out: HashMap<i64, Deps> = HashMap::new();
    let mut stmt = conn.prepare("SELECT task_id, prereq_id FROM deps")?;
    let edges = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
    for e in edges {
        let (task, prereq) = e?;
        if let (Some(t), Some(p)) = (refs.get(&task), refs.get(&prereq)) {
            out.entry(task).or_default().blocked_by.push(p.clone());
            out.entry(prereq).or_default().blocks.push(t.clone());
        }
    }
    for d in out.values_mut() {
        d.blocked_by.sort_by_key(|r| r.id);
        d.blocks.sort_by_key(|r| r.id);
    }
    Ok(out)
}

/// Writes the [`Filter`] list as JSON into `out` one task at a time, so a
/// list of thousands of tasks is never held as values beside its bytes (task
/// 3549). `since` (a [`TaskList`] cursor) applies to [`ListShape::Summary`]
/// only. Reads in one snapshot, so the cursor matches the rows.
pub fn write_task_list(
    conn: &Connection,
    f: &Filter,
    shape: ListShape,
    since: Option<i64>,
    out: &mut Vec<u8>,
) -> Result<()> {
    use std::io::Write;
    let tx = conn.unchecked_transaction()?;
    let cursor: i64 = tx.query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))?;
    let since = since.filter(|s| shape == ListShape::Summary && *s <= cursor);
    let deps = dep_index(&tx)?;
    let cols = match shape {
        ListShape::Full => task_cols(),
        ListShape::Summary => summary_cols(),
    };
    let mut stmt = tx.prepare(&list_sql(&cols))?;
    let mut rows = stmt.query(params![
        f.state,
        f.include_done,
        serde_json::to_string(f.labels)?,
        f.owner,
        f.repo,
        since,
        f.node
    ])?;
    match shape {
        ListShape::Full => out.push(b'['),
        ListShape::Summary => write!(
            out,
            "{{\"cursor\":{cursor},\"full\":{},\"tasks\":[",
            since.is_none()
        )?,
    }
    let mut first = true;
    while let Some(r) = rows.next()? {
        let mut t = Task::from_row(r)?;
        if let Some(d) = deps.get(&t.id) {
            t.waiting_on = d
                .blocked_by
                .iter()
                .filter(|d| d.state != "done")
                .map(|d| d.id)
                .collect();
            t.deps = d.clone();
        }
        if !first {
            out.push(b',');
        }
        first = false;
        match shape {
            ListShape::Full => serde_json::to_writer(&mut *out, &t)?,
            ListShape::Summary => serde_json::to_writer(&mut *out, &TaskSummary::from(t))?,
        }
    }
    out.push(b']');
    if shape == ListShape::Summary {
        out.push(b'}');
    }
    Ok(())
}

/// Ids of the [`Filter`] tasks whose `"<id> <title> <detail>"` holds `q`,
/// ignoring case: the portal's task search, which has no details to search.
pub fn search_task_ids(conn: &Connection, f: &Filter, q: &str) -> Result<Vec<i64>> {
    let q = q.to_lowercase();
    let mut stmt = conn.prepare(&list_sql(&task_cols()))?;
    let mut rows = stmt.query(params![
        f.state,
        f.include_done,
        serde_json::to_string(f.labels)?,
        f.owner,
        f.repo,
        None::<i64>,
        f.node
    ])?;
    let mut ids = vec![];
    while let Some(r) = rows.next()? {
        let id: i64 = r.get("id")?;
        let title: String = r.get("title")?;
        let detail: String = r.get("detail")?;
        if format!("{id} {title} {detail}").to_lowercase().contains(&q) {
            ids.push(id);
        }
    }
    Ok(ids)
}

pub fn events(conn: &Connection, task_id: i64) -> Result<Vec<Event>> {
    let mut stmt = conn.prepare(
        "SELECT id, task_id, at, actor, session, kind, from_value, to_value, body
         FROM events WHERE task_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([task_id], |r| {
        Ok(Event {
            id: r.get(0)?,
            task_id: r.get(1)?,
            at: r.get(2)?,
            actor: r.get(3)?,
            session: r.get(4)?,
            kind: r.get(5)?,
            from_value: r.get(6)?,
            to_value: r.get(7)?,
            body: r.get(8)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Stats history in three queries instead of reads per task: every actual
/// state transition and run start (bodies omitted), the ids of tasks that are
/// routine occurrences, and every run's timing. The dashboard's Stats view
/// reads only these.
pub fn stats_history(conn: &Connection) -> Result<serde_json::Value> {
    let mut stmt = conn.prepare(
        "SELECT id, task_id, at, kind, from_value, to_value FROM events
         WHERE kind = 'run_start' OR (kind = 'state' AND from_value IS NOT to_value)
         ORDER BY id",
    )?;
    let events = stmt
        .query_map([], |r| {
            Ok(serde_json::json!({
                "id": r.get::<_, i64>(0)?,
                "task_id": r.get::<_, i64>(1)?,
                "at": r.get::<_, String>(2)?,
                "kind": r.get::<_, String>(3)?,
                "from_value": r.get::<_, Option<String>>(4)?,
                "to_value": r.get::<_, Option<String>>(5)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let routines = conn
        .prepare("SELECT task_id FROM routine_occurrences ORDER BY task_id")?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let runs = conn
        .prepare("SELECT id, task_id, agent, started_at, ended_at FROM runs ORDER BY id")?
        .query_map([], |r| {
            Ok(serde_json::json!({
                "id": r.get::<_, i64>(0)?,
                "task_id": r.get::<_, i64>(1)?,
                "agent": r.get::<_, String>(2)?,
                "started_at": r.get::<_, String>(3)?,
                "ended_at": r.get::<_, Option<String>>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(serde_json::json!({ "events": events, "routines": routines, "runs": runs }))
}

#[derive(Debug, Default, Clone)]
pub struct Changes {
    pub reset_runs: bool,
    /// Clear the task's legacy agent/runtime pin (refused under a live node claim).
    pub clear_agent: bool,
    pub state: Option<String>,
    pub title: Option<String>,
    pub detail: Option<String>,
    pub note: Option<String>,
    /// Wake time for a pending task; any state change clears it unless set here.
    pub not_before: Option<String>,
    /// Why the task is being escalated; only valid when it ends up escalated.
    pub escalation_class: Option<String>,
    /// Link the task to a goal by name, or `none` to unlink; latest wins.
    pub goal: Option<String>,
    /// New owner; a task's owner cannot be cleared (`none` is refused).
    pub owner: Option<String>,
    /// Replaces the task's repo list (an empty list is a run workspace with no
    /// repos).
    pub repos: Option<Vec<String>>,
    pub add_labels: Vec<String>,
    pub remove_labels: Vec<String>,
    /// Replaces the task's `use` list; empty clears it.
    pub uses: Option<Vec<crate::rule::Use>>,
    /// Its requested node before its first run (`--node`; `none` clears).
    pub node: Option<String>,
    /// Clears its pinned node and its session (`--unpin-node
    /// --reset-session`, both required together; OD-3).
    pub unpin_node: bool,
    pub reset_session: bool,
}

/// Applies changes inside an existing transaction. When `expect_claim` is set the
/// update only happens if the task is still in_progress under that claim; returns
/// whether anything was applied.
pub fn apply_changes(
    tx: &Transaction,
    actor: &Actor,
    id: i64,
    c: &Changes,
    expect_claim: Option<&str>,
) -> Result<bool> {
    if c.state.as_deref().is_some_and(|s| s != "escalated") {
        let aborting: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM runs r JOIN dispatch_runs d ON d.run_id=r.id WHERE r.task_id=?1 AND r.ended_at IS NULL AND d.phase='abort_requested')", [id], |r| r.get(0))?;
        if aborting {
            bail!("abort awaiting termination confirmation; task must remain escalated");
        }
    }
    let task = get_task_in(tx, id)?.with_context(|| format!("task {id} not found"))?;
    if let Some(claim) = expect_claim {
        if task.state != "in_progress" || task.claimed_by.as_deref() != Some(claim) {
            return Ok(false);
        }
    }
    if let Some(s) = &c.state {
        validate_state(s)?;
    }
    if let Some(class) = &c.escalation_class {
        validate_escalation_class(class)?;
        if c.state.as_deref().unwrap_or(&task.state) != "escalated" {
            bail!("task {id}: an escalation class needs the task to be escalated");
        }
    }
    if c.state.as_deref() == Some("in_progress")
        && task.state != "in_progress"
        && !task.waiting_on.is_empty()
    {
        bail!(
            "task {id} is waiting on unfinished prerequisites {}; it cannot start until they are done",
            ids(&task.waiting_on)
        );
    }

    let not_before = c.not_before.as_deref().map(parse_wake).transpose()?;
    if not_before.is_some() && c.state.as_deref().unwrap_or(&task.state) != "pending" {
        bail!("task {id}: a wake time needs the task to be pending");
    }

    if c.reset_runs
        && task.state == "in_progress"
        && task
            .claimed_by
            .as_deref()
            .is_some_and(|claim| claim.starts_with("dispatch:"))
    {
        bail!("cannot reset runs for an in_progress task under a node claim");
    }
    if c.clear_agent
        && task.state == "in_progress"
        && task
            .claimed_by
            .as_deref()
            .is_some_and(|claim| claim.starts_with("dispatch:"))
    {
        bail!("cannot clear agent pin for an in_progress task under a node claim");
    }

    if c.unpin_node != c.reset_session {
        bail!(
            "--unpin-node and --reset-session go together: a task leaves its pinned node only with a fresh session"
        );
    }
    if c.unpin_node && task.state == "in_progress" {
        bail!(
            "task {id} is running on its pinned node: stop it first (escalate or wait) to unpin it"
        );
    }
    let mut changed = false;
    if c.unpin_node {
        changed |= unpin_node(tx, actor, id)?;
    }
    if let Some(n) = &c.node {
        let before = crate::node_bind::task_fields(tx, id)?.requested;
        request_node(tx, actor, id, Some(n))?;
        changed |= crate::node_bind::task_fields(tx, id)?.requested != before;
    }
    if c.reset_runs {
        tx.execute("UPDATE tasks SET runs = 0 WHERE id = ?1", [id])?;
        write_event(
            tx,
            actor,
            id,
            "runs",
            Some(&task.runs.to_string()),
            Some("0"),
            None,
        )?;
        changed = true;
    }
    if c.clear_agent {
        if let Some(prev) = task.agent.as_deref() {
            tx.execute("UPDATE tasks SET agent = NULL WHERE id = ?1", [id])?;
            write_event(tx, actor, id, "agent", Some(prev), None, None)?;
            changed = true;
        }
    }
    if let Some(s) = c.state.as_deref().filter(|s| *s != task.state) {
        tx.execute("UPDATE tasks SET state = ?1 WHERE id = ?2", params![s, id])?;
        if s != "in_progress" {
            tx.execute("UPDATE tasks SET claimed_by = NULL WHERE id = ?1", [id])?;
        }
        write_event(tx, actor, id, "state", Some(&task.state), Some(s), None)?;
        if s == "done" {
            crate::tunnel::close_owned(
                tx,
                actor,
                &format!("task:{id}"),
                &format!("task {id} done"),
            )?;
        }
        if task.state == "done" {
            // Reopening a prerequisite never cancels or reopens dependents: pending
            // ones simply stop being eligible. Flag the rest so it is not silent.
            for d in &task.deps.blocks {
                write_event(
                    tx,
                    actor,
                    d.id,
                    "dep_reopened",
                    Some("done"),
                    Some(s),
                    Some(&format!(
                        "prerequisite #{id} reopened while this task was {}; not cancelled or reopened, review whether it needs rework",
                        d.state
                    )),
                )?;
            }
        }
        changed = true;
    }
    let entering = c.state.as_deref() == Some("escalated") && task.state != "escalated";
    let class = c
        .escalation_class
        .as_deref()
        .or((entering && actor.name == "dispatcher").then_some("runtime"));
    if let Some(class) = class {
        write_event(tx, actor, id, "escalation_class", None, Some(class), None)?;
        changed = true;
    }
    // Any state change clears the wake time unless this change sets a new one.
    let state_changed = c.state.as_deref().is_some_and(|s| s != task.state);
    if (not_before.is_some() || state_changed) && not_before != task.not_before {
        tx.execute(
            "UPDATE tasks SET not_before = ?1 WHERE id = ?2",
            params![not_before, id],
        )?;
        write_event(
            tx,
            actor,
            id,
            "wake",
            task.not_before.as_deref(),
            not_before.as_deref(),
            None,
        )?;
        changed = true;
    }
    if let Some(t) = c.title.as_deref().filter(|t| *t != task.title) {
        tx.execute("UPDATE tasks SET title = ?1 WHERE id = ?2", params![t, id])?;
        write_event(
            tx,
            actor,
            id,
            "edit",
            Some(&task.title),
            Some(t),
            Some("title"),
        )?;
        changed = true;
    }
    if let Some(d) = c.detail.as_deref().filter(|d| *d != task.detail) {
        tx.execute("UPDATE tasks SET detail = ?1 WHERE id = ?2", params![d, id])?;
        let diff = similar::TextDiff::from_lines(task.detail.as_str(), d)
            .unified_diff()
            .header("detail", "detail")
            .to_string();
        write_event(tx, actor, id, "edit", None, None, Some(&diff))?;
        changed = true;
    }
    if let Some(g) = &c.goal {
        changed |= link_goal(tx, actor, id, g)?;
    }
    if let Some(u) = &c.uses {
        changed |= set_uses(tx, actor, id, u)?;
    }
    if let Some(o) = &c.owner {
        check_work_owner(tx, o)?;
        if Some(o.as_str()) != task.owner.as_deref() {
            tx.execute("UPDATE tasks SET owner = ?1 WHERE id = ?2", params![o, id])?;
            write_event(tx, actor, id, "owner", task.owner.as_deref(), Some(o), None)?;
            changed = true;
        }
    }
    if let Some(r) = &c.repos {
        let r = names("repo", r)?;
        if Some(&r) != task.repos.as_ref() {
            tx.execute(
                "UPDATE tasks SET repos = ?1 WHERE id = ?2",
                params![fields_json(&r), id],
            )?;
            write_event(
                tx,
                actor,
                id,
                "repos",
                fields_text(task.repos.as_deref()).as_deref(),
                Some(&r.join(",")),
                None,
            )?;
            changed = true;
        }
    }
    if !c.add_labels.is_empty() || !c.remove_labels.is_empty() {
        names("label", &c.remove_labels)?;
        let mut labels = task.labels.clone();
        labels.retain(|l| !c.remove_labels.contains(l));
        for l in names("label", &c.add_labels)? {
            if !labels.contains(&l) {
                labels.push(l);
            }
        }
        if labels != task.labels {
            tx.execute(
                "UPDATE tasks SET labels = ?1 WHERE id = ?2",
                params![fields_json(&labels), id],
            )?;
            write_event(
                tx,
                actor,
                id,
                "labels",
                Some(&task.labels.join(",")),
                Some(&labels.join(",")),
                None,
            )?;
            changed = true;
        }
    }
    if let Some(n) = &c.note {
        write_event(tx, actor, id, "note", None, None, Some(n))?;
        changed = true;
    }
    if changed {
        tx.execute(
            "UPDATE tasks SET updated_at = ?1 WHERE id = ?2",
            params![now(), id],
        )?;
        crate::search::upsert_task(tx, id)?;
    }
    Ok(changed)
}

/// Formats task ids as `#1, #2`.
pub fn ids(ids: &[i64]) -> String {
    ids.iter()
        .map(|i| format!("#{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn set_task(conn: &mut Connection, actor: &Actor, id: i64, c: &Changes) -> Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = apply_changes(&tx, actor, id, c, None)?;
    tx.commit()?;
    Ok(changed)
}

/// A task waiting: on prerequisites `on`, else until `until` (a wake time,
/// `+15m` or RFC3339). One transaction: an in_progress task is parked,
/// gets its edges and goes back to pending, or nothing changes.
pub fn wait(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    on: &[i64],
    until: Option<&str>,
    note: &str,
) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !on.is_empty() {
        // Edges cannot be added to an in_progress task: park it, add, resume.
        let park = Changes {
            state: Some("blocked".into()),
            ..Default::default()
        };
        apply_changes(&tx, actor, id, &park, None)?;
        for p in dedup(on) {
            add_dep_in(&tx, actor, id, p)?;
        }
        let back = Changes {
            state: Some("pending".into()),
            note: Some(format!("waiting on {}: {note}", ids(on))),
            ..Default::default()
        };
        apply_changes(&tx, actor, id, &back, None)?;
    } else {
        let Some(until) = until else {
            bail!("wait needs on or until");
        };
        let when = parse_wake(until)?;
        let c = Changes {
            state: Some("pending".into()),
            note: Some(format!("waiting until {when}: {note}")),
            not_before: Some(when),
            ..Default::default()
        };
        apply_changes(&tx, actor, id, &c, None)?;
    }
    tx.commit()?;
    Ok(())
}

/// Escalates a task for a human: what blocks it, who resolves it and how,
/// and when it resumes, all non-empty, with its class.
pub fn escalate(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    blocked: &str,
    resolver: &str,
    resume: &str,
    class: &str,
) -> Result<bool> {
    for (flag, v) in [
        ("--blocked", blocked),
        ("--resolver", resolver),
        ("--resume", resume),
    ] {
        if v.trim().is_empty() {
            bail!("{flag} must not be empty");
        }
    }
    let c = Changes {
        state: Some("escalated".into()),
        note: Some(block_note(blocked, resolver, resume)),
        escalation_class: Some(class.into()),
        ..Default::default()
    };
    set_task(conn, actor, id, &c)
}

/// Corrects a task's escalation class and/or its workload; latest wins. The class
/// applies to the latest escalation episode, or to the 1-based `episode` (in
/// event order; see `axe task log`), which is recorded as `episode=N`.
pub fn classify(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    escalation: Option<&str>,
    workload: Option<&str>,
    episode: Option<i64>,
) -> Result<()> {
    if escalation.is_none() && workload.is_none() {
        bail!("classify needs an escalation class or a workload");
    }
    if episode.is_some() && escalation.is_none() {
        bail!("an episode needs an escalation class");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    get_task_in(&tx, id)?.with_context(|| format!("task {id} not found"))?;
    if let Some(class) = escalation {
        validate_escalation_class(class)?;
        let episodes: i64 = tx.query_row(
            "SELECT COUNT(*) FROM events WHERE task_id = ?1 AND (
               (kind = 'state' AND to_value = 'escalated' AND from_value IS NOT 'escalated')
               OR (kind = 'created' AND body LIKE 'state=escalated%'))",
            [id],
            |r| r.get(0),
        )?;
        if episodes == 0 {
            bail!("task {id} has never been escalated");
        }
        let body = match episode {
            Some(n) if !(1..=episodes).contains(&n) => {
                bail!("task {id} has escalation episodes 1..={episodes}, not {n}")
            }
            Some(n) => Some(format!("episode={n}")),
            None => None,
        };
        write_event(
            &tx,
            actor,
            id,
            "escalation_class",
            None,
            Some(class),
            body.as_deref(),
        )?;
    }
    if let Some(w) = workload {
        validate_workload(w)?;
        write_event(&tx, actor, id, "workload", None, Some(w), None)?;
    }
    tx.execute(
        "UPDATE tasks SET updated_at = ?1 WHERE id = ?2",
        params![now(), id],
    )?;
    tx.commit()?;
    Ok(())
}

/// Appends a `note` or `artifact` event.
pub fn append(conn: &mut Connection, actor: &Actor, id: i64, kind: &str, body: &str) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    get_task_in(&tx, id)?.with_context(|| format!("task {id} not found"))?;
    write_event(&tx, actor, id, kind, None, None, Some(body))?;
    tx.execute(
        "UPDATE tasks SET updated_at = ?1 WHERE id = ?2",
        params![now(), id],
    )?;
    tx.commit()?;
    Ok(())
}

/// An approval refused because the caller is a live node session.
#[derive(Debug)]
pub struct Forbidden(pub String);

impl std::fmt::Display for Forbidden {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Forbidden {}

fn single_word(name: &str, v: &str) -> Result<()> {
    if v.is_empty() || v.chars().any(char::is_whitespace) {
        bail!("{name} must be a non-empty single word, got {v:?}");
    }
    Ok(())
}

/// Records an `approval` event on a blocked or escalated task and resumes it as
/// pending, in one transaction. The agent still re-checks every invariant against
/// the approved sha and scope; approval only records the owner's decision. The
/// dispatcher, dispatched agents, and any session belonging to an open run are
/// refused with [`Forbidden`]; this is a guardrail, not a security boundary.
///
/// A bot approves with `approval_ref`, the owner message or press it acts on,
/// recorded as given (`ref=<ref>`) and not verified: approval is an intent
/// record, and who may change the task is the server's owned-work gate (store
/// doc harvis/docs/decisions/axe-channel-approvals.md).
pub fn approve(
    conn: &mut Connection,
    actor: &Actor,
    id: i64,
    sha: &str,
    scope: &str,
    note: Option<&str>,
    approval_ref: Option<&str>,
) -> Result<()> {
    if matches!(actor.name.as_str(), "agent" | "dispatcher")
        || actor
            .session
            .as_deref()
            .is_some_and(|s| s.starts_with("dispatch:"))
    {
        return Err(Forbidden("the node and dispatched agents cannot approve".into()).into());
    }
    let approval_ref = approval_ref.map(str::trim).filter(|r| !r.is_empty());
    if actor.name.starts_with("bot:") && approval_ref.is_none() {
        return Err(Forbidden(format!(
            "{} approves only with --approval-ref <the owner message or press id it acts on>",
            actor.name
        ))
        .into());
    }
    if approval_ref.is_some_and(|r| r.contains(['\n', '\r'])) {
        bail!("approval ref must be one line");
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if let Some(s) = &actor.session {
        let live: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM runs WHERE ended_at IS NULL
               AND (session_id = ?1 OR claim = ?1))",
            [s],
            |r| r.get(0),
        )?;
        if live {
            return Err(Forbidden(format!(
                "session {s} is a running node session; dispatched agents cannot approve"
            ))
            .into());
        }
    }
    single_word("sha", sha)?;
    single_word("scope", scope)?;
    let task = get_task_in(&tx, id)?.with_context(|| format!("task {id} not found"))?;
    if !matches!(task.state.as_str(), "blocked" | "escalated") {
        bail!(
            "task {id} is {}; only blocked or escalated tasks can be approved",
            task.state
        );
    }
    let mut body = format!("sha={sha} scope={scope} by={}", actor.name);
    if let Some(r) = approval_ref {
        body.push_str(" ref=");
        body.push_str(r);
    }
    if let Some(n) = note.filter(|n| !n.is_empty()) {
        body.push('\n');
        body.push_str(n);
    }
    write_event(&tx, actor, id, "approval", None, None, Some(&body))?;
    let c = Changes {
        state: Some("pending".into()),
        ..Default::default()
    };
    apply_changes(&tx, actor, id, &c, None)?;
    tx.commit()?;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize)]
pub enum Claim {
    Claimed(Box<Task>),
    /// The oldest ready task hit max_runs and was escalated instead.
    Blocked(i64),
    None,
}

/// Atomically claims the oldest ready task: pending with every prerequisite done,
/// checked in the same transaction as the claim. Tasks still waiting on
/// prerequisites are skipped, so they use no run budget and never hold back ready
/// work. With `max_runs`, a ready task whose runs already reached the limit is
/// escalated rather than claimed.
pub fn claim(
    conn: &mut Connection,
    actor: &Actor,
    by: &str,
    max_runs: Option<i64>,
) -> Result<Claim> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = claim_in(&tx, actor, Pick::Oldest, by, max_runs)?;
    tx.commit()?;
    Ok(result)
}

/// Which ready task [`claim_in`] takes.
#[derive(Debug, Clone, Copy)]
pub enum Pick {
    /// The oldest ready task.
    Oldest,
    /// This task, if it is still ready (a [`ready_heads`] entry).
    Task(i64),
}

pub fn claim_in(
    tx: &Transaction,
    actor: &Actor,
    pick: Pick,
    by: &str,
    max_runs: Option<i64>,
) -> Result<Claim> {
    let Some((id, runs)) = oldest_ready(tx, pick)? else {
        return Ok(Claim::None);
    };
    if let Some(max) = max_runs.filter(|m| runs >= *m) {
        let c = Changes {
            state: Some("escalated".into()),
            note: Some(block_note(
                &format!("max_runs exceeded ({runs} >= {max})"),
                "ops: review the run history and decide whether more runs are warranted",
                &format!("axe task set {id} --reset-runs --state pending"),
            )),
            ..Default::default()
        };
        apply_changes(tx, actor, id, &c, None)?;
        return Ok(Claim::Blocked(id));
    }
    let claimed: Option<i64> = tx
        .query_row(
            "UPDATE tasks SET state = 'in_progress', claimed_by = ?1, runs = runs + 1, updated_at = ?2,
               not_before = NULL
             WHERE id = ?3 AND state = 'pending' RETURNING id",
            params![by, now(), id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(id) = claimed else {
        return Ok(Claim::None);
    };
    write_event(tx, actor, id, "claimed", Some("pending"), Some(by), None)?;
    let task = get_task_in(tx, id)?.context("claimed task vanished")?;
    Ok(Claim::Claimed(Box::new(task)))
}

/// The oldest ready task (id, runs) `pick` allows, as `claim_in` would take it.
fn oldest_ready(tx: &Transaction, pick: Pick) -> Result<Option<(i64, i64)>> {
    let task = match pick {
        Pick::Oldest => None,
        Pick::Task(t) => Some(t),
    };
    Ok(tx
        .query_row(
            &format!(
                "SELECT id, runs FROM tasks WHERE state = 'pending' AND (?1 IS NULL OR id = ?1)
                   AND {NO_UNMET} AND {AWAKE}
                   AND (?1 IS NOT NULL OR NOT EXISTS (SELECT 1 FROM work_leases l
                     WHERE l.work_kind = 'task' AND l.work_id = CAST(tasks.id AS TEXT)))
                   ORDER BY id LIMIT 1"
            ),
            params![task],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// The next ready task of one owner, as [`ready_heads`] lists it: what the
/// node needs to resolve its run limits before claiming it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ready {
    pub id: i64,
    pub owner: Option<String>,
    /// The task's labels.
    pub labels: Vec<String>,
}

/// One ready task (pending, prerequisites done, awake, no work lease) per
/// owner, the oldest, in admission order: owners with the fewest tasks in
/// progress first, ties by the oldest ready task, so one owner's backlog
/// cannot hold back another's work. Unowned tasks share one queue, first in
/// first out. A leased task (its run still ending, or pushed to a node) is
/// not its owner's head: the owner's next ready task is, so one task cannot
/// hold back the rest of its owner's queue.
pub fn ready_heads(conn: &Connection) -> Result<Vec<Ready>> {
    let mut stmt = conn.prepare(&format!(
        "WITH heads AS (
           SELECT COALESCE(owner, '') AS who, MIN(id) AS id FROM tasks
           WHERE state = 'pending' AND {NO_UNMET} AND {AWAKE}
             AND NOT EXISTS (SELECT 1 FROM work_leases l
               WHERE l.work_kind = 'task' AND l.work_id = CAST(tasks.id AS TEXT))
           GROUP BY who)
         SELECT t.id, t.owner, t.labels FROM heads h JOIN tasks t ON t.id = h.id
         ORDER BY (SELECT COUNT(*) FROM tasks r
                   WHERE r.state = 'in_progress' AND COALESCE(r.owner, '') = h.who), h.id"
    ))?;
    let rows = stmt.query_map([], |r| {
        let labels: String = r.get(2)?;
        Ok(Ready {
            id: r.get(0)?,
            owner: r.get(1)?,
            labels: serde_json::from_str(&labels).unwrap_or_default(),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Ready pending tasks (no unmet prerequisite, awake) owned by a bot:
/// `(bot name, task id)` in id order.
pub fn ready_bot_owned(conn: &Connection) -> Result<Vec<(String, i64)>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT substr(owner, 5), id FROM tasks WHERE state = 'pending' AND owner LIKE 'bot:%'
           AND {NO_UNMET} AND {AWAKE} ORDER BY id"
    ))?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn in_progress_claims(conn: &Connection, prefix: &str) -> Result<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, claimed_by FROM tasks
         WHERE state = 'in_progress' AND substr(claimed_by, 1, length(?1)) = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map([prefix], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// The one agent session a task resumes across runs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub agent: String,
    pub session_id: String,
    pub resume_count: u64,
}

pub fn session(conn: &Connection, task: i64) -> Result<Option<Session>> {
    Ok(conn
        .query_row(
            "SELECT agent, session_id, resume_count FROM sessions WHERE task_id = ?1",
            [task],
            |r| {
                Ok(Session {
                    agent: r.get(0)?,
                    session_id: r.get(1)?,
                    resume_count: r.get(2)?,
                })
            },
        )
        .optional()?)
}

pub fn save_session(conn: &Connection, task: i64, s: &Session) -> Result<()> {
    conn.execute(
        "INSERT INTO sessions (task_id, agent, session_id, resume_count) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(task_id) DO UPDATE SET agent = excluded.agent,
           session_id = excluded.session_id, resume_count = excluded.resume_count",
        params![task, s.agent, s.session_id, s.resume_count],
    )?;
    Ok(())
}

pub fn delete_session(conn: &Connection, task: i64) -> Result<()> {
    conn.execute("DELETE FROM sessions WHERE task_id = ?1", [task])?;
    Ok(())
}

/// One node run (one spawned agent process).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "Run"))]
pub struct RunRecord {
    pub id: i64,
    pub task_id: i64,
    pub agent: String,
    pub mode: String,
    pub session_id: Option<String>,
    pub claim: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub exit_code: Option<i32>,
    /// Why the run ended: `exit`, `signal`, `drain`, `kill`,
    /// `node_stopped`, `reconciled`, `spawn_failed` or `settled`
    /// (`END_REASONS`); null while it runs or for a run that ended before
    /// schema v55.
    pub end_reason: Option<String>,
    pub log_path: String,
    pub current_activity: Option<String>,
    pub last_activity_at: Option<String>,
    pub live: bool,
}

impl RunRecord {
    fn from_row(r: &Row) -> rusqlite::Result<Self> {
        let ended_at: Option<String> = r.get("ended_at")?;
        Ok(RunRecord {
            id: r.get("id")?,
            task_id: r.get("task_id")?,
            agent: r.get("agent")?,
            mode: r.get("mode")?,
            session_id: r.get("session_id")?,
            claim: r.get("claim")?,
            started_at: r.get("started_at")?,
            live: ended_at.is_none(),
            ended_at,
            exit_code: r.get("exit_code")?,
            end_reason: r.get("end_reason")?,
            log_path: r.get("log_path")?,
            current_activity: r.get("current_activity")?,
            last_activity_at: r.get("last_activity_at")?,
        })
    }
}

pub struct NewRun<'a> {
    pub task_id: i64,
    pub agent: &'a str,
    pub mode: &'a str,
    pub session_id: Option<&'a str>,
    pub claim: &'a str,
    pub log_path: &'a str,
}

pub fn insert_run(conn: &Connection, r: &NewRun) -> Result<i64> {
    conn.execute(
        "INSERT INTO runs (task_id, agent, mode, session_id, claim, started_at, log_path)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            r.task_id,
            r.agent,
            r.mode,
            r.session_id,
            r.claim,
            now(),
            r.log_path
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// Why a task run ended (`runs.end_reason`):
/// - `exit`: the agent process exited with a code (`exit_code`).
/// - `signal`: it died of a signal axe did not send (a crash, the OOM
///   killer, a kill from outside axe).
/// - `drain`: a node rollout drain cut it at the drain deadline; it resumes
///   in the same session.
/// - `kill`: an abort request killed it.
/// - `node_stopped`: its node stopped (SIGTERM, a service restart) and
///   killed it.
/// - `reconciled`: its node went away without reporting it (a node crash,
///   a removed node); the server ended it on reconciliation.
/// - `spawn_failed`: the process never started (no run token, spawn error).
/// - `settled`: the session handed its task back (out of `in_progress`) and
///   wrote its final result, but its process stayed alive (children it left
///   behind); the node stopped it so the task's lease is released.
pub const END_REASONS: [&str; 8] = [
    "exit",
    "signal",
    "drain",
    "kill",
    "node_stopped",
    "reconciled",
    "spawn_failed",
    "settled",
];

/// Marks a run ended; a known `session_id` replaces the stored one. Its
/// end reason is `exit` with a code, else `signal`.
pub fn end_run(
    conn: &Connection,
    id: i64,
    exit_code: Option<i32>,
    session_id: Option<&str>,
) -> Result<()> {
    let reason = if exit_code.is_some() {
        "exit"
    } else {
        "signal"
    };
    end_run_with(conn, id, exit_code, session_id, reason)
}

/// [`end_run`] with its [`END_REASONS`] entry.
pub fn end_run_with(
    conn: &Connection,
    id: i64,
    exit_code: Option<i32>,
    session_id: Option<&str>,
    reason: &str,
) -> Result<()> {
    if !END_REASONS.contains(&reason) {
        bail!("unknown run end reason {reason}");
    }
    conn.execute(
        "UPDATE runs SET ended_at = ?1, exit_code = ?2, session_id = COALESCE(?3, session_id),
           end_reason = ?5 WHERE id = ?4",
        params![now(), exit_code, session_id, id, reason],
    )?;
    Ok(())
}

pub fn set_run_activity(conn: &Connection, id: i64, activity: &str) -> Result<()> {
    conn.execute(
        "UPDATE runs SET current_activity = ?1, last_activity_at = ?2 WHERE id = ?3",
        params![activity, now(), id],
    )?;
    Ok(())
}

/// Ends the open task runs of node `id` and those no node owns (end reason
/// `reconciled`); returns each ended run's id, task and claim.
pub fn end_node_runs(conn: &Connection, id: &str) -> Result<Vec<(i64, i64, String)>> {
    let runs: Vec<(i64, i64, String)> = conn
        .prepare(
            "SELECT id, task_id, claim FROM runs WHERE ended_at IS NULL AND id NOT IN
               (SELECT run_id FROM dispatch_runs WHERE dispatcher != ?1) ORDER BY id",
        )?
        .query_map([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (run, _, _) in &runs {
        conn.execute(
            "UPDATE runs SET ended_at = ?1, end_reason = 'reconciled' WHERE id = ?2",
            params![now(), run],
        )?;
    }
    Ok(runs)
}

#[derive(Debug, Default)]
pub struct RunFilter {
    pub task: Option<i64>,
    pub live: bool,
    pub limit: i64,
}

/// Runs, newest first.
pub fn list_runs(conn: &Connection, f: &RunFilter) -> Result<Vec<RunRecord>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM runs WHERE (?1 IS NULL OR task_id = ?1) AND (NOT ?2 OR ended_at IS NULL)
         ORDER BY id DESC LIMIT ?3",
    )?;
    let rows = stmt.query_map(params![f.task, f.live, f.limit], RunRecord::from_row)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Resolve exactly one recorded attempt, never a client path.
pub fn get_run(conn: &Connection, id: i64) -> Result<RunRecord> {
    conn.query_row(
        "SELECT * FROM runs WHERE id = ?1",
        [id],
        RunRecord::from_row,
    )
    .optional()?
    .with_context(|| format!("run {id} not found"))
}

/// Older dispatchers could reuse a path after resetting a task's run budget.
pub fn run_log_reused(conn: &Connection, run: &RunRecord) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM runs WHERE log_path = ?1 AND id > ?2)",
        params![run.log_path, run.id],
        |r| r.get(0),
    )?)
}

/// The node that owns run `run` (`dispatch_runs`), if any.
pub fn run_owner(conn: &Connection, run: i64) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT dispatcher FROM dispatch_runs WHERE run_id=?1",
            [run],
            |r| r.get(0),
        )
        .optional()?)
}

/// Writes an event on task `task` when it exists; whether it did.
pub fn event_if_task(
    conn: &Connection,
    actor: &Actor,
    task: i64,
    kind: &str,
    to: Option<&str>,
    body: &str,
) -> Result<bool> {
    let tx = conn.unchecked_transaction()?;
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?1)",
        [task],
        |r| r.get(0),
    )?;
    if exists {
        write_event(&tx, actor, task, kind, None, to, Some(body))?;
        tx.commit()?;
    }
    Ok(exists)
}

/// Whether `e` is a database error (an HTTP 500, not the caller's fault).
pub fn is_sql_error(e: &anyhow::Error) -> bool {
    e.downcast_ref::<rusqlite::Error>().is_some()
}

/// Maps an agent session id (or a node claim used as AXE_SESSION) to its task.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfo {
    pub session_id: String,
    pub task_id: i64,
    pub agent: String,
    pub run: Option<RunRecord>,
}

/// Agent sessions of this server for log retention (`retention.rs`):
/// `(resumable, known)`. Resumable: those of tasks not done (stored or of
/// any of their runs), of bots and of live runs; their transcripts stay.
/// Known: every session a task or bot run had; a transcript of any other
/// session (the owner's own CLI use) is never pruned.
pub fn retention_sessions(conn: &Connection) -> Result<(Vec<String>, Vec<String>)> {
    let ids = |sql: &str| -> Result<Vec<String>> {
        let mut stmt = conn.prepare(sql)?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids.into_iter().filter(|s| !s.is_empty()).collect())
    };
    let resumable = ids(
        "SELECT s.session_id FROM sessions s JOIN tasks t ON t.id = s.task_id
           WHERE t.state != 'done'
         UNION SELECT r.session_id FROM runs r JOIN tasks t ON t.id = r.task_id
           WHERE r.session_id IS NOT NULL AND (t.state != 'done' OR r.ended_at IS NULL)
         UNION SELECT session_id FROM bots WHERE session_id IS NOT NULL
         UNION SELECT session_id FROM bot_contexts WHERE session_id IS NOT NULL
         UNION SELECT session_id FROM bot_runs
           WHERE session_id IS NOT NULL AND ended_at IS NULL
         ORDER BY 1",
    )?;
    let known = ids("SELECT session_id FROM runs WHERE session_id IS NOT NULL
         UNION SELECT session_id FROM bot_runs WHERE session_id IS NOT NULL
         UNION SELECT session_id FROM sessions
         ORDER BY 1")?;
    Ok((resumable, known))
}

pub fn find_session(conn: &Connection, session_id: &str) -> Result<Option<SessionInfo>> {
    let run = conn
        .query_row(
            "SELECT * FROM runs WHERE session_id = ?1 OR claim = ?1 ORDER BY id DESC LIMIT 1",
            [session_id],
            RunRecord::from_row,
        )
        .optional()?;
    if let Some(run) = run {
        return Ok(Some(SessionInfo {
            session_id: session_id.to_string(),
            task_id: run.task_id,
            agent: run.agent.clone(),
            run: Some(run),
        }));
    }
    Ok(conn
        .query_row(
            "SELECT task_id, agent FROM sessions WHERE session_id = ?1 LIMIT 1",
            [session_id],
            |r| {
                Ok(SessionInfo {
                    session_id: session_id.to_string(),
                    task_id: r.get(0)?,
                    agent: r.get(1)?,
                    run: None,
                })
            },
        )
        .optional()?)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Count {
    /// Derived task `status` (dependency waits count as blocked).
    pub state: String,
    pub count: i64,
}

/// A held or dependency-waiting task in the ops queue.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueItem {
    #[serde(flatten)]
    pub task: Task,
    /// `hold`: stored blocked or escalated; only escalated is actionable.
    /// `dependency`: pending and only waiting on prerequisites in `waiting_on`; it
    /// becomes ready on its own when they are done, so no ops decision is needed.
    pub kind: String,
    pub actionable: bool,
    /// Actor that last moved the task to blocked.
    pub blocked_by: Option<String>,
    pub blocked_at: Option<String>,
    /// Latest note since the task last blocked (else the latest note).
    pub blocker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Overview {
    pub counts: Vec<Count>,
    /// Every blocked or escalated task: stored holds
    /// (`kind` hold, actionable by ops) and pending tasks waiting on prerequisites
    /// (`kind` dependency, not actionable). Ready, running and done tasks are excluded.
    pub ops_queue: Vec<QueueItem>,
    /// Live node runs.
    pub running: i64,
}

fn queue_item(conn: &Connection, task: Task) -> Result<QueueItem> {
    if !matches!(task.state.as_str(), "blocked" | "escalated") {
        // A dependency wait: the reason is the unfinished prerequisites themselves
        // (`waiting_on`, `deps`), never a free-text note.
        return Ok(QueueItem {
            kind: "dependency".into(),
            actionable: false,
            task,
            blocked_by: None,
            blocked_at: None,
            blocker: None,
        });
    }
    let blocked: Option<(i64, String, String)> = conn
        .query_row(
            "SELECT id, actor, at FROM events WHERE task_id = ?1 AND kind = 'state'
               AND to_value = ?2 ORDER BY id DESC LIMIT 1",
            params![task.id, task.state],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let since = blocked.as_ref().map_or(0, |b| b.0);
    let note = |since: i64| -> Result<Option<String>> {
        Ok(conn
            .query_row(
                "SELECT body FROM events WHERE task_id = ?1 AND kind = 'note' AND id > ?2
                 ORDER BY id DESC LIMIT 1",
                params![task.id, since],
                |r| r.get(0),
            )
            .optional()?)
    };
    let blocker = match note(since)? {
        Some(n) => Some(n),
        None => note(0)?,
    };
    let (blocked_by, blocked_at) = blocked.map_or((None, None), |b| (Some(b.1), Some(b.2)));
    Ok(QueueItem {
        kind: "hold".into(),
        actionable: task.state == "escalated",
        task,
        blocked_by,
        blocked_at,
        blocker,
    })
}

pub fn overview(conn: &Connection) -> Result<Overview> {
    let mut stmt = conn.prepare(&format!(
        "SELECT status, COUNT(*) FROM (SELECT {} FROM tasks) GROUP BY status ORDER BY status",
        task_cols()
    ))?;
    let counts = stmt
        .query_map([], |r| {
            Ok(Count {
                state: r.get(0)?,
                count: r.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let blocked = query_tasks(
        conn,
        &format!(
            "SELECT * FROM (SELECT {} FROM tasks) WHERE status IN ('blocked', 'escalated') ORDER BY id",
            task_cols()
        ),
        [],
    )?;
    let ops_queue = blocked
        .into_iter()
        .map(|t| queue_item(conn, t))
        .collect::<Result<_>>()?;
    let running = conn.query_row(
        "SELECT COUNT(*) FROM runs WHERE ended_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    Ok(Overview {
        counts,
        ops_queue,
        running,
    })
}

/// Test helper: creates bot `name` when it does not exist, so work can
/// name it as its owner (`bot:<name>`).
#[cfg(test)]
pub(crate) fn test_bot(c: &mut Connection, name: &str) -> String {
    if crate::bot::id_of(c, name).unwrap().is_none() {
        let b: crate::bot::NewBot =
            serde_json::from_value(serde_json::json!({ "name": name })).unwrap();
        crate::bot::create(c, &Actor::new("human"), &b, 0).unwrap();
    }
    format!("bot:{name}")
}

/// Test helper: a pending task owned by bot `ops` ([`test_bot`]).
#[cfg(test)]
pub(crate) fn test_task(c: &mut Connection, actor: &Actor, title: &str) -> i64 {
    let owner = test_bot(c, "ops");
    add_task_full(
        c,
        actor,
        &NewTask {
            agent: None,
            title,
            detail: "",
            state: "pending",
        },
        &[],
        None,
        None,
        &Fields {
            owner: Some(owner),
            ..Default::default()
        },
    )
    .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The WAL split: readers see the writer's commits, never write, and
    /// never wait for the writer.
    #[test]
    fn db_readers_see_commits_refuse_writes_and_skip_the_writer_lock() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open(&dir.path().join("t.db"), READERS).unwrap();
        let id = add(&mut db.write().0);
        let title: String = db
            .read()
            .0
            .query_row("SELECT title FROM tasks WHERE id=?1", [id], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "t");
        let write = db
            .read()
            .0
            .execute("UPDATE tasks SET title='x' WHERE id=?1", [id])
            .map_err(anyhow::Error::from)
            .context("update");
        assert!(is_read_only_error(&write.unwrap_err()));
        let sync: i64 = db
            .write()
            .0
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .unwrap();
        assert_eq!(sync, 1, "synchronous = NORMAL");
        // A held writer (a long write) does not hold up reads, even all of
        // the readers at once.
        let writer = db.write().0;
        let readers: Vec<_> = (0..READERS).map(|_| db.read()).collect();
        for (conn, waited) in &readers {
            assert!(waited.as_millis() < 100);
            let n: i64 = conn
                .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 1);
        }
        drop((writer, readers));
        assert!(!is_read_only_error(&anyhow::anyhow!("other")));
    }

    /// `[server] db_cache_mib` reaches SQLite: the writer gets it, each
    /// reader half (task 3548).
    #[test]
    fn db_page_caches_follow_the_server_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let (writer_kib, reader_kib) = crate::config::ServerConfig::default().db_cache_kib();
        assert_eq!((writer_kib, reader_kib), (-16 * 1024, -8 * 1024));
        let cfg = crate::config::Config::parse("[server]\ndb_cache_mib = 4\n").unwrap();
        assert_eq!(cfg.server.db_cache_kib(), (-4 * 1024, -2 * 1024));
        assert!(crate::config::Config::parse("[server]\ndb_cache_mib = 0\n").is_err());
        let db = Db::with_writer(
            open_cached(&path, writer_kib).unwrap(),
            &path,
            READERS,
            reader_kib,
        )
        .unwrap();
        let cache =
            |c: &Connection| -> i64 { c.query_row("PRAGMA cache_size", [], |r| r.get(0)).unwrap() };
        assert_eq!(cache(&db.write().0), writer_kib);
        let readers: Vec<_> = (0..READERS).map(|_| db.read()).collect();
        for (conn, _) in &readers {
            assert_eq!(cache(conn), reader_kib);
        }
    }

    fn add(c: &mut Connection) -> i64 {
        test_task(c, &Actor::new("human"), "t")
    }

    /// The streamed list is the `list_tasks` array byte for byte; the
    /// summary drops `detail` and, from a cursor, sends only changed tasks
    /// and their dependency neighbours (task 3549).
    #[test]
    fn task_list_streams_slim_rows_and_deltas() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = open(&dir.path().join("t.db")).unwrap();
        let human = Actor::new("human");
        let (a, b, d) = (add(&mut c), add(&mut c), add(&mut c));
        edit_deps(&mut c, &human, d, &[a], &[]).unwrap();
        let set = |c: &mut Connection, id: i64, ch: Changes| {
            let tx = c.transaction().unwrap();
            apply_changes(&tx, &human, id, &ch, None).unwrap();
            tx.commit().unwrap();
        };
        set(
            &mut c,
            b,
            Changes {
                detail: Some("long spec".into()),
                ..Default::default()
            },
        );
        set(
            &mut c,
            b,
            Changes {
                state: Some("done".into()),
                ..Default::default()
            },
        );
        let all = Filter {
            include_done: true,
            ..Default::default()
        };
        let write = |c: &Connection, f: &Filter, shape, since| {
            let mut out = vec![];
            write_task_list(c, f, shape, since, &mut out).unwrap();
            out
        };
        for f in [&all, &Filter::default()] {
            assert_eq!(
                write(&c, f, ListShape::Full, None),
                serde_json::to_vec(&list_tasks(&c, f).unwrap()).unwrap()
            );
        }
        let summary = |c: &Connection, since| -> TaskList {
            serde_json::from_slice(&write(c, &all, ListShape::Summary, since)).unwrap()
        };
        let whole = summary(&c, None);
        assert!(whole.full);
        assert_eq!(
            whole.tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
            [a, b, d]
        );
        let raw = String::from_utf8(write(&c, &all, ListShape::Summary, None)).unwrap();
        assert!(!raw.contains("detail") && !raw.contains("long spec"));
        assert_eq!(whole.tasks[2].waiting_on, [a]);
        assert_eq!(whole.tasks[0].deps.blocks[0].id, d);
        // Nothing changed since the cursor: an empty delta.
        let none = summary(&c, Some(whole.cursor));
        assert!(!none.full && none.tasks.is_empty());
        assert_eq!(none.cursor, whole.cursor);
        // A prerequisite finishing: itself and its dependent (waiting_on).
        set(
            &mut c,
            a,
            Changes {
                state: Some("done".into()),
                ..Default::default()
            },
        );
        let delta = summary(&c, Some(whole.cursor));
        assert!(!delta.full && delta.cursor > whole.cursor);
        assert_eq!(delta.tasks.iter().map(|t| t.id).collect::<Vec<_>>(), [a, d]);
        assert!(delta.tasks[1].waiting_on.is_empty());
        assert_eq!(delta.tasks[1].deps.blocked_by[0].state, "done");
        // An edge removed: both ends, though the edge is gone.
        let cursor = delta.cursor;
        edit_deps(&mut c, &human, d, &[], &[a]).unwrap();
        let delta = summary(&c, Some(cursor));
        assert_eq!(delta.tasks.iter().map(|t| t.id).collect::<Vec<_>>(), [a, d]);
        assert!(delta.tasks[0].deps.blocks.is_empty());
        // A cursor this database never reached gets the whole list.
        let ahead = summary(&c, Some(delta.cursor + 100));
        assert!(ahead.full && ahead.tasks.len() == 3);
        // Search reads the details the rows leave out.
        assert_eq!(search_task_ids(&c, &all, "LONG Spec").unwrap(), [b]);
        assert_eq!(search_task_ids(&c, &all, "").unwrap(), [a, b, d]);
    }

    fn hold(c: &mut Connection, id: i64, note: &str) {
        let tx = c.transaction().unwrap();
        let changes = Changes {
            state: Some("pending".into()),
            not_before: Some("+3600s".into()),
            note: Some(note.into()),
            ..Default::default()
        };
        apply_changes(&tx, &Actor::new("dispatcher"), id, &changes, None).unwrap();
        tx.commit().unwrap();
    }

    fn wake(c: &mut Connection) -> Vec<i64> {
        wake_held(c, &Actor::new("server")).unwrap()
    }

    /// Only a task the node held for a healthy runtime, and not touched
    /// since, is woken; its wake time is cleared and the wake is recorded.
    #[test]
    fn wake_held_wakes_only_tasks_held_for_a_healthy_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = open(&dir.path().join("t.db")).unwrap();
        let held = add(&mut c);
        let other = add(&mut c); // delayed by the owner, no hold note
        let moved = add(&mut c); // held, then rescheduled by the owner
        let note = format!("{HELD_NOTE}, retrying in 3600s: codex-1 limited");
        hold(&mut c, held, &note);
        hold(&mut c, other, "see you later");
        hold(&mut c, moved, &note);
        let tx = c.transaction().unwrap();
        let later = Changes {
            not_before: Some("+7200s".into()),
            ..Default::default()
        };
        apply_changes(&tx, &Actor::new("owner"), moved, &later, None).unwrap();
        tx.commit().unwrap();

        assert_eq!(wake(&mut c), [held]);
        let t = get_task(&c, held).unwrap();
        assert_eq!((t.state.as_str(), t.not_before), ("pending", None));
        assert!(get_task(&c, other).unwrap().not_before.is_some());
        assert!(get_task(&c, moved).unwrap().not_before.is_some());
        // Nothing left to wake.
        assert!(wake(&mut c).is_empty());
    }
}
