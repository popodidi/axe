//! Bounded operational telemetry. No user-provided strings enter metric labels.
//!
//! Requests and database waits are counted once, by the activity log's
//! recorder ([`crate::telemetry`]); `/metrics` renders its totals. What the
//! log has no event for is counted here.
use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use anyhow::Result;
use rusqlite::Connection;

use crate::telemetry::events::Event;
use crate::telemetry::names::{DbConn, Name, OTHER};
use crate::telemetry::recorder::Recorder;
use crate::telemetry::timing::Timing;
use crate::tunnel_session::Protocol;

/// Bounds of the request and node operation histograms, in microseconds as
/// all bounds here ([`Timing`] counts by them).
const BUCKETS: [u64; 8] = [
    5_000, 10_000, 25_000, 100_000, 500_000, 1_000_000, 5_000_000, 30_000_000,
];

/// Bounds of the server's wait and lag histograms (`axe_db_lock_wait_seconds`,
/// `axe_blocking_wait_seconds`, `axe_runtime_lag_seconds`): finer than
/// [`BUCKETS`], since a healthy wait is well under a millisecond.
const WAIT_BUCKETS: [u64; 10] = [
    100, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 100_000, 1_000_000, 5_000_000,
];

/// Bounds of `axe_tunnel_open_seconds`: around the 50 ms open target
/// (store doc axe-tokio-server.md §4, task 3263).
const OPEN_BUCKETS: [u64; 10] = [
    1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 1_000_000, 5_000_000,
];

/// The series of histogram `axe_<name>` with `labels`.
fn histogram(out: &mut String, name: &str, labels: &str, bounds: &[u64], t: &Timing) {
    let sep = if labels.is_empty() { "" } else { "," };
    for us in bounds {
        let (le, n) = (*us as f64 / 1e6, t.within_us(*us));
        writeln!(out, "axe_{name}_bucket{{{labels}{sep}le=\"{le}\"}} {n}").unwrap();
    }
    let braces = match labels {
        "" => String::new(),
        l => format!("{{{l}}}"),
    };
    writeln!(
        out,
        "axe_{name}_bucket{{{labels}{sep}le=\"+Inf\"}} {}\naxe_{name}_count{braces} {}\naxe_{name}_sum{braces} {}",
        t.count,
        t.count,
        t.took.as_secs_f64()
    )
    .unwrap();
}

/// The server's async runtime as `/metrics` reports it (`axe_runtime_*`,
/// `axe_blocking_*`): set by the server, read by the scrape.
#[derive(Clone, Copy, Default)]
struct Runtime {
    /// Lateness of the runtime's 100 ms canary tick.
    lag: Timing,
    /// A tunnel connection's open: the relay to the node and its dial-back.
    tunnel_open: Timing,
    /// Time a request waited for a blocking-pool permit.
    blocking_wait: Timing,
    /// Requests answered 503 because no permit came in time.
    blocking_rejected: u64,
    alive_tasks: u64,
    global_queue_depth: u64,
    workers: u64,
}

/// CPU time the calling thread has used so far, in seconds (0 where the
/// platform has no per-thread clock). Threads are reused across requests,
/// so a request's CPU is the difference of two readings on the thread that
/// did its work ([`with_thread_cpu`]), never one reading.
pub fn thread_cpu_seconds() -> f64 {
    #[cfg(unix)]
    {
        let mut t = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `t` is a valid timespec for the call to fill.
        if unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t) } == 0 {
            return t.tv_sec as f64 + t.tv_nsec as f64 / 1e9;
        }
    }
    0.0
}

/// Runs `f` and returns its result with the CPU the calling thread used
/// for it, in seconds.
pub fn with_thread_cpu<T>(f: impl FnOnce() -> T) -> (T, f64) {
    let before = thread_cpu_seconds();
    let out = f();
    (out, (thread_cpu_seconds() - before).max(0.0))
}

/// Caps glibc's malloc arenas at two for this process (a no-op elsewhere).
/// glibc keeps up to 8 per core, and the server answers every connection on
/// its own thread: memory freed after a large response stays in that
/// thread's arena. On hlab that held ~400 MB against a 512 MiB limit once
/// requests ran in parallel (task 3138); two arenas held a 16-client load to
/// a 158 MB peak (272 MB by default).
pub fn limit_malloc_arenas() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: mallopt only changes allocator tuning; called before the
    // server starts its threads.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
}

/// Gives freed memory that glibc keeps back to the system (a no-op
/// elsewhere). glibc does it by itself only for memory at the end of an
/// arena, so what a burst of requests freed below one small live block stays
/// with the process (task 7154). Takes a few ms per 100 MiB.
pub fn release_freed_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: malloc_trim takes the allocator's own locks and returns only
    // pages no allocation uses.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Names of the server's long-lived threads, the `thread` label of
