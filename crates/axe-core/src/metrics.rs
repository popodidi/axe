//! Bounded operational telemetry. No user-provided strings enter metric labels.
use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::Mutex;
use std::time::Instant;

use anyhow::Result;
use rusqlite::Connection;

const BUCKETS: [f64; 8] = [0.005, 0.01, 0.025, 0.1, 0.5, 1.0, 5.0, 30.0];
type Key = (&'static str, &'static str, u16);

#[derive(Default)]
struct Histogram {
    count: u64,
    sum: f64,
    buckets: [u64; 8],
}

/// Owner values every unlisted owner falls back to (`other`), a task with
/// no owner reports as (`unowned`), or every owner is summed into (`all`).
pub const RESERVED: [&str; 3] = ["other", "all", "unowned"];

#[derive(Default)]
pub struct Metrics {
    /// Owners with their own `owner` value (`[metrics] owners`).
    owners: Vec<String>,
    /// Labels with `axe_label_*` series (`[metrics] labels`).
    labels: Vec<String>,
    http: Mutex<BTreeMap<Key, Histogram>>,
    snapshot: Mutex<(String, f64)>,
    /// Bytes through tunnels: browser to app, app to browser.
    tunnel_in: std::sync::atomic::AtomicU64,
    tunnel_out: std::sync::atomic::AtomicU64,
    /// Connections answered 503 because the server was at its cap.
    connections_rejected: std::sync::atomic::AtomicU64,
    /// The node's state (`node_watch::state`); `None`: no node known.
    node_state: Mutex<Option<&'static str>>,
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
        ["api", "tasks"] => "/api/tasks",
        ["api", "tasks", _] => "/api/tasks/:id",
        ["api", "tasks", _, "events" | "notes" | "artifacts" | "deps" | "approve" | "abort" | "protect" | "routine"
        | "classify"] => "/api/tasks/:id/action",
        ["api", "routines"] => "/api/routines",
        ["api", "routines", _] => "/api/routines/:id",
        ["api", "routines", _, "history" | "events" | "pause" | "resume" | "archive" | "trigger"] => {
            "/api/routines/:id/action"
        }
        ["api", "bots"] => "/api/bots",
        ["api", "bots", _] => "/api/bots/:name",
        ["api", "bots", _, "wakes" | "events" | "activity" | "notes" | "inbox" | "pause" | "resume" | "stop"
        | "rename" | "reset"] => "/api/bots/:name/action",
        ["api", "goals"] => "/api/goals",
        ["api", "goals", _] => "/api/goals/:name",
        ["api", "goals", _, "events" | "activate" | "pause" | "resume" | "done" | "drop" | "join" | "leave"
        | "rename"] => "/api/goals/:name/action",
        ["api", "bot-runs"] => "/api/bot-runs",
        ["api", "bot-runs", _] => "/api/bot-runs/:id",
        ["api", "bot-runs", _, "log"] => "/api/bot-runs/:id/log",
        ["api", "bot-runs", _, "meta"] => "/api/bot-runs/:id/meta",
        ["api", "node"] => "/api/node",
        ["api", "node", "metrics"] => "/api/node/metrics",
        ["api", "node", "tunnels"] => "/api/node/tunnels",
        ["api", "stats", "history"] => "/api/stats/history",
        ["api", "stats", "flow"] => "/api/stats/flow",
        ["api", "runs"] => "/api/runs",
        ["api", "runs", _, "log"] => "/api/runs/:id/log",
        ["api", "runs", _, "meta"] => "/api/runs/:id/meta",
        ["api", "sessions", _] => "/api/sessions/:id",
        ["api", "dispatcher"] => "/api/dispatcher",
        ["api", "dispatcher", "tunnel", _] => "/api/dispatcher/tunnel",
        ["api", "dispatcher", "connect" | "recovery" | "log-catalog" | "admission" | "adopt-logs" | "reconcile"
        | "register" | "operation" | "upgrade"] => "/api/dispatcher/action",
        ["api", "config"] => "/api/config",
        ["api", "overview"] => "/api/overview",
        ["api", "version"] => "/api/version",
        ["api", "admission"] => "/api/admission",
        ["api", "claim"] => "/api/claim",
        ["api", "stream"] => "/api/stream",
        ["api", "backup"] => "/api/backup",
        ["api", "session" | "session-end"] => "/api/session",
        ["login"] => "/login",
        ["api", "login-links"] => "/api/login-links",
        ["api", "blobs"] => "/api/blobs",
        ["api", "blobs", "resolve"] => "/api/blobs/resolve",
        ["api", "blobs", _] => "/api/blobs/:sha",
        ["api", "blobs", _, "link"] => "/api/blobs/:sha/link",
        ["api", "docs"] => "/api/docs",
        ["api", "store", "stats"] => "/api/store/stats",
        ["api", "docs", "file" | "log" | "diff" | "attachments" | "attach" | "detach" | "rm"] => {
            "/api/docs/action"
        }
        ["b", ..] => "/b",
        _ => "unknown",
    }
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

