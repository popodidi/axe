use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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

pub const SCHEMA_VERSION: i64 = 69;
/// The oldest schema this build opens ([`open`]).
const SCHEMA_FLOOR: i64 = 50;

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

pub(crate) fn has_column(tx: &Transaction, table: &str, col: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, col],
        |r| r.get(0),
    )?)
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

/// Every table after the base schema, then every migration above
/// [`SCHEMA_FLOOR`], in order. Each step is idempotent (it checks before it
/// adds or rebuilds), so a fresh database and every version from the floor
/// on run the same chain. The base schemas declare at least the floor's
/// columns.
fn migrate_chain(tx: &Transaction) -> Result<()> {
    tx.execute_batch(crate::routine::SCHEMA)?;
    tx.execute_batch(crate::rule::SCHEMA)?;
    tx.execute_batch(crate::bot::SCHEMA)?;
    // v60's table, early: every bot read names it (`bot::BOT_COLS`).
    tx.execute_batch(crate::node_bind::BOT_NODES)?;
    tx.execute_batch(crate::usage::SCHEMA)?;
    tx.execute_batch(crate::goal::SCHEMA)?;
    tx.execute_batch(crate::repo::SCHEMA)?;
    tx.execute_batch(crate::service::SCHEMA)?;
    tx.execute_batch(crate::node_metrics::SCHEMA)?;
    tx.execute_batch(crate::board::SCHEMA)?;
    tx.execute_batch(crate::tunnel::SCHEMA)?;
    tx.execute_batch(crate::channels::SCHEMA)?;
    tx.execute_batch(crate::iam::SCHEMA)?;
    crate::iam::seed(tx)?;
    tx.execute_batch(crate::bot_context::SCHEMA)?;
    tx.execute_batch(crate::doc_comment::SCHEMA)?;
    tx.execute_batch(crate::node_bind::SCHEMA)?;
    // v52: threads and two-member chats.
    crate::messaging::migrate(tx)?;
    // v51: every bot lives on a node (task 3574).
    crate::node_bind::migrate_place_bots(tx)?;
    // v53: node metadata and identity, per-node metrics (store doc
    // harvis/docs/decisions/axe-multi-node-ux.md).
    crate::node_bind::migrate_meta(tx)?;
    crate::node_metrics::migrate_per_node(tx)?;
    // v54: principal-owned subscriptions and the notification log (store
    // doc harvis/docs/decisions/axe-desktop-notifications-design.md).
    tx.execute_batch(crate::notification::SCHEMA)?;
    crate::bot::migrate_principals(tx)?;
    // v55: why each task run ended (task 3764).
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
    // v65: columns nothing reads (one-way).
    for (table, col) in [
        ("bots", "heartbeat_seconds"),
        ("bots", "glossary"),
        ("board_views", "keyboard"),
    ] {
        if has_column(tx, table, col)? {
            tx.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {col}"))?;
        }
    }
    // v66: find prior slots and the Telegram copy of a Desktop retro
    // without scanning either message history.
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS chat_retros ON chat_messages(sender,id)
           WHERE json_type(flags,'$.retro')='object';
         CREATE INDEX IF NOT EXISTS telegram_retros ON bot_messages(bot_id,id)
           WHERE direction='out' AND json_type(flags,'$.retro')='object';
         CREATE INDEX IF NOT EXISTS retro_mirror ON bot_messages(json_extract(flags,'$.retro.desktop'))
           WHERE json_type(flags,'$.retro.desktop')='integer';",
    )?;
    // v67: the log of TCP and shell sessions (additive).
    tx.execute_batch(crate::tunnel_session::SCHEMA)?;
    // v68: the owner's pins, with Pulse in them (additive).
    crate::pin::migrate(tx)?;
    // v69: the group of each notification (additive).
    crate::notification::inbox::migrate(tx)?;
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

/// Page cache of every connection [`open`] makes, in KiB (as negative
/// `cache_size`). The server sizes its own with [`open_cached`].
const PAGE_CACHE_KIB: i64 = -64 * 1024;

/// How long a statement waits for another connection's lock.
const BUSY_WAIT: Duration = Duration::from_secs(5);

