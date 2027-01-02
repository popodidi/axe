//! Totals in memory, and the thread that writes them.
//!
//! A hook takes one lock for one map update and returns; it never touches a
//! file. The writer thread wakes every few seconds, takes what is there and
//! writes it with no lock held. Whatever fails there (a full disk, a folder
//! it may not write) is dropped: axe never sees it.
//!
//! `/metrics` reads the same totals ([`Recorder::timings`]). A scrape wants
//! them since the process started and the log by the hour, so those events
//! ([`since_start`]) are never reset: an hour is what came since it began.
//! A server without a log counts them in a recorder of its own
//! ([`Recorder::counts_only`]).
use std::collections::{BTreeMap, HashMap};
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use super::events::{Event, Row, Value, BOUNDS_MS, BUCKETS};
use super::names::{Code, Name, StreamKind, NONE};
use super::store::{Store, DAY};
use super::timing::Timing;

pub const HOUR: u64 = 3600;
/// A call slower than this is also recorded on its own.
pub const SLOW: Duration = Duration::from_millis(500);
/// How often the writer looks.
const TICK: Duration = Duration::from_secs(5);
/// How often the current hour's totals are kept on disk: what a crash loses.
const CHECKPOINT: u64 = 60;
/// Single lines a minute; more are only counted.
const SINGLES_A_MINUTE: usize = 60;
/// Keys at once. The fixed lists allow more, no real process comes near.
const MAX_KEYS: usize = 5000;

/// What an event is counted by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Key {
    pub event: Event,
    /// As many as the event's shape names; the rest [`NONE`].
    pub names: [Name; 5],
    pub number: u32,
    pub code: Code,
}

impl Key {
    pub fn new(event: Event, names: &[Name]) -> Key {
        let mut all = [NONE; 5];
        for (to, from) in all.iter_mut().zip(names) {
            *to = *from;
        }
        Key {
            event,
            names: all,
            number: 0,
            code: Code::OTHER,
        }
    }

    pub fn number(mut self, n: u32) -> Key {
        self.number = n;
        self
    }

    pub fn code(mut self, c: Code) -> Key {
        self.code = c;
        self
    }

    fn fields(&self) -> Vec<(&'static str, Value)> {
        let s = self.event.shape();
        let mut out: Vec<_> = s
            .names
            .iter()
            .zip(self.names)
            .map(|((f, _), n)| (*f, Value::Name(n)))
            .collect();
        if s.code {
            out.push(("code", Value::Code(self.code)));
        }
        out.extend(s.number.map(|n| (n, Value::Count(self.number.into()))));
        out
    }
}

/// One thing that happened.
#[derive(Debug, Clone, Copy)]
pub struct Seen {
    pub key: Key,
    pub took: Duration,
    /// CPU seconds.
    pub cpu: f64,
    /// Recorded on its own too, whatever it took.
    pub error: bool,
    /// Recorded on its own when slower than [`SLOW`].
    pub slow_counts: bool,
    /// The single line's extra number (a status, an exit code).
    pub extra: u32,
}

#[derive(Debug, Clone, Copy, Default)]
struct Total {
    all: Timing,
    /// `all` when the hour began.
    before: Timing,
    /// The hour's longest.
    most: Duration,
}

/// Whether `/metrics` shows the event, so its totals outlive the hour.
fn since_start(event: Event) -> bool {
    matches!(event, Event::Http | Event::DbWait)
}

impl Total {
    /// The hour's line; none when nothing happened in it.
    fn row(&self, at: u64, run: u64, key: &Key) -> Option<Row> {
        let hour = self.all.since(&self.before);
        if hour.count == 0 {
            return None;
        }
        let s = key.event.shape();
        let mut fields = key.fields();
        fields.push(("count", Value::Count(hour.count)));
        if s.timed {
            fields.push(("ms", ms(hour.took)));
            fields.push(("max_ms", ms(self.most)));
        }
        if s.cpu {
            fields.push(("cpu_ms", Value::Number(hour.cpu * 1000.0)));
        }
        if s.timed {
            let within = BOUNDS_MS.iter().map(|b| hour.within_us(b * 1000));
            let mut below = 0;
            for (name, n) in BUCKETS.iter().zip(within.chain([hour.count])) {
                // A bucket that is not written is 0.
                if n > below {
                    fields.push((*name, Value::Count(n - below)));
                }
                below = n;
            }
        }
        Some(Row {
            at,
            run,
            event: s.name,
            fields,
        })
    }
}