/// `axe_thread_cpu_seconds_total`. Other threads count as `other` while
/// they live.
pub const THREADS: [&str; 11] = [
    // The server's async runtime: workers, its capped blocking pool, and
    // the threads of handlers that wait on another party (`axe-wait`).
    "axe-worker",
    "axe-blocking",
    "axe-wait",
    "tg-poll",
    "tg-board",
    "tg-typing",
    "tg-retro",
    "housekeeping",
    "forms",
    "doc-maintain",
    // The push dispatch scheduler (`axe-server` `scheduler.rs`).
    "scheduler",
];

/// Starts a long-lived thread named `name` (one of [`THREADS`]: `/metrics`
/// reports CPU by thread name).
pub fn spawn_named(name: &str, f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(f)
        .expect("spawn thread");
}

/// Every node operation `remote::operation` answers.
pub const NODE_OPS: [&str; 21] = [
    "bot_claim",
    "bot_started",
    "bot_transcript",
    "bot_activity",
    "bot_finish",
    "events",
    "task",
    "session",
    "claim",
    "runtime_layers",
    "routine_profile",
    "note",
    "release",
    "pre_check_done",
    "block",
    "prepare",
    "started",
    "activity",
    "drain_abort",
    "finish",
    "run_token",
];

/// The `op` label of a node operation (`POST /api/dispatcher/operation`,
/// `remote::operation`): the op name when it is one of these, else `other`.
pub fn op_label(op: &str) -> &'static str {
    NODE_OPS
        .iter()
        .find(|o| **o == op)
        .copied()
        .unwrap_or("other")
}

/// Owner values every unlisted owner falls back to (`other`), a task with
/// no owner reports as (`unowned`), or every owner is summed into (`all`).
pub const RESERVED: [&str; 3] = ["other", "all", "unowned"];

pub struct Metrics {
    /// Owners with their own `owner` value (`[metrics] owners`).
    owners: Vec<String>,
    /// Labels with `axe_label_*` series (`[metrics] labels`).
    labels: Vec<String>,
    /// Requests and waits for a database connection.
    recorder: Arc<Recorder>,
    /// Node operations by `op` ([`op_label`]).
    ops: Mutex<BTreeMap<&'static str, Timing>>,
    /// Requests running on the server's blocking pool now.
    blocking_in_flight: std::sync::atomic::AtomicU64,
    runtime: Mutex<Runtime>,
    snapshot: Mutex<(String, f64)>,
    /// Bytes through tunnels, by [`Protocol`]: to the node, from the node.
    tunnel_in: [std::sync::atomic::AtomicU64; 3],
    tunnel_out: [std::sync::atomic::AtomicU64; 3],
    /// Connections answered 503 because the server was at its cap.
    connections_rejected: std::sync::atomic::AtomicU64,
    /// Telegram board passes by bot name.
    board_passes: Mutex<BTreeMap<String, u64>>,
    /// The node's state (`node_watch::state`); `None`: no node known.
    /// Each watched node's `axe_node_state`, by node id.
    node_state: Mutex<std::collections::BTreeMap<String, &'static str>>,
}

/// The route label of every request to a tunnel's host `t-<id>{sep}D`
/// (never the tunnel id: labels stay bounded), as `/b` is a blob link's.
pub const TUNNEL_ROUTE: &str = "/tunnel";

