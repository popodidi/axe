//! The local activity log (`[telemetry]`, `axe telemetry inspect`): what
//! `axe server`, `axe node` and `axe mono` did, how long it took and what
//! failed, as counts. It stays in files on this machine. What of it may be
//! sent, and only when the user was asked, is the list in `telemetry/` at the
//! top of the repository; [`send`] does it.
//!
//! It is recorded at the few places everything passes through, so a new
//! operation, route or warning is covered without code of its own:
//!
//! - the server: `axe_service::Service::dispatch`, `metrics::Metrics`
//!   (HTTP requests, database waits, which `/metrics` shows from here), long-lived connections ([`stream`])
//!   and background jobs ([`job`]), and agent runs as they end
//!   ([`agent_run`]), and once a day how much there is ([`scale`]);
//! - the node: each call to its server (`client.rs`), every child process
//!   ([`child`]) and the machine samples (`node_metrics.rs`);
//! - both: `warn!` and `error!` (`log.rs`) and panics ([`panics`]), by the
//!   place in the source, never by their message.
//!
//! An event holds numbers, yes or no, and names from fixed lists
//! ([`names`]). Those types are the whole of it ([`events::Value`]): text
//! that came from a user has no way in. Calls are added up in memory and
//! written once an hour; only an error or a call slower than 500 ms gets a
//! line of its own ([`recorder`]). [`store`] keeps the files.
pub mod agent_run;
pub mod child;
pub mod choices;
pub mod events;
pub mod names;
pub(crate) mod recorder;
pub mod report;
pub mod scale;
pub mod send;
pub mod store;
pub(crate) mod timing;

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::config::{expand_tilde, Telemetry};
use events::Event;
use names::{
    CallerKind, Code, DbConn, Job, LogLevel, Method, Name, Outcome, Problem, Program, StreamKind,
    NODE_OPS, NONE, OPS, ROUTES,
};
use recorder::{Key, Recorder, Seen};

/// Set to anything but empty, `0` or `false`, nothing is recorded
/// (<https://consoledonottrack.com>).
pub const DO_NOT_TRACK: &str = "DO_NOT_TRACK";

static ON: AtomicBool = AtomicBool::new(false);
static RECORDER: OnceLock<Arc<Recorder>> = OnceLock::new();

/// Why nothing is recorded, if so.
pub fn off_because(cfg: &Telemetry) -> Option<&'static str> {
    let asked = std::env::var(DO_NOT_TRACK)
        .is_ok_and(|v| !matches!(v.trim().to_ascii_lowercase().as_str(), "" | "0" | "false"));
    match (asked, cfg.enabled) {
        (true, _) => Some("DO_NOT_TRACK is set"),
        (_, false) => Some("[telemetry] enabled = false"),
        _ => None,
    }
}

/// Unix seconds.
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Starts recording this process ([`store::PROCESSES`]), unless it is off.
/// Without a folder it can write, nothing is recorded and nothing else
/// changes. Dropping the result ends the log ([`stop`]).
pub fn start(cfg: &Telemetry, process: &'static str) -> Running {
    let dir = expand_tilde(&cfg.dir);
    if let Some(why) = off_because(cfg) {
        // What an earlier run recorded still goes after its seven days.
        store::prune_old(&dir, now());
        // Another process of this kind may be on, and what waits is its own.
        if let Some(_first) = store::take_first(&dir, process) {
            send::start(cfg, process, true);
        }
        crate::info!("axe {process}: local activity log off: {why}");
        return Running;
    }
    let (store, crashed) = match store::Store::open(&dir, process, now(), store::MAX_BYTES) {
        Ok(s) => s,
        Err(e) => {
            crate::info!("axe {process}: no local activity log: {e:#}");
            return Running;
        }
    };
    let first = store.first();
    let _ = scale::LOG.set((dir.clone(), store.slot().to_string()));
    if RECORDER
        .set(Arc::new(Recorder::new(now(), crashed)))
        .is_err()
    {
        return Running;
    }
    let writer = std::thread::Builder::new()
        .name("telemetry".into())
        .spawn(move || {
            if let Some(r) = RECORDER.get() {
                r.run(store, now);
            }
        });
    if writer.is_ok() {
        ON.store(true, Ordering::Release);
        panics();
        crate::info!(
            "axe {process}: local activity log in {} (`axe telemetry inspect`); sending: {}",
            dir.display(),
            send::describe(cfg)
        );
        send::start(cfg, process, first);
    }
    Running
}