fn ms(d: Duration) -> Value {
    Value::Number(d.as_secs_f64() * 1000.0)
}

#[derive(Debug, Clone, Copy, Default)]
struct Stream {
    open: u64,
    peak: u64,
    opened: u64,
    closed: u64,
    took: Duration,
    most: Duration,
}

/// An average and a peak.
#[derive(Debug, Clone, Copy, Default)]
struct Gauge {
    sum: f64,
    n: u32,
    peak: f64,
}

impl Gauge {
    fn add(&mut self, v: Option<f64>) {
        if let Some(v) = v.filter(|v| v.is_finite()) {
            self.sum += v;
            self.n += 1;
            self.peak = self.peak.max(v);
        }
    }
}

/// The gauges of a `machine` line, in its field order.
const GAUGES: [(&str, &str); 6] = [
    ("cpu_percent", "cpu_percent_peak"),
    ("memory_percent", "memory_percent_peak"),
    ("disk_percent", "disk_percent_peak"),
    ("load", "load_peak"),
    (
        "received_bytes_per_second",
        "received_bytes_per_second_peak",
    ),
    ("sent_bytes_per_second", "sent_bytes_per_second_peak"),
];

struct State {
    /// The hour the totals are of (Unix seconds).
    hour: u64,
    totals: HashMap<Key, Total>,
    /// The hour's counts by range ([`super::events::Ranges`]).
    ranges: HashMap<Key, BTreeMap<&'static str, u64>>,
    singles: Vec<(u64, Seen)>,
    /// The minute `in_minute` counts.
    minute: u64,
    in_minute: usize,
    left_out: u64,
    streams: Vec<(StreamKind, Stream)>,
    samples: u64,
    machine: [Gauge; GAUGES.len()],
    /// Uptime and CPU already reported in earlier hours.
    said: (Duration, f64),
    memory_peak: u64,
    /// The disk had no room at the last write.
    disk_full: bool,
}

pub struct Recorder {
    state: Mutex<State>,
    run: u64,
    started: Instant,
    after_crash: bool,
    /// Whether there is a log: without one, only what `/metrics` shows is
    /// counted.
    logs: bool,
    writer: Mutex<Orders>,
    wake: Condvar,
    done: Condvar,
}

/// What the writer is asked for: passes wanted and done, and to stop.
#[derive(Default)]
struct Orders {
    wanted: u64,
    done: u64,
    stop: bool,
    ended: bool,
}