pub fn route(path: &[String]) -> &'static str {
    let p: Vec<_> = path.iter().map(String::as_str).collect();
    match p.as_slice() {
        ["healthz"] => "/healthz",
        // The embedded dashboard (`axe_server::web`).
        [] | ["_next", ..] => "/ui",
        [file] if file.ends_with(".html") || file.ends_with(".txt") => "/ui",
        ["metrics"] => "/metrics",
        // The sealed form page (`axe_server::form_page`).
        ["form", ..] => "/form",
        ["api", "telemetry"] => "/api/telemetry",
        ["api", "tasks"] => "/api/tasks",
        ["api", "tasks", "states"] => "/api/tasks/states",
        ["api", "tasks", _] => "/api/tasks/:id",
        ["api", "tasks", _, "events" | "notes" | "artifacts" | "deps" | "approve" | "abort" | "protect" | "routine"
        | "classify" | "done" | "escalate" | "wait"] => "/api/tasks/:id/action",
        ["api", "routines"] => "/api/routines",
        ["api", "routines", _] => "/api/routines/:id",
        ["api", "routines", _, "tasks" | "events" | "pause" | "resume" | "trigger"] => {
            "/api/routines/:id/action"
        }
        ["api", "bots"] => "/api/bots",
        ["api", "bots", _] => "/api/bots/:name",
        ["api", "bots", _, "wakes" | "events" | "activity" | "notes" | "inbox" | "pause" | "resume" | "stop"
        | "rename" | "reset" | "archive" | "unarchive" | "schedules" | "subscriptions"
        | "access" | "contexts"] => "/api/bots/:name/action",
        ["api", "bots", _, "wakes", _, "voice"] => "/api/bots/:name/voice",
        ["api", "bots", _, "notes" | "schedules" | "subscriptions", ..] => "/api/bots/:name/action",
        ["api", "bots", _, "board", ..] => "/api/bots/:name/board",
        ["api", "bots", _, "services"] => "/api/bots/:name/services",
        // `telegram`: the channels route's old name.
        ["api", "bots", _, "channels" | "telegram", ..] => "/api/bots/:name/channels",
        ["api", "bots", _, "tg", ..] => "/api/bots/:name/tg",
        ["api", "bot-wakes", _] => "/api/bot-wakes/:id",
        ["api", "goals"] => "/api/goals",
        ["api", "goals", _] => "/api/goals/:name",
        ["api", "goals", _, "events" | "activate" | "pause" | "resume" | "done" | "join" | "leave" | "rename"] => {
            "/api/goals/:name/action"
        }
        ["api", "bot-runs"] => "/api/bot-runs",
        ["api", "bot-runs", _] => "/api/bot-runs/:id",
        ["api", "bot-runs", _, "log"] => "/api/bot-runs/:id/log",
        ["api", "bot-runs", _, "meta"] => "/api/bot-runs/:id/meta",
        ["api", "node"] => "/api/node",
        ["api", "node", "metrics"] => "/api/node/metrics",
        ["api", "node", "tunnels"] => "/api/node/tunnels",
        ["api", "node", "identity"] => "/api/node/identity",
        ["api", "stats", "history"] => "/api/stats/history",
        ["api", "stats", "flow"] => "/api/stats/flow",
        ["api", "stats", "attention"] => "/api/stats/attention",
        ["api", "stats", "cost"] => "/api/stats/cost",
        ["api", "runs"] => "/api/runs",
        ["api", "runs", _, "log"] => "/api/runs/:id/log",
        ["api", "runs", _, "meta"] => "/api/runs/:id/meta",
        ["api", "sessions", _] => "/api/sessions/:id",
        ["api", "dispatcher"] => "/api/dispatcher",
        ["api", "dispatcher", "tunnel", _] => "/api/dispatcher/tunnel",
        // Node reads and writes; `axe_dispatcher_operation_*` splits them by op.
        ["api", "dispatcher", "operation"] => "/api/dispatcher/operation",
        ["api", "dispatcher", ..] => "/api/dispatcher/action",
        ["api", "config"] => "/api/config",
        ["api", "version"] => "/api/version",
        ["api", "admission"] => "/api/admission",
        ["api", "claim"] => "/api/claim",
        ["api", "stream"] => "/api/stream",
        ["api", "chat", "ws"] => "/api/chat/ws",
        ["api", "backup"] => "/api/backup",
        ["api", "session" | "session-end"] => "/api/session",
        ["login"] => "/login",
        // The portal's hand-off to a tunnel's site, and that site's half.
        ["tunnel", "auth"] | ["__axe_tunnel_auth"] => "/tunnel/auth",
        ["api", "login-links"] => "/api/login-links",
        ["api", "blobs"] => "/api/blobs",
        ["api", "blobs", "resolve"] => "/api/blobs/resolve",
        ["api", "blobs", _] => "/api/blobs/:sha",
        ["api", "blobs", _, "link"] => "/api/blobs/:sha/link",
        ["api", "docs"] => "/api/docs",
        ["api", "store", "stats"] => "/api/store/stats",
        ["api", "docs", "file" | "log" | "diff" | "attachments" | "attach" | "detach"] => {
            "/api/docs/action"
        }
        ["api", "docs", "comments", ..] => "/api/docs/comments",
        ["api", "docs", _] => "/api/docs/:path",
        ["b", ..] => "/b",
        // The rest of the API, one label per collection.
        ["api", "asks", ..] => "/api/asks",
        ["api", "channels", ..] => "/api/channels",
        ["api", "chats", _, "messages", ..] => "/api/chats/:id/messages",
        ["api", "chats", _, ..] => "/api/chats/:id",
        ["api", "chats"] => "/api/chats",
        ["api", "forms", ..] => "/api/forms",
        ["api", "iam", ..] => "/api/iam",
        ["api", "labels", ..] => "/api/labels",
        ["api", "meta", ..] => "/api/meta",
        ["api", "nodes"] => "/api/nodes",
        ["api", "nodes", ..] => "/api/nodes/:name",
        ["api", "notification-sinks", ..] => "/api/notification-sinks",
        ["api", "notifications", ..] => "/api/notifications",
        ["api", "owner", ..] => "/api/owner",
        ["api", "pins", ..] => "/api/pins",
        ["api", "inbox", ..] => "/api/inbox",
        ["api", "rc", ..] => "/api/rc",
        ["api", "refs"] => "/api/refs",
        ["api", "repos", ..] => "/api/repos",
        ["api", "routing", ..] => "/api/routing",
        ["api", "rules", ..] => "/api/rules",
        ["api", "runtime-config", ..] => "/api/runtime-config",
        ["api", "runtimes", ..] => "/api/runtimes",
        ["api", "search"] => "/api/search",
        ["api", "services", ..] => "/api/services",
        ["api", "sessions"] => "/api/sessions",
        ["api", "setup", ..] => "/api/setup",
        ["api", "subscriptions", ..] => "/api/subscriptions",
        ["api", "tokens", ..] => "/api/tokens",
        ["api", "tunnels", ..] => "/api/tunnels",
        ["api", "usage", ..] => "/api/usage",
        ["api", "views", ..] => "/api/views",
        ["api", "admission", ..] => "/api/admission",
        _ => "unknown",
    }
}