/// How long a migration waits for the write lock. Litestream keeps it for a
/// whole snapshot of the database, which can take longer than [`BUSY_WAIT`].
const MIGRATION_LOCK_WAIT: Duration = Duration::from_secs(30);

/// The migration's transaction, with the write lock taken before its first
/// read. A transaction that has read cannot wait for the lock: its first
/// write fails at once, with SQLITE_BUSY while another connection holds the
/// lock and SQLITE_BUSY_SNAPSHOT once that one has committed.
fn begin_migration(conn: &Connection, wait: Duration) -> Result<Transaction<'_>> {
    conn.busy_timeout(wait)?;
    let tx =
        Transaction::new_unchecked(conn, TransactionBehavior::Immediate).with_context(|| {
            format!("schema migration not started: no write lock on the database within {wait:?}")
        })?;
    conn.busy_timeout(BUSY_WAIT)?;
    Ok(tx)
}

/// Opens the database: creates a fresh one at [`SCHEMA_VERSION`], or migrates
/// one from [`SCHEMA_FLOOR`] on in one transaction ([`migrate_chain`]). An
/// older one is refused before anything is written: v0.16 upgrades it first.
/// Going back to an older binary means restoring a backup taken before the
/// upgrade (`axe backup`).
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
    conn.busy_timeout(BUSY_WAIT)?;
    // Before the first write (the WAL switch), so a refused database stays
    // as it was.
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let empty: bool = conn.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks')",
        [],
        |r| r.get(0),
    )?;
    if version > SCHEMA_VERSION {
        bail!("database schema {version} is newer than supported {SCHEMA_VERSION}");
    }
    if !empty && version < SCHEMA_FLOOR {
        bail!(
            "database schema {version} is too old: this release upgrades schema {SCHEMA_FLOOR} \
             and newer. Start axe v0.16 on it once, then this release. The database is unchanged."
        );
    }
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // SQLite's default page cache is 2 MB: on a large database every scan
    // reads its pages again through syscalls. The server's reads touch tens
    // of MB (events, bot_events, tasks), so a bigger cache halves their CPU
    // (task 3138). Pages are allocated as used: small databases pay nothing.
    conn.pragma_update(None, "cache_size", cache_kib)?;
    if version == SCHEMA_VERSION {
        return Ok(conn);
    }
    if empty {
        let tx = begin_migration(&conn, MIGRATION_LOCK_WAIT)?;
        tx.execute_batch(SCHEMA)?;
        migrate_chain(&tx)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        return Ok(conn);
    }
    // SQLite drops columns by rebuilding tables. Disable FK enforcement outside the
    // transaction; retain child tables and validate before commit.
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let tx = begin_migration(&conn, MIGRATION_LOCK_WAIT)?;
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
    conn.busy_timeout(BUSY_WAIT)?;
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
    conn.busy_timeout(BUSY_WAIT)?;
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
    /// Derived: why it waits for its wake time, in the words of whoever set
    /// it or, for the node's own retries, in plain English. Only while that
    /// time is all it waits for ([`Task::waits_for_time`]). Plain text, in a
    /// list only its start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub wait_reason: Option<String>,
}

impl Task {
    /// Whether `"<id> <title> <detail>"` holds `q`, ignoring case: the task
    /// search ([`search_task_ids`], `axe task list --search`).
    pub fn matches(&self, q: &str) -> bool {
        search_hit(self.id, &self.title, &self.detail, &q.to_lowercase())
    }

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
            wait_reason: None,
        })
    }

    /// Eligible to claim: stored pending, every prerequisite done, and awake.
    pub fn ready(&self) -> bool {
        self.state == "pending" && self.waiting_on.is_empty() && !self.sleeping()
    }

    /// Whether a wake time is what it waits for: unfinished prerequisites
    /// come first, whatever its wake time.
    pub fn waits_for_time(&self) -> bool {
        self.state == "pending" && self.waiting_on.is_empty() && self.sleeping()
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

/// Actors that are not a person and own nothing by themselves
/// ([`legacy_owner`]): the node's task sessions (`agent`,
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

/// The owner a routine saved without one reads as, from whoever created it:
/// their bot, the creating task's owner, the person, else `human`. History
/// only: every new work item is owned by an active bot ([`work_owner`]).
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
        "no bots exist yet; create one first with 'axe bot add atlas'".into()
    } else {
        format!("active bots: {}", bots.join(", "))
    })
}