/// What one look of the writer found to write.
struct Work {
    singles: Vec<Row>,
    /// An hour that is over, and its totals.
    closed: Option<(u64, Vec<Row>)>,
    open: Option<Vec<Row>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Recorder {
    pub fn new(now: u64, after_crash: bool) -> Recorder {
        Recorder {
            state: Mutex::new(State {
                hour: now / HOUR * HOUR,
                totals: HashMap::new(),
                ranges: HashMap::new(),
                singles: Vec::new(),
                minute: 0,
                in_minute: 0,
                left_out: 0,
                streams: Vec::new(),
                samples: 0,
                machine: Default::default(),
                said: Default::default(),
                memory_peak: 0,
                disk_full: false,
            }),
            run: now,
            started: Instant::now(),
            after_crash,
            logs: true,
            writer: Mutex::default(),
            wake: Condvar::new(),
            done: Condvar::new(),
        }
    }

    /// One with no log: nothing is written and nothing kept but the totals
    /// `/metrics` shows.
    pub fn counts_only() -> Recorder {
        Recorder {
            logs: false,
            ..Recorder::new(0, false)
        }
    }

    /// `event`'s totals since the process started, by key.
    pub fn timings(&self, event: Event) -> Vec<(Key, Timing)> {
        debug_assert!(since_start(event));
        let st = lock(&self.state);
        let of = st.totals.iter().filter(|(k, _)| k.event == event);
        of.map(|(k, t)| (*k, t.all)).collect()
    }

    pub fn see(&self, s: Seen, now: impl FnOnce() -> u64) {
        let single = self.logs && (s.error || (s.slow_counts && s.took > SLOW));
        // The clock is read only for a line of its own.
        let at = if single { now() } else { 0 };
        let mut st = lock(&self.state);
        if st.totals.len() < MAX_KEYS || st.totals.contains_key(&s.key) {
            let t = st.totals.entry(s.key).or_default();
            t.all.add(s.took, s.cpu);
            t.most = t.most.max(s.took);
        }
        if single {
            if st.minute != at / 60 {
                (st.minute, st.in_minute) = (at / 60, 0);
            }
            // The second bound holds when no writer empties the list.
            if st.in_minute < SINGLES_A_MINUTE && st.singles.len() < 10 * SINGLES_A_MINUTE {
                st.in_minute += 1;
                st.singles.push((at, s));
            } else {
                st.left_out += 1;
            }
        }
    }

    /// One thing counted by range: `fields` has one for each that is known.
    pub fn see_ranges(&self, key: Key, fields: &[&'static str]) {
        let mut st = lock(&self.state);
        if st.totals.len() >= MAX_KEYS && !st.totals.contains_key(&key) {
            return;
        }
        st.totals
            .entry(key)
            .or_default()
            .all
            .add(Duration::ZERO, 0.0);
        let counts = st.ranges.entry(key).or_default();
        for f in fields {
            *counts.entry(f).or_default() += 1;
        }
    }

    /// The day (UTC, since 1970) what is counted now goes to.
    pub fn day(&self) -> u64 {
        lock(&self.state).hour / DAY
    }

    /// Counts each of `keys` once, if that is still of `day`.
    pub fn see_on(&self, day: u64, keys: &[Key]) -> bool {
        let mut st = lock(&self.state);
        if st.hour / DAY != day {
            return false;
        }
        for key in keys {
            let t = st.totals.entry(*key).or_default();
            t.all.add(Duration::ZERO, 0.0);
        }
        true
    }

    pub fn uptime(&self) -> Duration {
        self.started.elapsed()
    }

    pub fn stream_opened(&self, kind: StreamKind) {
        let mut st = lock(&self.state);
        let s = stream(&mut st.streams, kind);
        s.open += 1;
        s.opened += 1;
        s.peak = s.peak.max(s.open);
    }

    pub fn stream_closed(&self, kind: StreamKind, took: Duration) {
        let mut st = lock(&self.state);
        let s = stream(&mut st.streams, kind);
        s.open = s.open.saturating_sub(1);
        s.closed += 1;
        s.took += took;
        s.most = s.most.max(took);
    }

    /// One sample of the machine, in [`GAUGES`] order.
    pub fn machine(&self, values: [Option<f64>; GAUGES.len()]) {
        let mut st = lock(&self.state);
        st.samples += 1;
        for (g, v) in st.machine.iter_mut().zip(values) {
            g.add(v);
        }
    }

    /// The current hour's totals as lines.
    fn totals(&self, st: &mut State) -> Vec<Row> {
        let (at, run) = (st.hour, self.run);
        let row = |event, fields| Row {
            at,
            run,
            event,
            fields,
        };
        let mut rows: Vec<Row> = st
            .totals
            .iter()
            .filter_map(|(k, t)| {
                let mut row = t.row(at, run, k)?;
                let counts = st.ranges.get(k).into_iter().flatten();
                row.fields
                    .extend(counts.map(|(f, n)| (*f, Value::Count(*n))));
                Some(row)
            })
            .collect();
        for (kind, s) in &st.streams {
            rows.push(row(
                "stream",
                vec![
                    ("stream", Value::Name(kind.name())),
                    ("opened", Value::Count(s.opened)),
                    ("closed", Value::Count(s.closed)),
                    ("peak_open", Value::Count(s.peak)),
                    ("ms", ms(s.took)),
                    ("max_ms", ms(s.most)),
                ],
            ));
        }
        if st.samples > 0 {
            let mut fields = vec![("samples", Value::Count(st.samples))];
            for ((avg, peak), g) in GAUGES.iter().zip(&st.machine) {
                if g.n > 0 {
                    fields.push((avg, Value::Number(g.sum / f64::from(g.n))));
                    fields.push((peak, Value::Number(g.peak)));
                }
            }
            rows.push(row("machine", fields));
        }
        st.memory_peak = st.memory_peak.max(memory_bytes());
        let (major, minor, patch, build) = version();
        let up = self.started.elapsed().saturating_sub(st.said.0);
        let mut fields = vec![
            ("major", Value::Count(major)),
            ("minor", Value::Count(minor)),
            ("patch", Value::Count(patch)),
            ("build", Value::Count(build)),
            ("after_crash", Value::Bool(self.after_crash)),
            ("uptime_seconds", Value::Count(up.as_secs())),
            (
                "cpu_ms",
                Value::Number((process_cpu_seconds() - st.said.1).max(0.0) * 1000.0),
            ),
        ];
        if st.memory_peak > 0 {
            fields.push(("memory_bytes_peak", Value::Count(st.memory_peak)));
        }
        fields.push(("singles_left_out", Value::Count(st.left_out)));
        rows.push(row("process", fields));
        rows
    }

    /// Starts the next hour's totals; what is still open stays open.
    fn roll(&self, st: &mut State, now: u64) {
        st.hour = now / HOUR * HOUR;
        st.totals.retain(|k, _| since_start(k.event));
        st.ranges.clear();
        for t in st.totals.values_mut() {
            (t.before, t.most) = (t.all, Duration::ZERO);
        }
        st.streams.retain(|(_, s)| s.open > 0);
        for (_, s) in &mut st.streams {
            *s = Stream {
                open: s.open,
                peak: s.open,
                ..Stream::default()
            };
        }
        (st.samples, st.machine, st.left_out) = Default::default();
        st.said = (self.started.elapsed(), process_cpu_seconds());
        st.memory_peak = 0;
    }

    /// What is due at `now`. `last` ends the current hour as it is, for a
    /// process that stops.
    fn take(&self, now: u64, open: bool, last: bool) -> Work {
        let mut guard = lock(&self.state);
        let st = &mut *guard;
        let singles = std::mem::take(&mut st.singles);
        let (mut closed, mut totals) = (None, None);
        // Any other hour: a clock set back starts a new one too.
        if last || now / HOUR * HOUR != st.hour {
            closed = Some((st.hour, self.totals(st)));
            self.roll(st, now);
        } else if open {
            totals = Some(self.totals(st));
        }
        drop(guard);
        let singles = singles
            .into_iter()
            .map(|(at, s)| {
                let shape = s.key.event.shape();
                let (event, extra) = shape.single.unwrap_or((shape.name, None));
                let mut fields = s.key.fields();
                fields.extend(extra.map(|x| (x, Value::Count(s.extra.into()))));
                if shape.timed {
                    fields.push(("ms", ms(s.took)));
                }
                if shape.cpu {
                    fields.push(("cpu_ms", Value::Number(s.cpu * 1000.0)));
                }
                Row {
                    at,
                    run: self.run,
                    event,
                    fields,
                }
            })
            .collect();
        Work {
            singles,
            closed,
            open: totals,
        }
    }

    /// One look of the writer: writes what is due. Errors are dropped.
    pub fn write(&self, store: &Store, now: u64, open: bool, last: bool) {
        let lines = |rows: &[Row]| rows.iter().map(Row::line).collect::<Vec<_>>();
        let work = self.take(now, open, last);
        let full = |r: anyhow::Result<()>| {
            r.is_err_and(|e| {
                let e = e.downcast_ref::<std::io::Error>();
                e.is_some_and(|e| e.kind() == std::io::ErrorKind::StorageFull)
            })
        };
        let mut disk_full = full(store.append(now, &lines(&work.singles), now));
        let wrote = !work.singles.is_empty() || work.open.is_some();
        if let Some((hour, rows)) = work.closed {
            store.close(hour, &lines(&rows), now);
        }
        if let Some(rows) = work.open {
            disk_full |= full(store.checkpoint(&lines(&rows)));
        }
        // Told once there is room again: before, it could not be written.
        if wrote && std::mem::replace(&mut lock(&self.state).disk_full, disk_full) && !disk_full {
            super::critical(super::names::Problem::DiskFull, 0);
        }
    }

    /// The writer thread, until [`Recorder::stop`].
    pub fn run(&self, store: Store, now: impl Fn() -> u64) {
        let tick = crate::test_timer::timer(TICK);
        let every = crate::test_timer::timer(Duration::from_secs(CHECKPOINT));
        let mut kept: Option<Instant> = None;
        loop {
            let (wanted, stop) = {
                let g = lock(&self.writer);
                let (g, _) = self
                    .wake
                    .wait_timeout_while(g, tick, |o| o.wanted == o.done && !o.stop)
                    .unwrap_or_else(|e| e.into_inner());
                (g.wanted, g.stop)
            };
            let asked = wanted != lock(&self.writer).done;
            let open = asked || kept.is_none_or(|t| t.elapsed() >= every);
            if open {
                kept = Some(Instant::now());
            }
            self.write(&store, now(), open, stop);
            if stop {
                // The slot is free before anyone waiting goes on.
                drop(store);
                lock(&self.writer).ended = true;
                self.done.notify_all();
                return;
            }
            lock(&self.writer).done = wanted;
            self.done.notify_all();
        }
    }

    /// Has the writer write everything now, and waits for it up to `limit`.
    pub fn flush(&self, limit: Duration) {
        let mut g = lock(&self.writer);
        g.wanted += 1;
        let want = g.wanted;
        self.wake.notify_all();
        let _ = self
            .done
            .wait_timeout_while(g, limit, |o| o.done < want && !o.ended);
    }

    /// Ends the log as a process does that stops by itself.
    pub fn stop(&self, limit: Duration) {
        let mut g = lock(&self.writer);
        g.stop = true;
        self.wake.notify_all();
        let _ = self.done.wait_timeout_while(g, limit, |o| !o.ended);
    }
}

fn stream(streams: &mut Vec<(StreamKind, Stream)>, kind: StreamKind) -> &mut Stream {
    let i = match streams.iter().position(|(k, _)| *k == kind) {
        Some(i) => i,
        None => {
            streams.push((kind, Stream::default()));
            streams.len() - 1
        }
    };
    &mut streams[i].1
}

/// This build as numbers: the version, and the commit's first 48 bits (0
/// when not known).
fn version() -> (u64, u64, u64, u64) {
    let mut v = env!("CARGO_PKG_VERSION")
        .split(['.', '-'])
        .map(|p| p.parse().unwrap_or(0));
    let mut next = || v.next().unwrap_or(0);
    let commit = crate::version::build().commit.unwrap_or_default();
    let build = commit
        .get(..12)
        .and_then(|c| u64::from_str_radix(c, 16).ok())
        .unwrap_or(0);
    (next(), next(), next(), build)
}

fn process_cpu_seconds() -> f64 {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: `t` is a valid timespec for the call to fill.
    match unsafe { libc::clock_gettime(libc::CLOCK_PROCESS_CPUTIME_ID, &mut t) } {
        0 => t.tv_sec as f64 + t.tv_nsec as f64 / 1e9,
        _ => 0.0,
    }
}

/// Resident memory now; 0 where there is no `/proc`.
fn memory_bytes() -> u64 {
    let pages = std::fs::read_to_string("/proc/self/statm")
        .ok()
        .and_then(|s| s.split_whitespace().nth(1)?.parse::<u64>().ok())
        .unwrap_or(0);
    // SAFETY: sysconf has no preconditions.
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    pages * u64::try_from(page).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::super::events::tests::check;
    use super::super::names::{
        Amount, CallerKind, DbConn, Item, Job, LogLevel, Method, Outcome, Program, SessionKind,
        Trigger, OPS,
    };
    use super::super::store::{read_all, MAX_BYTES};
    use super::*;

    // Before today: an open file is aged by its real modification time.
    const NOW: u64 = 1_700_000_000;

    fn seen(key: Key, took_ms: u64, error: bool) -> Seen {
        Seen {
            key,
            took: Duration::from_millis(took_ms),
            cpu: 0.001,
            error,
            slow_counts: true,
            extra: 500,
        }
    }

    fn op() -> Key {
        Key::new(
            Event::Op,
            &[
                OPS.get("task.add"),
                CallerKind::Bot.name(),
                Outcome::Ok.name(),
            ],
        )
    }

    fn rows(w: &Work) -> Vec<serde_json::Value> {
        let all = w.closed.iter().flat_map(|(_, r)| r);
        all.chain(w.open.iter().flatten())
            .chain(&w.singles)
            .map(|r| check(&r.line()))
            .collect()
    }

    fn of<'a>(rows: &'a [serde_json::Value], event: &str) -> Vec<&'a serde_json::Value> {
        rows.iter().filter(|r| r["event"] == event).collect()
    }