/// CPU seconds of this process's live threads by [`THREADS`] name (the
/// first thread is `main`, any other `other`); empty off Linux.
fn thread_cpu() -> BTreeMap<&'static str, f64> {
    let mut out = BTreeMap::new();
    let Ok(dir) = std::fs::read_dir("/proc/self/task") else {
        return out;
    };
    // SAFETY: sysconf has no preconditions.
    let ticks = match unsafe { libc::sysconf(libc::_SC_CLK_TCK) } {
        t if t > 0 => t as f64,
        _ => 100.0,
    };
    let pid = std::process::id().to_string();
    for name in ["main", "other"].iter().chain(THREADS.iter()) {
        out.insert(*name, 0.0);
    }
    for e in dir.flatten() {
        let tid = e.file_name().to_string_lossy().into_owned();
        let Ok(stat) = std::fs::read_to_string(e.path().join("stat")) else {
            continue;
        };
        // `pid (comm) state ...`: comm may hold spaces, so split after `)`.
        let Some((head, rest)) = stat.rsplit_once(')') else {
            continue;
        };
        let comm = head.split_once('(').map_or("", |(_, c)| c);
        let f: Vec<&str> = rest.split_whitespace().collect();
        let (Some(u), Some(s)) = (f.get(11), f.get(12)) else {
            continue;
        };
        let cpu = (u.parse::<f64>().unwrap_or(0.0) + s.parse::<f64>().unwrap_or(0.0)) / ticks;
        let name = if tid == pid {
            "main"
        } else {
            THREADS
                .iter()
                .find(|t| **t == comm)
                .copied()
                .unwrap_or("other")
        };
        *out.entry(name).or_default() += cpu;
    }
    out
}

fn header(out: &mut String, name: &str, kind: &str, help: &str) {
    writeln!(out, "# HELP axe_{name} {help}\n# TYPE axe_{name} {kind}").unwrap();
}

/// Task and run gauges by one label (`owner` or `label`), every listed
/// value present (zero when nothing matches).
struct Series {
    counts: BTreeMap<(String, String), i64>,
    pending: BTreeMap<String, f64>,
    active: BTreeMap<String, i64>,
    completed: BTreeMap<String, (i64, f64)>,
}

impl Series {
    fn new(values: &[&str]) -> Series {
        let mut s = Series {
            counts: BTreeMap::new(),
            pending: BTreeMap::new(),
            active: BTreeMap::new(),
            completed: BTreeMap::new(),
        };
        for v in values {
            for st in crate::db::STATES {
                s.counts.insert((v.to_string(), st.to_string()), 0);
            }
            s.pending.insert(v.to_string(), 0.);
            s.active.insert(v.to_string(), 0);
            s.completed.insert(v.to_string(), (0, 0.));
        }
        s
    }

    fn task(&mut self, value: &str, state: &str, n: i64, age: f64) {
        if let Some(c) = self.counts.get_mut(&(value.to_string(), state.to_string())) {
            *c += n;
        }
        if state == "pending" {
            if let Some(v) = self.pending.get_mut(value) {
                *v = v.max(age);
            }
        }
    }

    fn run(&mut self, value: &str, running: bool, n: i64, seconds: f64) {
        if running {
            if let Some(v) = self.active.get_mut(value) {
                *v += n;
            }
        } else if let Some(v) = self.completed.get_mut(value) {
            v.0 += n;
            v.1 += seconds;
        }
    }

    /// The families `axe_<prefix>tasks` and the rest, labelled `key`.
    fn write(&self, out: &mut String, prefix: &str, key: &str, note: &str) {
        header(
            out,
            &format!("{prefix}tasks"),
            "gauge",
            &format!("Stored tasks by state; waiting tasks retain their database state.{note}"),
        );
        for ((v, s), n) in &self.counts {
            writeln!(out, "axe_{prefix}tasks{{{key}=\"{v}\",state=\"{s}\"}} {n}").unwrap();
        }
        header(
            out,
            &format!("{prefix}pending_oldest_age_seconds"),
            "gauge",
            &format!("Oldest pending task time since last update; includes held tasks.{note}"),
        );
        for (v, n) in &self.pending {
            writeln!(
                out,
                "axe_{prefix}pending_oldest_age_seconds{{{key}=\"{v}\"}} {n}"
            )
            .unwrap();
        }
        header(
            out,
            &format!("{prefix}active_runs"),
            "gauge",
            &format!("Stored runs with no end timestamp; includes disconnected workers.{note}"),
        );
        for (v, n) in &self.active {
            writeln!(out, "axe_{prefix}active_runs{{{key}=\"{v}\"}} {n}").unwrap();
        }
        header(
            out,
            &format!("{prefix}completed_runs"),
            "gauge",
            &format!("Retained ended runs; database-derived, not a process counter.{note}"),
        );
        header(
            out,
            &format!("{prefix}completed_run_duration_seconds"),
            "gauge",
            &format!("Sum of retained ended run durations; database-derived.{note}"),
        );
        for (v, (n, seconds)) in &self.completed {
            writeln!(out, "axe_{prefix}completed_runs{{{key}=\"{v}\"}} {n}\naxe_{prefix}completed_run_duration_seconds{{{key}=\"{v}\"}} {seconds}").unwrap();
        }
    }
}