/// Ends the log when dropped.
pub struct Running;

impl Drop for Running {
    fn drop(&mut self) {
        stop();
    }
}

/// Writes what is left and ends the log: a process that stops, or becomes
/// another program.
pub fn stop() {
    send::stop();
    if ON.swap(false, Ordering::AcqRel) {
        if let Some(r) = RECORDER.get() {
            r.stop(Duration::from_secs(2));
        }
    }
}

fn on() -> Option<&'static Recorder> {
    if !ON.load(Ordering::Acquire) {
        return None;
    }
    RECORDER.get().map(Arc::as_ref)
}

/// Where a server counts its requests and database waits, for the log and
/// `/metrics` alike: this process's log, or a recorder of the server's own
/// that only counts when there is none.
pub(crate) fn counts() -> Arc<Recorder> {
    let log = RECORDER.get().map(Arc::clone);
    log.unwrap_or_else(|| Arc::new(Recorder::counts_only()))
}

/// Whether this process records.
pub fn recording() -> bool {
    on().is_some()
}

/// Records every panic by its place in the source, then reports it as
/// before. The process may end with it, so it is written at once.
fn panics() {
    let before = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let (Some(r), Some(at)) = (on(), info.location()) {
            let key = Key::new(Event::Panic, &[])
                .code(Code::of(at.file()))
                .number(at.line());
            r.see(moment(key, true), now);
            if std::thread::current().name() != Some("telemetry") {
                r.flush(Duration::from_millis(500));
            }
        }
        before(info);
    }));
}

/// Something with no duration.
fn moment(key: Key, error: bool) -> Seen {
    Seen {
        key,
        took: Duration::ZERO,
        cpu: 0.0,
        error,
        slow_counts: false,
        extra: 0,
    }
}

thread_local! {
    /// Warnings and errors this thread logged, for [`job`].
    static WARNED: Cell<u64> = const { Cell::new(0) };
    /// When the last operation on this thread that got a line of its own
    /// began, and whether it was an error, for [`http`].
    static SINGLE_OP: Cell<Option<(Instant, bool)>> = const { Cell::new(None) };
}

/// Something stopped axe from working. `to_version`: the version an upgrade
/// was to, else 0.
pub fn critical(problem: Problem, to_version: u32) {
    if let Some(r) = on() {
        CRITICAL.store(true, Ordering::Relaxed);
        let key = Key::new(Event::Critical, &[problem.name()]).number(to_version);
        r.see(moment(key, true), now);
    }
}

/// Whether this process recorded a [`critical`] problem.
static CRITICAL: AtomicBool = AtomicBool::new(false);

/// This process ends with an error. In its first minute it never got to
/// work, which is a problem of its own unless another one says why.
pub fn ended_with_error() {
    let young = on().is_some_and(|r| r.uptime() < Duration::from_secs(60));
    if young && !CRITICAL.load(Ordering::Relaxed) {
        critical(Problem::StartFailed, 0);
    }
}

/// `v0.18.1` as the number `critical` takes: 18001. A commit is 0.
pub fn version_number(tag: &str) -> u32 {
    let parts: Option<Vec<u32>> = tag
        .trim_start_matches('v')
        .split('.')
        .map(|p| p.parse().ok().filter(|n| *n < 1000))
        .collect();
    match parts.as_deref() {
        Some([major, minor, patch]) => major * 1_000_000 + minor * 1000 + patch,
        _ => 0,
    }
}

/// How long the server must not answer before it counts as [`critical`].
const UNREACHABLE: Duration = Duration::from_secs(3600);

/// Tells one long outage once: `since` when nothing answered, and whether it
/// was told.
fn outage(state: &mut Option<(Instant, bool)>, answered: bool, now: Instant) -> bool {
    if answered {
        *state = None;
        return false;
    }
    let (since, told) = state.get_or_insert((now, false));
    now.duration_since(*since) >= UNREACHABLE && !std::mem::replace(told, true)
}

/// `warn!` and `error!` call it with their own place in the source. The
/// message is not passed.
pub fn logged(level: LogLevel, file: &'static str, line: u32) {
    if let Some(r) = on() {
        WARNED.set(WARNED.get() + 1);
        let key = Key::new(Event::Log, &[level.name()])
            .code(Code::of(file))
            .number(line);
        r.see(moment(key, level == LogLevel::Error), now);
    }
}