    #[test]
    fn calls_are_counted_and_only_slow_ones_and_errors_stand_alone() {
        let r = Recorder::new(NOW, false);
        for took in [0, 5, 5, 40, 700] {
            r.see(seen(op(), took, false), || NOW + 1);
        }
        r.see(seen(op(), 1, true), || NOW + 2);
        let rows = rows(&r.take(NOW, true, false));
        let total = of(&rows, "op");
        assert_eq!(total.len(), 1);
        assert_eq!(total[0]["op"], "task.add");
        assert_eq!(total[0]["count"], 6);
        assert_eq!(total[0]["ms"], 751.0);
        assert_eq!(total[0]["max_ms"], 700.0);
        assert_eq!(total[0]["under_10ms"], 2);
        assert_eq!(total[0]["over_500ms"], 1);
        assert_eq!(total[0]["under_500ms"], serde_json::Value::Null);
        let single = of(&rows, "op_single");
        assert_eq!(single.len(), 2);
        assert_eq!(
            (single[0]["at"].as_u64(), single[0]["ms"].as_f64()),
            (Some(NOW + 1), Some(700.0))
        );
        assert_eq!(single[1]["status"], 500);
    }

    /// Every type is written, and as `events.json` says ([`check`]).
    #[test]
    fn every_event_is_written_as_defined() {
        let r = Recorder::new(NOW, true);
        let code = Code::of("crates/axe-core/src/log.rs");
        for key in [
            op(),
            Key::new(
                Event::Http,
                &[
                    Method::Get.name(),
                    super::super::names::ROUTES.get("/healthz"),
                ],
            )
            .number(200),
            Key::new(Event::DbWait, &[DbConn::Read.name()]),
            Key::new(Event::Job, &[Job::Forms.name(), Outcome::Failed.name()]),
            Key::new(
                Event::Call,
                &[
                    Method::Post.name(),
                    super::super::names::OTHER,
                    NONE,
                    Outcome::Unreachable.name(),
                ],
            ),
            Key::new(Event::ChildStart, &[Program::Git.name()]),
            Key::new(
                Event::ChildExit,
                &[Program::TaskRun.name(), Outcome::Killed.name()],
            ),
            Key::new(Event::Log, &[LogLevel::Error.name()])
                .code(code)
                .number(9),
            Key::new(Event::Panic, &[]).code(code).number(9),
            Key::new(
                Event::Critical,
                &[super::super::names::Problem::Database.name()],
            ),
        ] {
            let single = key.event.shape().single.is_some();
            r.see(seen(key, 3, single), || NOW);
        }
        let run = Key::new(
            Event::AgentRun,
            &[
                super::super::names::HARNESSES.get("codex"),
                super::super::names::model("gpt-6.2-sol"),
                Trigger::Chat.name(),
                SessionKind::Fresh.name(),
                Outcome::Ok.name(),
            ],
        );
        r.see_ranges(run, &["ran_under_10s", "no_reply"]);
        r.see_ranges(run, &["ran_under_10s", "last_reply_under_45s"]);
        let bots = Key::new(Event::Scale, &[Item::Bot.name(), Amount::of(4).name()]);
        assert!(r.see_on(NOW / DAY, &[bots]));
        r.stream_opened(StreamKind::Chat);
        r.stream_closed(StreamKind::Chat, Duration::from_secs(9));
        r.machine([Some(10.0), None, Some(f64::NAN), Some(1.0), None, Some(3.0)]);
        r.machine([Some(30.0), None, None, Some(1.0), None, None]);
        let rows = rows(&r.take(NOW, true, false));
        let written: std::collections::BTreeSet<&str> =
            rows.iter().map(|r| r["event"].as_str().unwrap()).collect();
        let defined = super::super::events::defs()
            .iter()
            .map(|d| d.name)
            .collect();
        assert_eq!(written, defined);
        let m = of(&rows, "machine")[0];
        assert_eq!(
            (&m["cpu_percent"], &m["cpu_percent_peak"]),
            (&20.0.into(), &30.0.into())
        );
        assert!(m.get("disk_percent").is_none());
        assert_eq!(of(&rows, "process")[0]["after_crash"], true);
        let run = of(&rows, "agent_run")[0];
        assert_eq!(
            (&run["count"], &run["ran_under_10s"]),
            (&2.into(), &2.into())
        );
        assert_eq!(run["last_reply_under_45s"], 1);
        assert!(run.get("ran_under_30s").is_none(), "{run}");
        // The next hour starts at nothing.
        r.take(NOW + HOUR, false, false);
        let next = r.take(NOW + HOUR, true, false);
        assert!(next.open.unwrap().iter().all(|r| r.event != "agent_run"));
    }