impl Default for Metrics {
    fn default() -> Metrics {
        Metrics::new(&[], &[])
    }
}

impl Metrics {
    /// Metrics that report `owners` by name (every other owner `other`)
    /// and, per label in `labels`, the label series.
    pub fn new(owners: &[String], labels: &[String]) -> Metrics {
        Metrics {
            owners: owners.to_vec(),
            labels: labels.to_vec(),
            recorder: crate::telemetry::counts(),
            ops: Mutex::default(),
            blocking_in_flight: Default::default(),
            runtime: Mutex::default(),
            snapshot: Mutex::default(),
            tunnel_in: Default::default(),
            tunnel_out: Default::default(),
            connections_rejected: Default::default(),
            board_passes: Mutex::default(),
            node_state: Mutex::default(),
        }
    }

    fn owner<'a>(&'a self, raw: Option<&str>) -> &'a str {
        let Some(raw) = raw.filter(|o| !o.is_empty()) else {
            return "unowned";
        };
        self.owners
            .iter()
            .find(|p| *p == raw)
            .map_or("other", String::as_str)
    }

    /// The listed labels among a task's labels.
    fn listed<'a>(&'a self, labels: Option<&str>) -> Vec<&'a str> {
        if self.labels.is_empty() {
            return Vec::new();
        }
        let theirs: Vec<String> = labels
            .and_then(|l| serde_json::from_str(l).ok())
            .unwrap_or_default();
        self.labels
            .iter()
            .filter(|l| theirs.contains(l))
            .map(String::as_str)
            .collect()
    }

    /// One request that started at `start` and used `cpu` seconds of CPU:
    /// its own, measured as a difference on the thread(s) that did its
    /// work ([`with_thread_cpu`]); 0 for work on the async runtime across
    /// awaits, which no thread clock attributes to one request.
    pub fn observe(
        &self,
        method: &str,
        route: &'static str,
        status: u16,
        start: Instant,
        cpu: f64,
    ) {
        crate::telemetry::http(&self.recorder, method, route, status, start.elapsed(), cpu);
    }

    /// One node operation `op` that started at `start` and used `cpu`
    /// seconds of CPU.
    pub fn observe_op(&self, op: &str, start: Instant, cpu: f64) {
        let took = start.elapsed();
        let mut ops = self.ops.lock().unwrap_or_else(|e| e.into_inner());
        ops.entry(op_label(op)).or_default().add(took, cpu);
    }

    /// The database lock was taken after waiting `waited`.
    pub fn db_lock(&self, waited: std::time::Duration) {
        self.db_lock_on("write", waited);
    }

    /// A database connection of `kind` (`write`: the writer, `read`: a
    /// read-only one) was taken after waiting `waited`.
    pub fn db_lock_on(&self, kind: &'static str, waited: std::time::Duration) {
        let conn = match kind {
            "read" => DbConn::Read,
            _ => DbConn::Write,
        };
        crate::telemetry::db_wait(&self.recorder, conn, waited);
    }

    /// Keep all gauges on one committed snapshot without holding the writer.
    pub fn refresh_from(&self, db: &crate::db::Db) -> Result<()> {
        let (mut conn, waited) = db.read();
        self.db_lock_on("read", waited);
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Deferred)?;
        self.refresh(&tx)?;
        tx.commit()?;
        Ok(())
    }

    /// Called by the scheduler at most once per 15 seconds, never by a scrape.
    /// Aggregate only narrow columns; never read task content or event bodies.
    pub fn refresh(&self, conn: &Connection) -> Result<()> {
        let owners: Vec<&str> = self
            .owners
            .iter()
            .map(String::as_str)
            .chain(RESERVED)
            .collect();
        let mut by_owner = Series::new(&owners);
        let labels: Vec<&str> = self.labels.iter().map(String::as_str).collect();
        let mut by_label = Series::new(&labels);
        let mut tasks = conn.prepare(
            "SELECT owner, labels, state, count(*),
               COALESCE(MAX(MAX(0, (julianday('now') - julianday(updated_at))*86400)),0)
             FROM tasks GROUP BY owner, labels, state",
        )?;
        for row in tasks.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, f64>(4)?,
            ))
        })? {
            let (o, l, s, n, age) = row?;
            for owner in [self.owner(o.as_deref()), "all"] {
                by_owner.task(owner, &s, n, age);
            }
            for label in self.listed(l.as_deref()) {
                by_label.task(label, &s, n, age);
            }
        }
        let mut runs = conn.prepare(
            "SELECT t.owner, t.labels, r.ended_at IS NULL, count(*),
               COALESCE(SUM(MAX(0, (julianday(r.ended_at)-julianday(r.started_at))*86400)),0)
             FROM runs r LEFT JOIN tasks t ON t.id = r.task_id
             GROUP BY t.owner, t.labels, r.ended_at IS NULL",
        )?;
        for row in runs.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, f64>(4)?,
            ))
        })? {
            let (o, l, running, n, seconds) = row?;
            for owner in [self.owner(o.as_deref()), "all"] {
                by_owner.run(owner, running, n, seconds);
            }
            for label in self.listed(l.as_deref()) {
                by_label.run(label, running, n, seconds);
            }
        }
        let mut out = String::new();
        by_owner.write(&mut out, "", "owner", "");
        if !labels.is_empty() {
            by_label.write(
                &mut out,
                "label_",
                "label",
                " Per listed label a task carries ([metrics] labels); does not sum.",
            );
        }
        let replays: i64 = conn.query_row("SELECT count(*) FROM dispatch_ops", [], |r| r.get(0))?;
        header(
            &mut out,
            "replay_rows",
            "gauge",
            "Rows in the replay cache (dispatch_ops: node operations and CLI request ids), kept 1 h.",
        );
        writeln!(out, "axe_replay_rows {replays}").unwrap();
        let pragma = |name: &str| -> Result<i64> {
            Ok(conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))?)
        };
        let page = pragma("page_size")?;
        header(
            &mut out,
            "db_size_bytes",
            "gauge",
            "Size of the main database file (page count times page size).",
        );
        writeln!(out, "axe_db_size_bytes {}", pragma("page_count")? * page).unwrap();
        header(
            &mut out,
            "db_free_bytes",
            "gauge",
            "Free pages inside the database file; VACUUM gives them back to the disk.",
        );
        writeln!(
            out,
            "axe_db_free_bytes {}",
            pragma("freelist_count")? * page
        )
        .unwrap();
        let now = time::OffsetDateTime::now_utc().unix_timestamp() as f64;
        *self.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = (out, now);
        Ok(())
    }

    /// Adds bytes a tunnel moved.
    pub fn tunnel_bytes(&self, protocol: Protocol, bytes_in: u64, bytes_out: u64) {
        use std::sync::atomic::Ordering::Relaxed;
        self.tunnel_in[protocol as usize].fetch_add(bytes_in, Relaxed);
        self.tunnel_out[protocol as usize].fetch_add(bytes_out, Relaxed);
    }

    /// Counts one Telegram board pass of bot `bot`.
    pub fn board_pass(&self, bot: &str) {
        let mut m = self.board_passes.lock().unwrap_or_else(|e| e.into_inner());
        *m.entry(bot.to_string()).or_default() += 1;
    }

    /// A request got a blocking-pool permit after `waited` (`None`: it gave
    /// up and was answered 503).
    pub fn blocking_wait(&self, waited: std::time::Duration, got: bool) {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.blocking_wait.add(waited, 0.0);
        if !got {
            rt.blocking_rejected += 1;
        }
    }

    /// A tunnel connection's reverse stream arrived `took` after its open
    /// was asked of the node.
    pub fn tunnel_open(&self, took: std::time::Duration) {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.tunnel_open.add(took, 0.0);
    }

    /// A request started (`true`) or finished on the blocking pool.
    pub fn blocking_running(&self, started: bool) {
        use std::sync::atomic::Ordering::Relaxed;
        if started {
            self.blocking_in_flight.fetch_add(1, Relaxed);
        } else {
            self.blocking_in_flight.fetch_sub(1, Relaxed);
        }
    }

    /// One canary tick of the async runtime: how late it fired, and the
    /// runtime's stable counters at that moment.
    pub fn runtime_tick(
        &self,
        lag: std::time::Duration,
        alive_tasks: usize,
        global_queue_depth: usize,
        workers: usize,
    ) {
        let mut rt = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        rt.lag.add(lag, 0.0);
        rt.alive_tasks = alive_tasks as u64;
        rt.global_queue_depth = global_queue_depth as u64;
        rt.workers = workers as u64;
    }

    /// Counts one connection turned away at the connection cap.
    pub fn connection_rejected(&self) {
        self.connections_rejected
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// The scrape: the last snapshot, open `connections`, tunnelled
    /// connections in flight and the HTTP histograms.
    /// Sets node `node`'s `axe_node_state` gauge (`node_watch::STATES`);
    /// `None` drops its series.
    pub fn set_node_state(&self, node: &str, state: Option<&'static str>) {
        let mut m = self.node_state.lock().unwrap_or_else(|e| e.into_inner());
        match state {
            Some(s) => {
                m.insert(node.to_string(), s);
            }
            None => {
                m.remove(node);
            }
        }
    }

    /// Keeps only the series of nodes `keep` (removed nodes drop out).
    pub fn retain_node_states(&self, keep: &[String]) {
        self.node_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|n, _| keep.contains(n));
    }

    /// Requests by their labels, in label order. A method or route the log
    /// calls `other` keeps the name it has here.
    fn http(&self) -> Vec<(String, Timing)> {
        let named = |n: Name, other: &'static str| if n == OTHER { other } else { n.text() };
        let mut all = self.recorder.timings(Event::Http);
        let key = |k: &crate::telemetry::recorder::Key| {
            let [method, route, ..] = k.names;
            (named(method, "OTHER"), named(route, "unknown"), k.number)
        };
        all.sort_by_key(|(k, _)| key(k));
        all.iter()
            .map(|(k, t)| {
                let (method, route, status) = key(k);
                let labels = format!("method=\"{method}\",route=\"{route}\",status=\"{status}\"");
                (labels, *t)
            })
            .collect()
    }

    pub fn render(&self, connections: usize, tunnel_connections: usize) -> String {
        let (mut out, timestamp) = self
            .snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        header(
            &mut out,
            "snapshot_timestamp_seconds",
            "gauge",
            "Unix timestamp of last successful queue snapshot.",
        );
        writeln!(out, "axe_snapshot_timestamp_seconds {timestamp}").unwrap();
        header(
            &mut out,
            "connections",
            "gauge",
            "Accepted open connections including streams and this scrape.",
        );
        writeln!(out, "axe_connections {connections}").unwrap();
        header(
            &mut out,
            "node_state",
            "gauge",
            "1 for each node's current state, 0 for the others; no series before a node connects.",
        );
        let nodes = self
            .node_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for (node, state) in &nodes {
            for s in crate::node_watch::STATES {
                let v = u8::from(*state == s);
                writeln!(out, "axe_node_state{{state=\"{s}\",node=\"{node}\"}} {v}").unwrap();
            }
        }
        header(
            &mut out,
            "connections_rejected_total",
            "counter",
            "Connections answered 503 because the server was at its connection cap.",
        );
        let rejected = self
            .connections_rejected
            .load(std::sync::atomic::Ordering::Relaxed);
        writeln!(out, "axe_connections_rejected_total {rejected}").unwrap();
        header(
            &mut out,
            "board_passes_total",
            "counter",
            "Telegram board passes by bot: one per change on the bot's board topics, plus resyncs.",
        );
        for (bot, n) in self
            .board_passes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            let bot = bot.replace('\\', "\\\\").replace('"', "\\\"");
            writeln!(out, "axe_board_passes_total{{bot=\"{bot}\"}} {n}").unwrap();
        }
        header(
            &mut out,
            "tunnel_connections",
            "gauge",
            "Tunnelled connections in flight (requests, WebSockets, TCP and shell sessions).",
        );
        writeln!(out, "axe_tunnel_connections {tunnel_connections}").unwrap();
        header(
            &mut out,
            "tunnel_bytes_total",
            "counter",
            "Bytes through tunnels: in is towards the node, out is back from it.",
        );
        for (dir, n) in [("in", &self.tunnel_in), ("out", &self.tunnel_out)] {
            for p in Protocol::ALL {
                let n = n[p as usize].load(std::sync::atomic::Ordering::Relaxed);
                let p = p.as_str();
                writeln!(
                    out,
                    "axe_tunnel_bytes_total{{direction=\"{dir}\",protocol=\"{p}\"}} {n}"
                )
                .unwrap();
            }
        }
        header(
            &mut out,
            "http_requests_total",
            "counter",
            "HTTP responses selected; streams counted at response headers.",
        );
        header(&mut out, "http_request_duration_seconds", "histogram", "Time to response selection including request read; excludes stream lifetime and response transfer.");
        let http = self.http();
        for (labels, t) in &http {
            writeln!(out, "axe_http_requests_total{{{labels}}} {}", t.count).unwrap();
            histogram(
                &mut out,
                "http_request_duration_seconds",
                labels,
                &BUCKETS,
                t,
            );
        }
        header(
            &mut out,
            "http_request_cpu_seconds_total",
            "counter",
            "CPU time the request's own work used up to response selection (0 for its async parts).",
        );
        for (labels, t) in &http {
            let cpu = t.cpu;
            writeln!(out, "axe_http_request_cpu_seconds_total{{{labels}}} {cpu}").unwrap();
        }
        header(
            &mut out,
            "dispatcher_operation_duration_seconds",
            "histogram",
            "Node operations (POST /api/dispatcher/operation) by op, handler time.",
        );
        let ops = self.ops.lock().unwrap_or_else(|e| e.into_inner());
        for (op, t) in ops.iter() {
            histogram(
                &mut out,
                "dispatcher_operation_duration_seconds",
                &format!("op=\"{op}\""),
                &BUCKETS,
                t,
            );
        }
        header(
            &mut out,
            "dispatcher_operation_cpu_seconds_total",
            "counter",
            "CPU time of node operations by op.",
        );
        for (op, h) in ops.iter() {
            writeln!(
                out,
                "axe_dispatcher_operation_cpu_seconds_total{{op=\"{op}\"}} {}",
                h.cpu
            )
            .unwrap();
        }
        drop(ops);
        use std::sync::atomic::Ordering::Relaxed;
        let mut waits = self.recorder.timings(Event::DbWait);
        waits.sort_by_key(|(k, _)| k.names[0].text());
        let mut all = Timing::default();
        waits.iter().for_each(|(_, t)| all.merge(t));
        header(
            &mut out,
            "db_lock_wait_seconds_total",
            "counter",
            "Time spent waiting for the server's database lock.",
        );
        writeln!(
            out,
            "axe_db_lock_wait_seconds_total {}",
            all.took.as_secs_f64()
        )
        .unwrap();
        header(
            &mut out,
            "db_lock_acquisitions_total",
            "counter",
            "Times the server's database lock was taken.",
        );
        writeln!(out, "axe_db_lock_acquisitions_total {}", all.count).unwrap();
        header(
            &mut out,
            "db_lock_wait_seconds",
            "histogram",
            "Wait for a database connection by kind: the writer (write) or a read-only one (read).",
        );
        for (key, t) in &waits {
            let conn = format!("conn=\"{}\"", key.names[0].text());
            histogram(&mut out, "db_lock_wait_seconds", &conn, &WAIT_BUCKETS, t);
        }
        let rt = *self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        header(
            &mut out,
            "blocking_in_flight",
            "gauge",
            "Requests running on the server's capped blocking pool.",
        );
        writeln!(
            out,
            "axe_blocking_in_flight {}",
            self.blocking_in_flight.load(Relaxed)
        )
        .unwrap();
        header(
            &mut out,
            "blocking_wait_seconds",
            "histogram",
            "Wait for a blocking-pool permit before a request runs.",
        );
        histogram(
            &mut out,
            "blocking_wait_seconds",
            "",
            &WAIT_BUCKETS,
            &rt.blocking_wait,
        );
        header(
            &mut out,
            "blocking_rejected_total",
            "counter",
            "Requests answered 503 because no blocking-pool permit came within 5 s.",
        );
        writeln!(out, "axe_blocking_rejected_total {}", rt.blocking_rejected).unwrap();
        header(
            &mut out,
            "runtime_lag_seconds",
            "histogram",
            "Lateness of the async runtime's 100 ms canary tick (a blocked worker shows here).",
        );
        histogram(&mut out, "runtime_lag_seconds", "", &WAIT_BUCKETS, &rt.lag);
        header(
            &mut out,
            "tunnel_open_seconds",
            "histogram",
            "From asking the node to open a tunnel connection to its dial-back.",
        );
        histogram(
            &mut out,
            "tunnel_open_seconds",
            "",
            &OPEN_BUCKETS,
            &rt.tunnel_open,
        );
        header(
            &mut out,
            "runtime_alive_tasks",
            "gauge",
            "Tasks alive on the async runtime.",
        );
        writeln!(out, "axe_runtime_alive_tasks {}", rt.alive_tasks).unwrap();
        header(
            &mut out,
            "runtime_global_queue_depth",
            "gauge",
            "Tasks waiting in the async runtime's global queue.",
        );
        writeln!(
            out,
            "axe_runtime_global_queue_depth {}",
            rt.global_queue_depth
        )
        .unwrap();
        header(
            &mut out,
            "runtime_workers",
            "gauge",
            "Worker threads of the async runtime.",
        );
        writeln!(out, "axe_runtime_workers {}", rt.workers).unwrap();
        out
    }

    /// `axe_thread_cpu_seconds_total`, read from this process now (empty off
    /// Linux). Kept out of [`Metrics::render`], which only copies caches.
    pub fn render_threads() -> String {
        let mut out = String::new();
        let threads = thread_cpu();
        if !threads.is_empty() {
            header(
                &mut out,
                "thread_cpu_seconds_total",
                "counter",
                "CPU time of the server's live threads by name; per-connection threads are other.",
            );
            for (name, cpu) in threads {
                writeln!(
                    out,
                    "axe_thread_cpu_seconds_total{{thread=\"{name}\"}} {cpu}"
                )
                .unwrap();
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    #[test]
    fn freed_memory_goes_back_to_the_system() {
        fn resident_mib() -> usize {
            let status = std::fs::read_to_string("/proc/self/status").unwrap();
            let line = status.lines().find(|l| l.starts_with("VmRSS:")).unwrap();
            line.split_whitespace()
                .nth(1)
                .unwrap()
                .parse::<usize>()
                .unwrap()
                / 1024
        }
        // Small blocks, and one in 256 stays: glibc alone returns none of it.
        let mut blocks: Vec<Option<Vec<u8>>> =
            (0..128 * 1024).map(|_| Some(vec![1; 1024])).collect();
        for (i, b) in blocks.iter_mut().enumerate() {
            if i % 256 != 0 {
                *b = None;
            }
        }
        let freed = resident_mib();
        release_freed_memory();
        let released = resident_mib();
        assert!(released + 64 < freed, "{freed} MiB, then {released} MiB");
        drop(blocks);
    }
}