/// Runs operation `op` (its id) and records it; `status` is the answer's
/// HTTP status.
pub fn op<T>(op: &str, caller: CallerKind, run: impl FnOnce() -> T, status: fn(&T) -> u16) -> T {
    let Some(r) = on() else { return run() };
    let started = Instant::now();
    let (out, cpu) = crate::metrics::with_thread_cpu(run);
    let status = status(&out);
    let outcome = Outcome::of_status(status);
    let took = started.elapsed();
    if outcome.is_error() || took > recorder::SLOW {
        SINGLE_OP.set(Some((started, outcome.is_error())));
    }
    r.see(
        Seen {
            key: Key::new(Event::Op, &[OPS.get(op), caller.name(), outcome.name()]),
            took,
            cpu,
            error: outcome.is_error(),
            slow_counts: true,
            extra: status.into(),
        },
        now,
    );
    out
}

/// One HTTP request, seen on the thread that answered it; `route` is its
/// template (`metrics::route`). One slow or failed call is one line: where
/// its operation has one, the request gets none.
pub(crate) fn http(
    r: &Recorder,
    method: &str,
    route: &'static str,
    status: u16,
    took: Duration,
    cpu: f64,
) {
    let error = status >= 500;
    let told = SINGLE_OP
        .take()
        .is_some_and(|(began, op_error)| began.elapsed() <= took && (op_error || !error));
    r.see(
        Seen {
            key: Key::new(Event::Http, &[Method::of(method).name(), ROUTES.get(route)])
                .number(status.into()),
            took,
            cpu,
            error: error && !told,
            slow_counts: !told,
            extra: 0,
        },
        now,
    );
}

/// A wait for a database connection.
pub(crate) fn db_wait(r: &Recorder, conn: DbConn, took: Duration) {
    r.see(
        Seen {
            slow_counts: true,
            took,
            ..moment(Key::new(Event::DbWait, &[conn.name()]), false)
        },
        now,
    );
}

/// One attempt of a call to the server. `path` only picks the route's
/// template and `op` the node operation's name. `status`: `None` when there
/// was no answer.
pub(crate) fn call(
    method: &str,
    path: &str,
    op: Option<&str>,
    status: Option<u16>,
    took: Duration,
) {
    let Some(r) = on() else { return };
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let parts: Vec<String> = path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    let outcome = status.map_or(Outcome::Unreachable, Outcome::of_status);
    static OUTAGE: Mutex<Option<(Instant, bool)>> = Mutex::new(None);
    let told = outage(
        &mut OUTAGE.lock().unwrap_or_else(|e| e.into_inner()),
        status.is_some(),
        Instant::now(),
    );
    if told {
        critical(Problem::ServerUnreachable, 0);
    }
    let key = Key::new(
        Event::Call,
        &[
            Method::of(method).name(),
            ROUTES.get(crate::metrics::route(&parts)),
            op.map_or(NONE, |o| -> Name { NODE_OPS.get(o) }),
            outcome.name(),
        ],
    );
    r.see(
        Seen {
            key,
            took,
            cpu: 0.0,
            error: outcome.is_error(),
            slow_counts: true,
            extra: status.unwrap_or(0).into(),
        },
        now,
    );
}

fn child_started(program: Program) {
    if let Some(r) = on() {
        let key = Key::new(Event::ChildStart, &[program.name()]);
        r.see(moment(key, false), now);
    }
}

fn child_ended(program: Program, took: Duration, outcome: Outcome, exit: u32) {
    if let Some(r) = on() {
        if outcome == Outcome::NotStarted && matches!(program, Program::TaskRun | Program::BotRun) {
            critical(Problem::NoAgentRun, 0);
        }
        let key = Key::new(Event::ChildExit, &[program.name(), outcome.name()]);
        // Git and version probes answer questions with their exit code, and a
        // shell ends with its last command's: a non-zero one is no error by itself.
        let asked = matches!(
            program,
            Program::Git | Program::Axe | Program::Harness | Program::Shell
        );
        let error = outcome.is_error() && !(asked && outcome == Outcome::Failed);
        r.see(
            Seen {
                took,
                extra: exit,
                ..moment(key, error)
            },
            now,
        );
    }
}

/// A long-lived connection, open until this is dropped.
#[must_use]
#[derive(Debug)]
pub struct Stream(Option<(StreamKind, Instant)>);