    /// The writer begins the new day's hour a little late: what is counted
    /// before that would be in the log as yesterday's.
    #[test]
    fn a_days_count_waits_for_the_day() {
        let (day, r) = (NOW / DAY, Recorder::new(NOW, false));
        let bots = Key::new(Event::Scale, &[Item::Bot.name(), Amount::of(0).name()]);
        assert!(!r.see_on(day + 1, &[bots]));
        assert!(of(&rows(&r.take(NOW, true, false)), "scale").is_empty());
        let next = (day + 1) * DAY;
        r.take(next, false, false);
        assert_eq!(r.day(), day + 1);
        assert!(r.see_on(day + 1, &[bots]));
        let rows = rows(&r.take(next, true, false));
        let line = of(&rows, "scale")[0];
        assert_eq!(
            (&line["at"], &line["total"], &line["active"]),
            (&next.into(), &"0".into(), &"none".into())
        );
    }

    #[test]
    fn a_flood_of_errors_is_counted_not_written() {
        let r = Recorder::new(NOW, false);
        for _ in 0..10_000 {
            r.see(seen(op(), 1, true), || NOW);
        }
        let rows = rows(&r.take(NOW, true, false));
        assert_eq!(of(&rows, "op_single").len(), SINGLES_A_MINUTE);
        assert_eq!(of(&rows, "op")[0]["count"], 10_000);
        assert_eq!(
            of(&rows, "process")[0]["singles_left_out"],
            10_000 - SINGLES_A_MINUTE as u64
        );
        // The next minute has room again.
        r.see(seen(op(), 1, true), || NOW + 60);
        assert_eq!(r.take(NOW + 60, false, false).singles.len(), 1);
    }