/// Asserts a work owner (task, goal, routine, service, tunnel): exactly
/// `bot:<name>` of an existing bot that is not archived. Nothing is coerced:
/// `atlas`, `human` and `none` are refused with what to pass instead.
pub fn check_work_owner(conn: &Connection, owner: &str) -> Result<()> {
    let Some(name) = owner.strip_prefix("bot:") else {
        bail!(
            "invalid owner {owner:?}: work must be owned by an active bot in the form bot:<name> (e.g. bot:atlas); \"human\" and \"none\" are not valid work owners"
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

/// Most seconds between a wake event and the note of the same change.
const SAME_CHANGE_SECONDS: i64 = 5;

/// [`Task::wait_reason`] of a task whose `waiting_on` is filled, from its
/// events: the note of the last `axe task wait` for this wake time, else the
/// note written with the change that set it.
fn wait_reason(conn: &Connection, t: &Task) -> Result<Option<String>> {
    let Some(until) = t.not_before.as_deref().filter(|_| t.waits_for_time()) else {
        return Ok(None);
    };
    let wake: Option<(i64, String, String)> = conn
        .prepare_cached(
            "SELECT id, at, actor FROM events
             WHERE task_id = ?1 AND kind = 'wake' AND to_value = ?2 ORDER BY id DESC LIMIT 1",
        )?
        .query_row(params![t.id, until], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()?;
    let Some((wake, at, by)) = wake else {
        return Ok(None);
    };
    let waiting = wait_note(until, "");
    let note: Option<String> = conn
        .prepare_cached(
            "SELECT body FROM events
             WHERE task_id = ?1 AND kind = 'note' AND id > ?2 AND substr(body, 1, length(?3)) = ?3
             ORDER BY id DESC LIMIT 1",
        )?
        .query_row(params![t.id, wake, waiting], |r| r.get(0))
        .optional()?;
    let reason = match note {
        Some(n) => n[waiting.len()..].to_string(),
        None => {
            let note: Option<String> = conn
                .prepare_cached(
                    "SELECT body FROM events
                     WHERE task_id = ?1 AND kind = 'note' AND id > ?2 AND actor = ?3 AND body IS NOT NULL
                       AND unixepoch(at) - unixepoch(?4) <= ?5
                     ORDER BY id LIMIT 1",
                )?
                .query_row(params![t.id, wake, by, at, SAME_CHANGE_SECONDS], |r| {
                    r.get(0)
                })
                .optional()?;
            match note {
                Some(n) if by == "dispatcher" => plain_retry(&n),
                n => n.unwrap_or_default(),
            }
        }
    };
    let reason = reason.trim();
    Ok((!reason.is_empty()).then(|| reason.to_string()))
}

/// The note of a timed [`wait`].
fn wait_note(until: &str, note: &str) -> String {
    format!("waiting until {until}: {note}")
}

/// What the node's note on a task it runs again later says, for a reader who
/// does not know its error classes. The error itself stays, in brackets.
fn plain_retry(note: &str) -> String {
    use crate::failure::{AUTH_INVALID, OUT_OF_CREDIT, PROVIDER_UNAVAILABLE, QUOTA_EXHAUSTED};
    if let Some(rest) = note.strip_prefix(HELD_NOTE) {
        let why = rest.split_once(": ").map(|(_, why)| format!(": {why}"));
        return format!(
            "No runtime this task may use is ready{}",
            why.unwrap_or_default()
        );
    }
    let error = note
        .split_once(API_ERROR_NOTE)
        .and_then(|(_, rest)| rest.strip_prefix(" (")?.split_once("); not counted"))
        .map(|(error, _)| error);
    let Some(error) = error else {
        return note.into();
    };
    let class = error.trim_start_matches(|c: char| c.is_ascii_digit() || c == ' ');
    let cause = [
        (QUOTA_EXHAUSTED, "The model's usage limit was reached"),
        (OUT_OF_CREDIT, "The model account is out of credit"),
        (AUTH_INVALID, "The model login was refused"),
        (PROVIDER_UNAVAILABLE, "The model provider was unavailable"),
    ]
    .iter()
    .find(|(c, _)| class.starts_with(c))
    .map_or("The model API returned an error", |(_, cause)| cause);
    format!("{cause}, so the task is tried again ({error})")
}

/// `s` on one line, cut to `max` characters plus `…`.
pub fn clip_line(s: &str, max: usize) -> String {
    let words = s.split(|c: char| c.is_whitespace() || c.is_control());
    let (mut line, mut left) = (String::new(), max);
    for w in words.filter(|w| !w.is_empty()) {
        for c in (!line.is_empty())
            .then_some(' ')
            .into_iter()
            .chain(w.chars())
        {
            if left == 0 {
                line.push('…');
                return line;
            }
            line.push(c);
            left -= 1;
        }
    }
    line
}

/// [`wait_reason`] for a row of a task list: the start of it.
fn list_reason(conn: &Connection, t: &Task) -> Result<Option<String>> {
    Ok(wait_reason(conn, t)?.map(|r| clip_line(&r, LIST_REASON_MAX)))
}

fn query_tasks(conn: &Connection, sql: &str, p: impl rusqlite::Params) -> Result<Vec<Task>> {
    let mut stmt = conn.prepare(sql)?;
    let mut tasks = stmt
        .query_map(p, Task::from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for t in &mut tasks {
        attach_deps(conn, t)?;
        t.wait_reason = list_reason(conn, t)?;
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
    /// The note that comes with a state change, and is stored after it.
    pub note: Option<&'a str>,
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
    write_noted_event(tx, actor, task_id, kind, from, to, body, None)
}

/// [`write_event`] of a change whose `note` follows as an event of its own.
#[allow(clippy::too_many_arguments)]
fn write_noted_event(
    tx: &Transaction,
    actor: &Actor,
    task_id: i64,
    kind: &str,
    from: Option<&str>,
    to: Option<&str>,
    body: Option<&str>,
    note: Option<&str>,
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
        note,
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

/// In the note on a task whose run ended that way, before the error in
/// brackets (`task_policy.rs`); [`Task::wait_reason`] finds the error by it.
pub const API_ERROR_NOTE: &str = "ended on a model API error";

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
        t.wait_reason = wait_reason(conn, t)?;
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
/// order. `?6` is a JSON array of the ids to keep, read by id, when `some`;
/// else null, and every task is read.
fn list_sql(cols: &str, some: bool) -> String {
    let ids = match some {
        true => "id IN (SELECT value FROM json_each(?6))",
        false => "?6 IS NULL",
    };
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
           AND {ids}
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
        &list_sql(&task_cols(), false),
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
    /// [`Task::wait_reason`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub wait_reason: Option<String>,
}

/// Most characters of a [`Task::wait_reason`] in a task list, on one line;
/// the task itself has all of it.
pub const LIST_REASON_MAX: usize = 120;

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
            wait_reason: t.wait_reason,
        }
    }
}

/// For code that takes a [`Task`] and never reads its `detail` (empty here).
impl From<TaskSummary> for Task {
    fn from(t: TaskSummary) -> Self {
        Task {
            id: t.id,
            title: t.title,
            detail: String::new(),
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
            wait_reason: t.wait_reason,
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

/// The ids of the tasks with an event after `since` and of their dependency
/// neighbours (whose derived fields name them), as a JSON array.
fn changed_since(conn: &Connection, since: i64) -> Result<String> {
    Ok(conn.query_row(
        "WITH hit(id) AS MATERIALIZED (SELECT task_id FROM events WHERE id > ?1)
         SELECT json_group_array(id) FROM (
           SELECT id FROM hit
           UNION SELECT d.prereq_id FROM hit CROSS JOIN deps d ON d.task_id = hit.id
           UNION SELECT d.task_id FROM hit CROSS JOIN deps d ON d.prereq_id = hit.id)",
        [since],
        |r| r.get(0),
    )?)
}

/// The dependency edges of every task, or of those in the JSON array `ids`,
/// in [`attach_deps`] order, from two queries instead of two per task.
fn dep_index(conn: &Connection, ids: Option<&str>) -> Result<std::collections::HashMap<i64, Deps>> {
    use std::collections::HashMap;
    let edges = match ids {
        None => "SELECT task_id, prereq_id FROM deps WHERE ?1 IS NULL",
        Some(_) => {
            "SELECT task_id, prereq_id FROM deps
               WHERE task_id IN (SELECT value FROM json_each(?1))
             UNION SELECT task_id, prereq_id FROM deps
               WHERE prereq_id IN (SELECT value FROM json_each(?1))"
        }
    };
    let mut refs: HashMap<i64, DepRef> = HashMap::new();
    let mut stmt = conn.prepare(&format!(
        "WITH edge AS MATERIALIZED ({edges})
         SELECT id, title, state, status FROM (SELECT {} FROM tasks)
         WHERE id IN (SELECT task_id FROM edge UNION SELECT prereq_id FROM edge)",
        summary_cols()
    ))?;
    let rows = stmt.query_map([ids], |r| {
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
    let mut stmt = conn.prepare(edges)?;
    let edges = stmt.query_map([ids], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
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
/// only; `q` keeps the tasks [`search_task_ids`] finds, and is not used with
/// `since`. Reads in one snapshot, so the cursor matches the rows.
pub fn write_task_list(
    conn: &Connection,
    f: &Filter,
    shape: ListShape,
    since: Option<i64>,
    q: Option<&str>,
    out: &mut Vec<u8>,
) -> Result<()> {
    use std::io::Write;
    let tx = conn.unchecked_transaction()?;
    let cursor: i64 = tx.query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))?;
    let since = since.filter(|s| shape == ListShape::Summary && *s <= cursor);
    let some = match (since, q) {
        (Some(s), _) => Some(changed_since(&tx, s)?),
        (None, Some(q)) => Some(serde_json::to_string(&search_task_ids(&tx, f, q)?)?),
        (None, None) => None,
    };
    let deps = dep_index(&tx, some.as_deref())?;
    let cols = match shape {
        ListShape::Full => task_cols(),
        ListShape::Summary => summary_cols(),
    };
    let mut stmt = tx.prepare(&list_sql(&cols, some.is_some()))?;
    let mut rows = stmt.query(params![
        f.state,
        f.include_done,
        serde_json::to_string(f.labels)?,
        f.owner,
        f.repo,
        some,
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
        t.wait_reason = list_reason(&tx, &t)?;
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
/// ignoring case: the task search of clients that hold no details.
pub fn search_task_ids(conn: &Connection, f: &Filter, q: &str) -> Result<Vec<i64>> {
    let q = q.to_lowercase();
    let mut stmt = conn.prepare(&list_sql(&task_cols(), false))?;
    let mut rows = stmt.query(params![
        f.state,
        f.include_done,
        serde_json::to_string(f.labels)?,
        f.owner,
        f.repo,
        None::<String>,
        f.node
    ])?;
    let mut ids = vec![];
    while let Some(r) = rows.next()? {
        let id: i64 = r.get("id")?;
        let title: String = r.get("title")?;
        let detail: String = r.get("detail")?;
        if search_hit(id, &title, &detail, &q) {
            ids.push(id);
        }
    }
    Ok(ids)
}

/// Most ids one [`task_states`] read takes.
pub const TASK_STATES_MAX: usize = 500;

/// Where a task stands, without its spec, links or event log: what a node's
/// housekeeping decides on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskState {
    pub id: i64,
    pub state: String,
    /// Derived, as [`Task::status`].
    pub status: String,
    pub updated_at: String,
    /// When it last moved to `done`, whatever its state is now.
    #[serde(default)]
    pub done_at: Option<String>,
    /// Whether its latest run has started and not ended.
    pub run_live: bool,
    /// When its latest run started or, once it has, ended; `None`: never ran.
    #[serde(default)]
    pub last_run_at: Option<String>,
}

/// The answer to a read of many tasks: every id asked for is in one list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskStates {
    pub tasks: Vec<TaskState>,
    /// The ids no task has.
    pub missing: Vec<i64>,
}

/// The states of tasks `ids`, in that order, each read in one statement.
pub fn task_states(conn: &Connection, ids: &[i64]) -> Result<TaskStates> {
    let mut stmt = conn.prepare(&format!(
        "SELECT t.id, t.state, t.status, t.updated_at,
                (SELECT at FROM events WHERE task_id = t.id AND kind = 'state'
                    AND to_value = 'done' ORDER BY id DESC LIMIT 1),
                r.kind, r.at
         FROM (SELECT {} FROM tasks WHERE id = ?1) t
         LEFT JOIN events r ON r.id = (SELECT id FROM events WHERE task_id = t.id
             AND kind IN ('run_start', 'run_end') ORDER BY id DESC LIMIT 1)",
        task_cols()
    ))?;
    let mut out = TaskStates::default();
    for &id in ids {
        let found = stmt
            .query_row([id], |r| {
                Ok(TaskState {
                    id: r.get(0)?,
                    state: r.get(1)?,
                    status: r.get(2)?,
                    updated_at: r.get(3)?,
                    done_at: r.get(4)?,
                    run_live: r.get::<_, Option<String>>(5)?.as_deref() == Some("run_start"),
                    last_run_at: r.get(6)?,
                })
            })
            .optional()?;
        match found {
            Some(t) => out.tasks.push(t),
            None => out.missing.push(id),
        }
    }
    Ok(out)
}

/// `q` in lower case.
fn search_hit(id: i64, title: &str, detail: &str, q: &str) -> bool {
    format!("{id} {title} {detail}").to_lowercase().contains(q)
}

pub fn events(conn: &Connection, task_id: i64) -> Result<Vec<Event>> {
    events_after(conn, task_id, 0)
}

/// A task's events with an id above `after`, oldest first (0: all).
pub fn events_after(conn: &Connection, task_id: i64, after: i64) -> Result<Vec<Event>> {
    let mut stmt = conn.prepare(
        "SELECT id, task_id, at, actor, session, kind, from_value, to_value, body
         FROM events WHERE task_id = ?1 AND id > ?2 ORDER BY id",
    )?;
    let rows = stmt.query_map([task_id, after], |r| {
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
        write_noted_event(
            tx,
            actor,
            id,
            "state",
            Some(&task.state),
            Some(s),
            None,
            c.note.as_deref(),
        )?;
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
            note: Some(wait_note(&when, note)),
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

/// The owner decision a change names (`--owner-ref`): a record for later
/// readers, kept as given and never checked; a blank one is none.
pub fn owner_ref(given: Option<&str>) -> Option<&str> {
    given.filter(|r| !r.trim().is_empty())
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
    /// This task, if it is still ready (a [`ready_tasks`] entry).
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

/// A ready task, as [`ready_tasks`] lists it: what the node needs to resolve
/// its run limits before claiming it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ready {
    pub id: i64,
    pub owner: Option<String>,
    /// The task's labels.
    pub labels: Vec<String>,
    /// The one node (`node:<id>`) it may run on, if it is pinned to one or
    /// asks for one. The scheduler's; nodes are not sent it.
    #[serde(skip)]
    pub only_node: Option<String>,
    /// When the task was last changed: with the rest, whether a plan read
    /// for it still holds. The scheduler's too.
    #[serde(skip)]
    pub updated_at: String,
}

/// Every ready task (pending, prerequisites done, awake, no work lease) in
/// admission order: owner by owner, the one with the fewest tasks in
/// progress first, ties by the oldest ready task, so one owner's backlog
/// cannot hold back another's work; each owner's oldest first. Unowned tasks
/// share one queue. The scheduler offers one task per owner at a time: the
/// first it can place, so a task that is leased (its run still ending, or
/// pushed to a node) or that no node can take now does not hold back the
/// rest of its owner's queue.
pub fn ready_tasks(conn: &Connection) -> Result<Vec<Ready>> {
    use std::collections::HashMap;
    let mut ready: Vec<Ready> = conn
        .prepare(&format!(
            "SELECT id, owner, labels, COALESCE(pinned_node, requested_node), updated_at FROM tasks
             WHERE state = 'pending' AND {NO_UNMET} AND {AWAKE}
               AND NOT EXISTS (SELECT 1 FROM work_leases l
                 WHERE l.work_kind = 'task' AND l.work_id = CAST(tasks.id AS TEXT))
             ORDER BY id"
        ))?
        .query_map([], |r| {
            let labels: String = r.get(2)?;
            Ok(Ready {
                id: r.get(0)?,
                owner: r.get(1)?,
                labels: serde_json::from_str(&labels).unwrap_or_default(),
                only_node: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    if ready.is_empty() {
        return Ok(ready);
    }
    let busy: HashMap<String, i64> = conn
        .prepare(
            "SELECT COALESCE(owner, ''), COUNT(*) FROM tasks
             WHERE state = 'in_progress' GROUP BY 1",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut rank: HashMap<String, (i64, i64)> = HashMap::new();
    for r in &ready {
        let who = r.queue();
        if !rank.contains_key(who) {
            let running = busy.get(who).copied().unwrap_or(0);
            rank.insert(who.to_string(), (running, r.id));
        }
    }
    ready.sort_by_key(|r| (rank[r.queue()], r.id));
    Ok(ready)
}

impl Ready {
    /// Whose queue it waits in: its owner's (empty: the unowned tasks').
    pub fn queue(&self) -> &str {
        self.owner.as_deref().unwrap_or_default()
    }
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

pub fn set_run_activity(conn: &Connection, id: i64, activity: &str) -> Result<bool> {
    let same = "SELECT current_activity IS ?1 FROM runs WHERE id = ?2";
    let same: bool = conn.query_row(same, params![activity, id], |r| r.get(0))?;
    conn.execute(
        "UPDATE runs SET current_activity = ?1, last_activity_at = ?2 WHERE id = ?3",
        params![activity, now(), id],
    )?;
    Ok(!same)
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

/// The part of a run list to return: runs started in `[since, until)` (epoch
/// seconds) with an id below `before` (the last id of the page before).
#[derive(Debug, Default, Clone, Copy)]
pub struct RunWindow {
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub before: Option<i64>,
}

#[derive(Debug, Default)]
pub struct RunFilter {
    pub task: Option<i64>,
    pub live: bool,
    pub window: RunWindow,
    pub limit: i64,
}

/// Runs, newest first.
pub fn list_runs(conn: &Connection, f: &RunFilter) -> Result<Vec<RunRecord>> {
    let mut stmt = conn.prepare(
        "SELECT * FROM runs WHERE (?1 IS NULL OR task_id = ?1) AND (NOT ?2 OR ended_at IS NULL)
           AND id < ?4
           AND (?5 IS NULL OR CAST(strftime('%s', started_at) AS INTEGER) >= ?5)
           AND (?6 IS NULL OR CAST(strftime('%s', started_at) AS INTEGER) < ?6)
         ORDER BY id DESC LIMIT ?3",
    )?;
    let w = f.window;
    let rows = stmt.query_map(
        params![
            f.task,
            f.live,
            f.limit,
            w.before.unwrap_or(i64::MAX),
            w.since,
            w.until
        ],
        RunRecord::from_row,
    )?;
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

    /// The wait for the write lock ends with an error that names it.
    #[test]
    fn a_migration_gives_up_on_a_lock_that_stays() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.db");
        let (other, conn) = (open(&path).unwrap(), open(&path).unwrap());
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let err = begin_migration(&conn, Duration::from_millis(100)).unwrap_err();
        let text = format!("{err:#}");
        assert!(
            text.contains("no write lock on the database within 100ms"),
            "{text}"
        );
        assert!(text.contains("database is locked"), "{text}");
        other.execute_batch("ROLLBACK").unwrap();
        begin_migration(&conn, Duration::from_millis(100)).unwrap();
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
            write_task_list(c, f, shape, since, None, &mut out).unwrap();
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
        // `q` keeps the rows it finds, within the filter, in both shapes.
        for f in [&all, &Filter::default()] {
            for q in ["LONG Spec", "", "nothing"] {
                let mut want = list_tasks(&c, f).unwrap();
                want.retain(|t| t.matches(q));
                let mut full = vec![];
                write_task_list(&c, f, ListShape::Full, None, Some(q), &mut full).unwrap();
                assert_eq!(full, serde_json::to_vec(&want).unwrap(), "{q}");
                let mut slim = vec![];
                write_task_list(&c, f, ListShape::Summary, None, Some(q), &mut slim).unwrap();
                let slim: TaskList = serde_json::from_slice(&slim).unwrap();
                let want: Vec<_> = want.into_iter().map(TaskSummary::from).collect();
                assert_eq!(
                    serde_json::to_value(slim.tasks).unwrap(),
                    serde_json::to_value(want).unwrap(),
                    "{q}"
                );
            }
        }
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