pub fn stream(kind: StreamKind) -> Stream {
    Stream(on().map(|r| {
        r.stream_opened(kind);
        (kind, Instant::now())
    }))
}

impl Drop for Stream {
    fn drop(&mut self) {
        if let (Some(r), Some((kind, since))) = (on(), self.0) {
            r.stream_closed(kind, since.elapsed());
        }
    }
}

/// Marks the [`job`] pass on this thread as failed, for an error it hands
/// back instead of logging it.
pub fn failed() {
    WARNED.set(WARNED.get() + 1);
}

/// Runs one pass of a background job on this thread and records it. It
/// failed when it logged a warning or an error, or said so ([`failed`]).
pub fn job<T>(job: Job, pass: impl FnOnce() -> T) -> T {
    let Some(r) = on() else { return pass() };
    let (started, warned) = (Instant::now(), WARNED.get());
    let (out, cpu) = crate::metrics::with_thread_cpu(pass);
    let outcome = match WARNED.get() == warned {
        true => Outcome::Ok,
        false => Outcome::Failed,
    };
    r.see(
        Seen {
            key: Key::new(Event::Job, &[job.name(), outcome.name()]),
            took: started.elapsed(),
            cpu,
            error: outcome.is_error(),
            // A long poll waits on purpose.
            slow_counts: job != Job::TelegramPoll,
            extra: 0,
        },
        now,
    );
    out
}

/// One sample of the node's machine.
pub fn machine(s: &crate::node_metrics::Sample) {
    let Some(r) = on() else { return };
    let share = |used: Option<u64>, total: Option<u64>| match (used, total) {
        (Some(u), Some(t)) if t > 0 => Some(u as f64 * 100.0 / t as f64),
        _ => None,
    };
    let disk_used = s
        .disk_total_bytes
        .zip(s.disk_free_bytes)
        .map(|(total, free)| total.saturating_sub(free));
    r.machine([
        s.cpu_percent,
        share(s.mem_used_bytes, s.mem_total_bytes),
        share(disk_used, s.disk_total_bytes),
        s.load1,
        s.net_rx_bytes_per_second,
        s.net_tx_bytes_per_second,
    ]);
}

/// What is kept in `cfg`'s folder, oldest first ([`store::read_all`]).
pub fn read(cfg: &Telemetry) -> Vec<(&'static str, serde_json::Value)> {
    store::read_all(&expand_tilde(&cfg.dir), now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_numbers() {
        assert_eq!(version_number("v0.18.1"), 18_001);
        assert_eq!(version_number("1.2.3"), 1_002_003);
        for none in ["", "0123abc", "v1.2", "v1.2.3-rc.1", "v1.2.4000"] {
            assert_eq!(version_number(none), 0, "{none}");
        }
    }

    #[test]
    fn a_long_outage_is_told_once() {
        let mut state = None;
        let start = Instant::now();
        let mut at = |minutes: u64, answered| {
            outage(
                &mut state,
                answered,
                start + Duration::from_secs(minutes * 60),
            )
        };
        assert!(!at(0, false));
        assert!(!at(59, false));
        assert!(at(60, false));
        assert!(!at(200, false));
        assert!(!at(201, true));
        assert!(!at(202, false));
        assert!(at(262, false));
    }

    /// What recording adds to one operation, from one thread and from eight
    /// at once. It turns recording on for the whole program, so by hand and
    /// alone: `DO_NOT_TRACK= cargo test --release -p axe-core --lib
    /// cost_of_one_operation -- --ignored --nocapture`.
    #[test]
    #[ignore = "a measurement"]
    fn cost_of_one_operation() {
        const CALLS: u32 = 500_000;
        let each = |threads: u32| {
            let started = Instant::now();
            std::thread::scope(|s| {
                for _ in 0..threads {
                    s.spawn(|| {
                        for _ in 0..CALLS {
                            op("task.list", CallerKind::Bot, || (), |_| 200);
                        }
                    });
                }
            });
            started.elapsed() / CALLS
        };
        let off = [each(1), each(8)];
        let dir = tempfile::tempdir().unwrap();
        let cfg = Telemetry {
            enabled: true,
            dir: dir.path().display().to_string(),
            ..Default::default()
        };
        let _running = start(&cfg, "server");
        assert!(recording(), "unset DO_NOT_TRACK");
        println!(
            "one thread, eight threads: off {off:?}, on {:?}",
            [each(1), each(8)]
        );
    }
}