    #[test]
    fn an_hour_ends_and_open_streams_go_on() {
        let r = Recorder::new(NOW, false);
        r.see(seen(op(), 1, false), || NOW);
        r.stream_opened(StreamKind::Chat);
        r.stream_opened(StreamKind::Changes);
        r.stream_closed(StreamKind::Changes, Duration::from_secs(1));
        let w = r.take(NOW + HOUR, true, false);
        assert_eq!(w.closed.as_ref().unwrap().0, NOW / HOUR * HOUR);
        assert_eq!(of(&rows(&w), "op").len(), 1);
        let next = rows(&r.take(NOW + HOUR, true, false));
        assert!(of(&next, "op").is_empty());
        let streams = of(&next, "stream");
        assert_eq!(streams.len(), 1, "{next:?}");
        assert_eq!(
            (&streams[0]["peak_open"], &streams[0]["opened"]),
            (&1.into(), &0.into())
        );
    }

    /// `/metrics` counts from the start of the process, the log by the hour.
    #[test]
    fn an_hour_ends_and_metrics_count_on() {
        let http = Key::new(Event::Http, &[Method::Get.name()]).number(200);
        let r = Recorder::new(NOW, false);
        r.see(seen(http, 700, false), || NOW);
        r.see(seen(op(), 3, false), || NOW);
        r.take(NOW + HOUR, true, false);
        assert!(of(&rows(&r.take(NOW + HOUR, true, false)), "http").is_empty());
        r.see(seen(http, 5, false), || NOW + HOUR);
        let hour = rows(&r.take(NOW + HOUR, true, false));
        assert!(of(&hour, "op").is_empty());
        let hour = of(&hour, "http")[0];
        assert_eq!(
            (
                &hour["count"],
                &hour["ms"],
                &hour["max_ms"],
                &hour["cpu_ms"]
            ),
            (&1.into(), &5.0.into(), &5.0.into(), &1.0.into())
        );
        assert_eq!(hour["under_10ms"], 1);
        assert!(hour.get("over_500ms").is_none());
        let all = r.timings(Event::Http);
        assert_eq!(all.len(), 1);
        assert_eq!(
            (all[0].1.count, all[0].1.took),
            (2, Duration::from_millis(705))
        );
    }