impl Metrics {
    /// Metrics that report `owners` by name (every other owner `other`)
    /// and, per label in `labels`, the label series.
    pub fn new(owners: &[String], labels: &[String]) -> Metrics {
        Metrics {
            owners: owners.to_vec(),
            labels: labels.to_vec(),
            ..Default::default()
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

    pub fn observe(&self, method: &str, route: &'static str, status: u16, start: Instant) {
        let method = match method {
            "GET" => "GET",
            "POST" => "POST",
            "PATCH" => "PATCH",
            "PUT" => "PUT",
            "DELETE" => "DELETE",
            "HEAD" => "HEAD",
            "OPTIONS" => "OPTIONS",
            _ => "OTHER",
        };
        let seconds = start.elapsed().as_secs_f64();
        let mut http = self.http.lock().unwrap_or_else(|e| e.into_inner());
        let h = http.entry((method, route, status)).or_default();
        h.count += 1;
        h.sum += seconds;
        for (i, bound) in BUCKETS.iter().enumerate() {
            h.buckets[i] += u64::from(seconds <= *bound);
        }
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
        let now = time::OffsetDateTime::now_utc().unix_timestamp() as f64;
        *self.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = (out, now);
        Ok(())
    }

    /// Adds one tunnelled request's bytes.
    pub fn tunnel_bytes(&self, bytes_in: u64, bytes_out: u64) {
        use std::sync::atomic::Ordering::Relaxed;
        self.tunnel_in.fetch_add(bytes_in, Relaxed);
        self.tunnel_out.fetch_add(bytes_out, Relaxed);
    }

    /// Counts one connection turned away at the connection cap.
    pub fn connection_rejected(&self) {
        self.connections_rejected
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }

    /// The scrape: the last snapshot, open `connections`, tunnelled
    /// connections in flight and the HTTP histograms.
    /// Sets the `axe_node_state` gauge (`node_watch::STATES`, or `None`).
    pub fn set_node_state(&self, state: Option<&'static str>) {
        *self.node_state.lock().unwrap_or_else(|e| e.into_inner()) = state;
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
            "1 for the node's current state, 0 for the others; all 0 when no node has connected.",
        );
        let node = *self.node_state.lock().unwrap_or_else(|e| e.into_inner());
        for s in crate::node_watch::STATES {
            let v = u8::from(node == Some(s));
            writeln!(out, "axe_node_state{{state=\"{s}\"}} {v}").unwrap();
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
            "tunnel_connections",
            "gauge",
            "Tunnelled connections in flight (requests and WebSockets).",
        );
        writeln!(out, "axe_tunnel_connections {tunnel_connections}").unwrap();
        header(
            &mut out,
            "tunnel_bytes_total",
            "counter",
            "Bytes through tunnels: in is browser to app, out is app to browser.",
        );
        for (dir, n) in [("in", &self.tunnel_in), ("out", &self.tunnel_out)] {
            let n = n.load(std::sync::atomic::Ordering::Relaxed);
            writeln!(out, "axe_tunnel_bytes_total{{direction=\"{dir}\"}} {n}").unwrap();
        }
        header(
            &mut out,
            "http_requests_total",
            "counter",
            "HTTP responses selected; streams counted at response headers.",
        );
        header(&mut out, "http_request_duration_seconds", "histogram", "Time to response selection including request read; excludes stream lifetime and response transfer.");
        let http = self.http.lock().unwrap_or_else(|e| e.into_inner());
        for ((method, route, status), h) in http.iter() {
            let labels = format!("method=\"{method}\",route=\"{route}\",status=\"{status}\"");
            writeln!(out, "axe_http_requests_total{{{labels}}} {}", h.count).unwrap();
            for (i, bound) in BUCKETS.iter().enumerate() {
                writeln!(
                    out,
                    "axe_http_request_duration_seconds_bucket{{{labels},le=\"{bound}\"}} {}",
                    h.buckets[i]
                )
                .unwrap();
            }
            writeln!(out, "axe_http_request_duration_seconds_bucket{{{labels},le=\"+Inf\"}} {}\naxe_http_request_duration_seconds_count{{{labels}}} {}\naxe_http_request_duration_seconds_sum{{{labels}}} {}",h.count,h.count,h.sum).unwrap();
        }
        out
    }
}