    #[test]
    fn without_a_log_only_the_totals_are_kept() {
        let r = Recorder::counts_only();
        let key = Key::new(Event::DbWait, &[DbConn::Read.name()]);
        r.see(seen(key, 900, true), || panic!("no line of its own"));
        assert_eq!(r.timings(Event::DbWait)[0].1.count, 1);
        assert!(lock(&r.state).singles.is_empty());
    }

    #[test]
    fn a_disk_that_takes_nothing_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _) = Store::open(dir.path(), "server", NOW, MAX_BYTES).unwrap();
        std::fs::remove_dir_all(dir.path()).unwrap();
        let r = Recorder::new(NOW, false);
        for hour in 0..3 {
            r.see(seen(op(), 900, true), || NOW);
            r.write(&store, NOW + hour * HOUR, true, false);
        }
        // Nothing piles up in memory meanwhile.
        let st = lock(&r.state);
        assert!(st.singles.is_empty() && st.totals.is_empty());
    }

    #[test]
    fn the_writer_keeps_the_hour_and_stops_when_told() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _) = Store::open(dir.path(), "node", NOW, MAX_BYTES).unwrap();
        let r = std::sync::Arc::new(Recorder::new(NOW, false));
        let r2 = std::sync::Arc::clone(&r);
        let t = std::thread::spawn(move || r2.run(store, || NOW));
        r.see(seen(op(), 1, false), || NOW);
        r.flush(Duration::from_secs(20));
        let ops = |n| {
            let all = read_all(dir.path(), NOW);
            let ops: Vec<_> = all.iter().filter(|(_, v)| v["event"] == "op").collect();
            assert_eq!(ops.len(), 1);
            assert_eq!(ops[0].1["count"], n);
        };
        ops(1);
        r.see(seen(op(), 1, false), || NOW);
        r.stop(Duration::from_secs(20));
        t.join().unwrap();
        ops(2);
        assert!(!dir.path().join("node-1.open").exists());
    }
}
