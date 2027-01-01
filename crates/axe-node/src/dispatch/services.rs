//! Services in the node (`service.rs` holds the declarations).
//!
//! The node runs every declared, enabled service as a child process
//! (`sh -c <command>`, its own process group) in its folder (the owning
//! bot's run folder `<run_root>/bot-<home>/`; a relative cwd is under it,
//! an absolute one wins; a service no bot owns, from before task 3390, does
//! not start) with its output appended to `<log_dir>/services/<name>.log` (a log
//! still at the older `services/<bot>/<name>.log` moves there at the next
//! start), rotated past `[services] log_bytes` with one previous file kept. A process that exits is restarted by its
//! policy after a delay that doubles with each quick crash in a row (a run
//! shorter than `stable_seconds`), up to `restart_max_seconds`.
//! `crash_loop_restarts` quick crashes in a row are a crash loop: the owning
//! bot is woken; a loop still going `escalate_after_seconds` later alerts the
//! owner too. A stop sends SIGTERM to the process group and SIGKILL after
//! `stop_grace_seconds`. On a drain (an upgrade or restart) the owning bots
//! are woken first and the services keep running for `stop_warn_seconds`.
//!
//! A scheduled service (one with a `Schedule`) is `scheduled` between runs
//! and starts at each cron time in its time zone. There is one run at a
//! time: a run time that comes while the last run is still going is skipped
//! (with a line in the log). A run still going `timeout_seconds` after its
//! start gets SIGTERM, then SIGKILL after `stop_grace_seconds`; it counts as
//! a failure, as a non-zero exit or a failed start, and none is retried
//! before the next run time. When the supervisor first sees a scheduled
//! service (the node started, or the service is new) and a run time passed
//! since its last run (the start the server last stored), or since its
//! declaration if it never ran, it runs once at once: the one catch-up, so
//! however many run times the node missed while down, none is replayed
//! beyond it. `catch_up: false` turns it off. A draining node starts no
//! scheduled run.
//!
//! [`Supervisor`] holds the processes and takes the time as an argument, so
//! tests drive it with their own clock ([`Supervisor::with_clock`] maps it
//! to wall time for schedules); the node syncs it with the
//! server ([`Supervisor::apply`], [`Supervisor::statuses`]) and sends the
//! notices it returns.
use axe_core::telemetry::child::{Child, Start as _};
use axe_core::telemetry::names::Program;
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};

use axe_core::run_roots::RunRoots;

use crate::config::Services as Cfg;
use crate::push::{Live, Push};
use crate::service::{Notice, Service, Status};

/// Variables a service never inherits from the node: they belong to
/// task and bot runs. The node's own credentials (`AXE_TOKEN*`) go too
/// (`strip_node_token`): a service gets no API access unless it opts in,
/// and then only a token scoped to its owner bot ([`service_token`]; store
/// doc harvis/docs/decisions/axe-principal-isolation.md §3.5).
const ENV_REMOVE: [&str; 6] = [
    "AXE_TASK",
    "AXE_TUNNEL_URL",
    "AXE_WORKTREE",
    "AXE_BOT_RUN",
    "AXE_SESSION",
    "AXE_SECRETS_DIR",
];

/// The log file of service `name` (names are unique on the server).
pub fn log_path(log_root: &Path, name: &str) -> PathBuf {
    log_root.join("services").join(format!("{name}.log"))
}

/// The last `lines` lines of a service log (and of its rotated file when the
/// current one is shorter), for `axe service log`.
pub fn tail(log_root: &Path, name: &str, lines: usize) -> Result<String> {
    crate::db::validate_name("service", name)?;
    let path = log_path(log_root, name);
    let read = |p: &Path| -> Result<String> {
        let mut f = File::open(p)?;
        let len = f.metadata()?.len();
        // Enough for the lines asked for at a generous line length.
        let window = (lines as u64 * 512).max(64 * 1024);
        f.seek(SeekFrom::Start(len.saturating_sub(window)))?;
        let mut buf = Vec::new();
        f.read_to_end(&mut buf)?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    };
    let current = match read(&path) {
        Ok(t) => t,
        Err(_) if !path.exists() => bail!("no log yet for service {name} on this node"),
        Err(e) => return Err(e),
    };
    let mut text = current;
    if text.lines().count() < lines {
        if let Ok(old) = read(&path.with_extension("log.1")) {
            text = old + &text;
        }
    }
    let all: Vec<&str> = text.lines().collect();
    Ok(all[all.len().saturating_sub(lines)..].join("\n"))
}

fn wall() -> String {
    crate::db::now()
}

fn wall_in(d: Duration) -> String {
    crate::bot::ts(crate::remote::epoch() + d.as_secs() as i64)
}

fn exit_text(s: ExitStatus) -> String {
    match (s.code(), s.signal()) {
        (Some(c), _) => format!("exit {c}"),
        (None, Some(sig)) => format!("signal {sig}"),
        _ => "exited".into(),
    }
}

fn human(d: Duration) -> String {
    let s = d.as_secs();
    if s >= 3600 && s.is_multiple_of(3600) {
        format!("{}h", s / 3600)
    } else if s >= 60 && s.is_multiple_of(60) {
        format!("{}m", s / 60)
    } else {
        format!("{s}s")
    }
}

struct Proc {
    /// The definition the process runs (or will run).
    svc: Service,
    /// Declared and enabled.
    want: bool,
    child: Option<Child>,
    started: Option<Instant>,
    status: Status,
    /// Quick crashes in a row.
    quick: u32,
    next_start: Option<Instant>,
    /// SIGTERM sent at.
    term_at: Option<Instant>,
    /// A changed definition to run once the old process stopped.
    pending: Option<Service>,
    /// The crash loop in progress: since when, and whether the owner was
    /// alerted.
    crash_loop: Option<(Instant, i64)>,
    escalated: bool,
    /// A scheduled service: the next run time (epoch seconds), and whether
    /// the live run is past its timeout.
    next_run: Option<i64>,
    timed_out: bool,
}

impl Proc {
    /// First sight of `svc` at `now` (wall `epoch`): a long-running service
    /// starts at once, a scheduled one waits for its next run time, or runs
    /// once at once to catch up ([`catch_up`]). A scheduled service keeps
    /// its last run as the server stored it. A long-running service the
    /// server stored as `exited` (it ended and its policy did not restart
    /// it) stays exited, unless its policy is `always` or its declaration
    /// was updated after its last start: a node restart or upgrade never
    /// runs a finished service again by itself.
    fn new(svc: Service, now: Instant, epoch: i64) -> Self {
        let want = svc.enabled;
        let mut status = Status {
            state: if want { "starting" } else { "stopped" }.into(),
            ..Status::default()
        };
        let finished = want
            && svc.spec.schedule.is_none()
            && svc.status.state == "exited"
            && svc.spec.restart != "always"
            && !updated_after(&svc.updated_at, svc.status.started_at.as_deref());
        if finished {
            status.state = "exited".into();
            status.started_at = svc.status.started_at.clone();
            status.last_exit = svc.status.last_exit.clone();
        }
        if svc.spec.schedule.is_some() {
            status.started_at = svc.status.started_at.clone();
            status.finished_at = svc.status.finished_at.clone();
            status.last_exit = svc.status.last_exit.clone();
        }
        let mut p = Proc {
            want,
            child: None,
            started: None,
            status,
            quick: 0,
            next_start: None,
            term_at: None,
            pending: None,
            crash_loop: None,
            escalated: false,
            next_run: None,
            timed_out: false,
            svc,
        };
        if want && !finished {
            p.arm(now, epoch);
            if catch_up(&p.svc, epoch) {
                p.next_run = Some(epoch);
            }
        }
        p
    }

    fn scheduled(&self) -> bool {
        self.svc.spec.schedule.is_some()
    }

    /// Ready to run its definition: a long-running service starts at `now`,
    /// a scheduled one waits for its next run time after `epoch`.
    fn arm(&mut self, now: Instant, epoch: i64) {
        self.status.next_start_at = None;
        if self.scheduled() {
            self.next_start = None;
            self.status.state = "scheduled".into();
            self.plan(epoch);
        } else {
            self.next_run = None;
            self.status.next_run_at = None;
            self.next_start = Some(now);
            self.status.state = "starting".into();
        }
    }

    /// The next run time after `epoch`.
    fn plan(&mut self, epoch: i64) {
        let Some(sch) = &self.svc.spec.schedule else {
            return;
        };
        match sch.next_after(epoch) {
            Ok(t) => {
                self.next_run = Some(t);
                self.status.next_run_at = Some(crate::bot::ts(t));
            }
            Err(e) => {
                self.next_run = None;
                self.status.next_run_at = None;
                self.status.error = Some(format!("schedule: {e:#}"));
            }
        }
    }

    fn alive(&self) -> bool {
        self.child.is_some()
    }

    /// A long-running service that ended and was not restarted by its
    /// policy (`exited`): a node-wide stop leaves it so, and the next node
    /// start does not run it again ([`Proc::new`]).
    fn finished(&self) -> bool {
        !self.alive() && !self.scheduled() && self.status.state == "exited"
    }

    fn signal(&self, sig: i32) {
        if let Some(c) = &self.child {
            // Its own process group (`process_group(0)`): the group id is its pid.
            unsafe {
                libc::kill(-(c.id() as i32), sig);
            }
        }
    }

    /// Sends SIGTERM once; SIGKILL follows after the grace period ([`Supervisor::tick`]).
    fn terminate(&mut self, now: Instant) {
        self.next_start = None;
        self.next_run = None;
        self.status.next_run_at = None;
        if self.alive() && self.term_at.is_none() {
            self.signal(libc::SIGTERM);
            self.term_at = Some(now);
            self.status.state = "stopping".into();
        }
        if !self.alive() {
            self.status.state = "stopped".into();
            self.status.next_start_at = None;
        }
    }

    fn clear_loop(&mut self) {
        self.quick = 0;
        self.crash_loop = None;
        self.escalated = false;
        self.status.crash_loop_since = None;
    }
}

/// Whether `updated_at` is newer than `started_at` (or no start was recorded):
/// the declaration changed or was toggled after the process last started, so
/// an `exited` service runs again.
fn updated_after(updated_at: &str, started_at: Option<&str>) -> bool {
    let parse = |s: &str| {
        time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).ok()
    };
    let Some(updated) = parse(updated_at) else {
        return false;
    };
    match started_at.and_then(parse) {
        Some(started) => updated > started,
        None => true,
    }
}

/// Whether a scheduled service seen for the first time at `epoch` runs once
/// at once: catch-up is on and a run time passed since its last run start
/// (or, never run, its last declaration change), so a run was missed.
fn catch_up(svc: &Service, epoch: i64) -> bool {
    let Some(sch) = svc.spec.schedule.as_ref().filter(|s| s.catch_up) else {
        return false;
    };
    let since = svc
        .status
        .started_at
        .as_deref()
        .unwrap_or(svc.updated_at.as_str());
    match (crate::bot::epoch_of(since), sch.latest_at(epoch)) {
        (Some(since), Ok(last)) => last > since,
        _ => false,
    }
}

/// Mints an opted-in service's API token by service name, at the fence of
/// its lease when it has one (`POST /api/dispatcher/service-token`).
pub type Minter = Box<dyn Fn(&str, Option<i64>) -> Result<String> + Send>;

pub struct Supervisor {
    cfg: Cfg,
    /// Mints the API token of a service that opted in
    /// ([`crate::service::NewService::api_token`]); none: such a service
    /// does not start.
    minter: Option<Minter>,
    /// When the server was last heard, and the live services the self-fence
    /// kills ([`start`]).
    push: Option<Arc<Push>>,
    log_root: PathBuf,
    run_roots: RunRoots,
    server_url: Option<String>,
    procs: BTreeMap<String, Proc>,
    /// For tests: this instant is this wall time (epoch seconds). None: the
    /// real wall clock.
    clock: Option<(Instant, i64)>,
    /// The node is draining: no scheduled run starts (it would be stopped
    /// in moments); a run time missed meanwhile is caught up at its start.
    hold: bool,
}

impl Supervisor {
    pub fn new(
        cfg: Cfg,
        log_root: PathBuf,
        run_roots: impl Into<RunRoots>,
        server_url: Option<String>,
    ) -> Self {
        Supervisor {
            cfg,
            minter: None,
            push: None,
            log_root,
            run_roots: run_roots.into(),
            server_url,
            procs: BTreeMap::new(),
            clock: None,
            hold: false,
        }
    }

    /// Mints opted-in services' API tokens with `m`.
    pub fn with_minter(mut self, m: Minter) -> Self {
        self.minter = Some(m);
        self
    }

    /// Starts and lists services under a lease fence by what `p` heard.
    pub fn with_push(mut self, p: Arc<Push>) -> Self {
        self.push = Some(p);
        self
    }

    /// While `hold`, no scheduled run starts (a drain).
    pub fn hold_runs(&mut self, hold: bool) {
        self.hold = hold;
    }

    /// Reads instant `at` as wall time `epoch` (and the rest relative to
    /// it), for schedules driven by a test clock.
    pub fn with_clock(mut self, at: Instant, epoch: i64) -> Self {
        self.clock = Some((at, epoch));
        self
    }

    /// The wall time (epoch seconds) at `now`.
    fn epoch(&self, now: Instant) -> i64 {
        match self.clock {
            Some((at, epoch)) if now >= at => epoch + now.duration_since(at).as_secs() as i64,
            Some((at, epoch)) => epoch - at.duration_since(now).as_secs() as i64,
            None => crate::remote::epoch(),
        }
    }

    /// Services with a live process.
    pub fn alive(&self) -> usize {
        self.procs.values().filter(|p| p.alive()).count()
    }

    /// A live service that uses the run folder `dir` of the bot keyed by
    /// `home`: one of that bot's, or one whose own cwd is in it.
    pub fn using(&self, home: &str, dir: &Path) -> Option<&str> {
        self.procs
            .values()
            .filter(|p| p.alive())
            .find(|p| {
                p.svc.home == home
                    || p.svc
                        .spec
                        .cwd
                        .as_ref()
                        .is_some_and(|c| Path::new(c).starts_with(dir))
            })
            .map(|p| p.svc.name.as_str())
    }

    /// Live processes per owning bot: long-running services, then
    /// scheduled (cron) service runs.
    pub fn alive_by_kind(&self) -> (BTreeMap<String, u32>, BTreeMap<String, u32>) {
        let (mut long, mut cron) = (BTreeMap::new(), BTreeMap::new());
        for p in self.procs.values().filter(|p| p.alive()) {
            let m = if p.scheduled() { &mut cron } else { &mut long };
            *m.entry(p.svc.bot.clone()).or_default() += 1;
        }
        (long, cron)
    }

    /// Each bot's services with a live process (not those no bot owns).
    pub fn alive_by_bot(&self) -> BTreeMap<String, Vec<String>> {
        let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for p in self
            .procs
            .values()
            .filter(|p| p.alive() && !p.svc.bot.is_empty())
        {
            out.entry(p.svc.bot.clone())
                .or_default()
                .push(p.svc.name.clone());
        }
        out
    }

    /// The fence each service runs under (store doc ST-2 B), keyed by name:
    /// those with one; a service that is turned off keeps its own.
    pub fn fences(&self) -> BTreeMap<String, i64> {
        self.procs
            .iter()
            .filter_map(|(k, p)| p.svc.fence.map(|f| (k.clone(), f)))
            .collect()
    }

    /// The node lost the server for the self-fence time (store doc ST-2 B):
    /// kills every service running under a lease fence (SIGKILL to its
    /// process group) and forgets it, so nothing restarts it until the
    /// server, reached again, declares it to this node. Services with no
    /// fence (a bot on one node, an older server) keep running, unless the
    /// last list said otherwise ([`Push::keeps`]). Returns the services
    /// fenced.
    pub fn fence(&mut self, push: &Push) -> Vec<String> {
        let fenced: Vec<String> = self
            .procs
            .iter()
            .filter(|(k, p)| !push.keeps(k, p.svc.fence.is_some()))
            .map(|(k, _)| k.clone())
            .collect();
        for k in &fenced {
            if let Some(mut p) = self.procs.remove(k) {
                p.signal(libc::SIGKILL);
                if let Some(mut c) = p.child.take() {
                    let _ = c.wait();
                }
                note_exit(&self.log_root, &p.svc, "fenced: the node lost the server");
            }
        }
        fenced
    }

    /// The live services, for the self-fence watcher
    /// ([`crate::push::watch`]).
    pub fn live(&self) -> std::collections::HashMap<String, Live> {
        let live = |(k, p): (&String, &Proc)| {
            let group = p.child.as_ref()?.id();
            let fenced = p.svc.fence.is_some();
            Some((k.clone(), Live { group, fenced }))
        };
        self.procs.iter().filter_map(live).collect()
    }

    /// What each service is doing, keyed by name.
    pub fn statuses(&self) -> BTreeMap<String, Status> {
        self.procs
            .iter()
            .map(|(k, p)| (k.clone(), p.status.clone()))
            .collect()
    }

    /// Follows the declarations: starts new and enabled services, stops
    /// disabled and removed ones, and restarts a service whose definition
    /// changed.
    /// A scheduled service's changed definition waits for the end of its
    /// current run.
    pub fn apply(&mut self, decls: &[Service], now: Instant) {
        let epoch = self.epoch(now);
        let mut seen = std::collections::BTreeSet::new();
        for d in decls {
            let key = d.key();
            seen.insert(key.clone());
            let Some(p) = self.procs.get_mut(&key) else {
                self.procs.insert(key, Proc::new(d.clone(), now, epoch));
                continue;
            };
            let changed = p.svc.spec != d.spec
                || p.svc.home != d.home
                || p.svc.bot != d.bot
                || p.svc.tunnel_url != d.tunnel_url;
            // A new lease (its fence moved on): the process runs under a
            // stale one, so it starts again under the new fence.
            let refenced = p.svc.fence.is_some() && d.fence.is_some() && p.svc.fence != d.fence;
            if refenced && p.want && d.enabled && p.alive() {
                p.clear_loop();
                p.pending = Some(d.clone());
                p.terminate(now);
            } else if d.enabled && !p.want {
                // Started again: a fresh start, no backoff.
                p.want = true;
                p.clear_loop();
                if p.term_at.is_some() {
                    p.pending = Some(d.clone());
                } else if !p.alive() {
                    p.svc = d.clone();
                    p.arm(now, epoch);
                }
            } else if !d.enabled && p.want {
                p.want = false;
                p.pending = None;
                p.clear_loop();
                p.terminate(now);
            } else if changed && p.want {
                p.clear_loop();
                if p.alive() && p.scheduled() {
                    // Its run goes on; the definition applies after it.
                    p.pending = Some(d.clone());
                } else if p.alive() {
                    p.pending = Some(d.clone());
                    p.terminate(now);
                } else {
                    p.svc = d.clone();
                    p.arm(now, epoch);
                }
            } else if p.want
                && p.finished()
                && updated_after(&d.updated_at, p.status.started_at.as_deref())
            {
                // Stopped and started (or changed) before this node read it.
                p.clear_loop();
                p.svc = d.clone();
                p.arm(now, epoch);
            }
            if !p.alive() && p.pending.is_none() {
                p.svc = d.clone();
            }
            // One that is turned off runs under its lease until it is gone: the
            // self-fence still ends it.
            if !refenced && d.enabled {
                p.svc.fence = d.fence;
            }
            p.svc.enabled = d.enabled;
        }
        for (key, p) in &mut self.procs {
            if !seen.contains(key) {
                p.want = false;
                p.pending = None;
                p.svc.enabled = false;
                p.terminate(now);
            }
        }
        // Removed and stopped: forgotten.
        self.procs.retain(|k, p| seen.contains(k) || p.alive());
    }

    /// Stops, for good, what `decls` do not have the node run, and starts
    /// nothing: a node that takes no new declarations still says it has read
    /// them, and another node may then run what it lost.
    pub fn apply_stops(&mut self, decls: &[Service], now: Instant) {
        for (key, p) in self.procs.iter_mut().filter(|(_, p)| p.want) {
            if !decls.iter().any(|d| d.enabled && d.key() == *key) {
                p.want = false;
                p.pending = None;
                p.svc.enabled = false;
                p.clear_loop();
                p.terminate(now);
            }
        }
    }

    /// One supervision step at `now`: reaps exits and schedules restarts,
    /// kills processes past their grace period, starts due ones, rotates
    /// logs. Returns the notices for the owning bots.
    pub fn tick(&mut self, now: Instant) -> Vec<Notice> {
        let mut notices = Vec::new();
        let cfg = self.cfg.clone();
        let grace = Duration::from_secs(cfg.stop_grace_seconds);
        let stable = Duration::from_secs(cfg.stable_seconds);
        let epoch = self.epoch(now);
        let keys: Vec<String> = self.procs.keys().cloned().collect();
        for key in keys {
            if self.procs[&key].scheduled() {
                self.tick_scheduled(&key, now, epoch);
                continue;
            }
            let p = self.procs.get_mut(&key).expect("key from map");
            // Reap.
            let exited = match p.child.as_mut().map(|c| c.try_wait()) {
                Some(Ok(Some(st))) => Some(st),
                Some(Err(e)) => {
                    axe_core::warn!("axe node: service {key}: wait failed: {e}");
                    None
                }
                _ => None,
            };
            if let Some(st) = exited {
                p.child = None;
                p.status.pid = None;
                p.status.last_exit = Some(exit_text(st));
                let ran = p.started.map_or(Duration::ZERO, |s| now.duration_since(s));
                note_exit(&self.log_root, &p.svc, &exit_text(st));
                if p.term_at.take().is_some() {
                    // Stopped by us: a new definition starts at once.
                    match p.pending.take() {
                        Some(next) if p.want => {
                            p.svc = next;
                            p.arm(now, epoch);
                        }
                        _ => {
                            p.status.state = "stopped".into();
                            p.status.next_start_at = None;
                        }
                    }
                } else {
                    let restart = p.want
                        && match p.svc.spec.restart.as_str() {
                            "always" => true,
                            "on-failure" => !st.success(),
                            _ => false,
                        };
                    if !st.success() {
                        p.status.failures += 1;
                    }
                    if ran >= stable {
                        p.clear_loop();
                    } else if !st.success() || restart {
                        p.quick += 1;
                    }
                    if restart {
                        self_schedule(p, &cfg, now, &mut notices);
                    } else {
                        p.status.state = "exited".into();
                        p.status.next_start_at = None;
                    }
                }
            }
            // A stable run ends the backoff and any crash loop.
            if p.alive()
                && p.started.is_some_and(|s| now.duration_since(s) >= stable)
                && p.quick > 0
            {
                p.clear_loop();
            }
            // A crash loop the bot did not fix: the owner hears of it.
            if let Some((since, epoch)) = p.crash_loop {
                let after = Duration::from_secs(cfg.escalate_after_seconds);
                if !p.escalated && p.want && now.duration_since(since) >= after {
                    p.escalated = true;
                    notices.push(Notice {
                        bot: p.svc.bot.clone(),
                        kind: "escalate".into(),
                        services: vec![p.svc.name.clone()],
                        text: format!(
                            "Service {} is still crash looping {} after its wake (last: {}). The owner has been alerted. Logs: axe service log {}",
                            p.svc.name,
                            human(after),
                            p.status.last_exit.as_deref().unwrap_or("unknown"),
                            p.svc.name
                        ),
                        key: format!("{key}:escalate:{epoch}"),
                        ..Default::default()
                    });
                }
            }
            // Past the grace period: SIGKILL.
            if p.alive() && p.term_at.is_some_and(|t| now.duration_since(t) >= grace) {
                p.signal(libc::SIGKILL);
            }
            // Due: start.
            if p.want && !p.alive() && p.next_start.is_some_and(|t| now >= t) {
                let started = start(
                    &p.svc,
                    self.minter.as_ref(),
                    self.push.as_deref(),
                    &self.log_root,
                    &self.run_roots,
                    self.server_url.as_deref(),
                );
                let Some(started) = started else { continue };
                p.next_start = None;
                p.status.next_start_at = None;
                let first = p.started.is_none();
                match started {
                    Ok((child, log)) => {
                        if !first {
                            p.status.restarts += 1;
                        }
                        p.status.pid = Some(child.id());
                        p.status.state = "running".into();
                        p.status.started_at = Some(wall());
                        p.status.error = None;
                        p.status.log = Some(log.display().to_string());
                        p.child = Some(child);
                        p.started = Some(now);
                    }
                    Err(e) => {
                        axe_core::warn!("axe node: service {key}: start failed: {e:#}");
                        p.status.error = Some(format!("{e:#}"));
                        p.status.failures += 1;
                        p.started = Some(now);
                        p.quick += 1;
                        self_schedule(p, &cfg, now, &mut notices);
                    }
                }
            }
            if p.alive() {
                rotate(&log_path(&self.log_root, &p.svc.name), cfg.log_bytes);
            }
        }
        notices
    }

    /// [`Self::tick`] for a scheduled service: reaps its run, stops it past
    /// its timeout or kills it past the grace period, and starts the run
    /// that is due (or skips it while the last one goes on).
    fn tick_scheduled(&mut self, key: &str, now: Instant, epoch: i64) {
        let grace = Duration::from_secs(self.cfg.stop_grace_seconds);
        let log_bytes = self.cfg.log_bytes;
        let (log_root, run_roots) = (&self.log_root, &self.run_roots);
        let server_url = self.server_url.as_deref();
        let hold = self.hold;
        let (minter, push) = (self.minter.as_ref(), self.push.as_deref());
        let p = self.procs.get_mut(key).expect("key from map");
        let exited = match p.child.as_mut().map(|c| c.try_wait()) {
            Some(Ok(Some(st))) => Some(st),
            Some(Err(e)) => {
                axe_core::warn!("axe node: service {key}: wait failed: {e}");
                None
            }
            _ => None,
        };
        if let Some(st) = exited {
            p.child = None;
            p.status.pid = None;
            let how = match &p.svc.spec.schedule {
                Some(s) if p.timed_out => {
                    format!("timeout after {}s ({})", s.timeout_seconds, exit_text(st))
                }
                _ => exit_text(st),
            };
            note_exit(log_root, &p.svc, &how);
            p.status.last_exit = Some(how);
            let stopped = p.term_at.take().is_some() && !p.timed_out;
            if !stopped {
                // A run that ended by itself or by its timeout.
                p.status.finished_at = Some(crate::bot::ts(epoch));
                if p.timed_out || !st.success() {
                    p.status.failures += 1;
                }
            }
            p.timed_out = false;
            match p.pending.take() {
                Some(next) if p.want => {
                    p.svc = next;
                    p.arm(now, epoch);
                }
                _ if p.want && !stopped => p.status.state = "scheduled".into(),
                _ => p.status.state = "stopped".into(),
            }
            if !p.scheduled() {
                // Now long-running: the general tick runs it.
                return;
            }
        }
        let timeout = p
            .svc
            .spec
            .schedule
            .as_ref()
            .map_or(u64::MAX, |s| s.timeout_seconds);
        // Past its timeout: SIGTERM (SIGKILL after the grace period, below).
        if p.alive()
            && p.term_at.is_none()
            && p.started
                .is_some_and(|s| now.duration_since(s) >= Duration::from_secs(timeout))
        {
            log_line(
                log_root,
                &p.svc,
                &format!("timeout after {timeout}s: SIGTERM"),
            );
            p.signal(libc::SIGTERM);
            p.term_at = Some(now);
            p.timed_out = true;
        }
        if p.alive() && p.term_at.is_some_and(|t| now.duration_since(t) >= grace) {
            p.signal(libc::SIGKILL);
        }
        // Due: run, or skip while the last run goes on. Either way the next
        // run time is the first one after now, so missed ones collapse.
        if let Some(due) = p.next_run.filter(|t| p.want && !hold && epoch >= *t) {
            if p.alive() {
                let what = format!(
                    "skipped the run of {}: the last run is still going",
                    crate::bot::ts(due)
                );
                log_line(log_root, &p.svc, &what);
            } else {
                let started = start(&p.svc, minter, push, log_root, run_roots, server_url);
                let Some(started) = started else { return };
                match started {
                    Ok((child, log)) => {
                        p.status.pid = Some(child.id());
                        p.status.state = "running".into();
                        p.status.started_at = Some(crate::bot::ts(epoch));
                        p.status.error = None;
                        p.status.log = Some(log.display().to_string());
                        p.child = Some(child);
                        p.started = Some(now);
                    }
                    Err(e) => {
                        axe_core::warn!("axe node: service {key}: start failed: {e:#}");
                        p.status.error = Some(format!("{e:#}"));
                        p.status.failures += 1;
                        p.status.started_at = Some(crate::bot::ts(epoch));
                        p.status.finished_at = Some(crate::bot::ts(epoch));
                        p.status.last_exit = None;
                    }
                }
            }
            p.plan(epoch);
        }
        if p.alive() {
            rotate(&log_path(log_root, &p.svc.name), log_bytes);
        }
    }

    /// Sends SIGTERM to every long-running service (none restarts after
    /// it until the declarations start it again); scheduled services keep
    /// their schedule (a drain holds their runs, `hold_runs`).
    /// A finished service ([`Proc::finished`]) is left as it is, so the
    /// drain lifted does not run it again.
    pub fn terminate_long_running(&mut self, now: Instant) {
        for p in self
            .procs
            .values_mut()
            .filter(|p| !p.scheduled() && !p.finished())
        {
            p.want = false;
            p.pending = None;
            p.terminate(now);
        }
    }

    /// Sends SIGTERM to every service (none restarts after it). A finished
    /// service keeps its state `exited` ([`Proc::finished`]), which the node
    /// reports as it stops.
    pub fn terminate_all(&mut self, now: Instant) {
        for p in self.procs.values_mut() {
            p.want = false;
            p.pending = None;
            if !p.finished() {
                p.terminate(now);
            }
        }
    }

    /// Stops every service: SIGTERM, then SIGKILL to those still running
    /// after the grace period. Returns once none is left.
    pub fn stop_all(&mut self) {
        let start = Instant::now();
        self.terminate_all(start);
        loop {
            self.tick(Instant::now());
            if self.alive() == 0 {
                return;
            }
            // After SIGKILL the group is gone within moments; never hang on it.
            let limit = Duration::from_secs(self.cfg.stop_grace_seconds) + Duration::from_secs(5);
            if start.elapsed() >= limit {
                for p in self.procs.values_mut() {
                    if let Some(mut c) = p.child.take() {
                        let _ = c.wait();
                    }
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// SIGKILL to every service, without waiting for anything else (`Drop`).
    pub fn kill_all(&mut self) {
        for p in self.procs.values_mut() {
            p.signal(libc::SIGKILL);
            if let Some(mut c) = p.child.take() {
                let _ = c.wait();
            }
        }
    }
}

/// After an unexpected exit or a failed start: waits with backoff, and starts
/// a crash loop when the quick crashes reach the threshold.
fn self_schedule(p: &mut Proc, cfg: &Cfg, now: Instant, notices: &mut Vec<Notice>) {
    let doublings = p.quick.saturating_sub(1).min(20);
    let delay = Duration::from_secs(
        cfg.restart_delay_seconds
            .saturating_mul(1u64 << doublings)
            .min(cfg.restart_max_seconds),
    );
    p.next_start = Some(now + delay);
    p.status.state = "backoff".into();
    p.status.next_start_at = Some(wall_in(delay));
    if p.quick >= cfg.crash_loop_restarts && p.crash_loop.is_none() {
        let epoch = crate::remote::epoch();
        p.crash_loop = Some((now, epoch));
        p.status.crash_loop_since = Some(wall());
        let why = p
            .status
            .error
            .clone()
            .or_else(|| p.status.last_exit.clone())
            .unwrap_or_else(|| "unknown".into());
        notices.push(Notice {
            bot: p.svc.bot.clone(),
            kind: "crash_loop".into(),
            services: vec![p.svc.name.clone()],
            text: format!(
                "Service {name} is crash looping: {n} quick crashes in a row (last: {why}). The node keeps restarting it with backoff (next in {delay}). Read `axe service log {name}`, then fix it or `axe service stop {name}`. If it still crash loops in {esc}, the owner is alerted.",
                name = p.svc.name,
                n = p.quick,
                delay = human(delay),
                esc = human(Duration::from_secs(cfg.escalate_after_seconds)),
            ),
            key: format!("{}:crash:{epoch}", p.svc.key()),
            ..Default::default()
        });
    }
}

/// Appends a line saying how the process ended to its log.
fn note_exit(log_root: &Path, svc: &Service, how: &str) {
    log_line(log_root, svc, how);
}

/// Appends `--- axe: <now> <what> ---` to the service's log, if it has one.
fn log_line(log_root: &Path, svc: &Service, what: &str) {
    let path = log_path(log_root, &svc.name);
    if let Ok(mut f) = OpenOptions::new().append(true).open(path) {
        let _ = writeln!(f, "--- axe: {} {what} ---", wall());
    }
}

/// Past `max` bytes: the log moves to `<name>.log.1` (replacing it) and the
/// live file starts empty. Services write with O_APPEND, so they go on
/// writing at the new end.
fn rotate(path: &Path, max: u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.len() <= max {
        return;
    }
    let old = path.with_extension("log.1");
    if std::fs::copy(path, &old).is_ok() {
        if let Ok(f) = OpenOptions::new().write(true).open(path) {
            let _ = f.set_len(0);
        }
    }
}

/// The folder a service runs in by default: its bot's run folder. A
/// service no bot owns (declared before task 3390) has none: it does not
/// start until it is given a bot.
pub fn default_dir(run_roots: &RunRoots, svc: &Service) -> Result<PathBuf> {
    if svc.bot.is_empty() {
        bail!(
            "service {} has no owning bot: give it one with `axe service set {} --owner bot:<name> --command ...`",
            svc.name,
            svc.name
        );
    }
    Ok(run_roots.dir(&format!("bot-{}", svc.home)))
}

/// The API token `svc` starts with: none unless it opted in
/// ([`crate::service::NewService::api_token`]). Fails closed: an opted-in
/// service whose token cannot be minted does not start (and never gets the
/// node's own token).
fn service_token(minter: Option<&Minter>, svc: &Service) -> Result<Option<String>> {
    if !svc.spec.api_token {
        return Ok(None);
    }
    let mint = minter.context("this node cannot mint service API tokens")?;
    mint(&svc.name, svc.fence)
        .map(Some)
        .context("mint the service's API token")
}

/// Starts `svc` ([`spawn`]) with its token. `None`: the server was silent for
/// the self-fence time, and another node may run it ([`Push::keeps`]);
/// the loop forgets it on its next tick. Looked at last: the services before
/// it and its own token may each have waited for the server.
fn start(
    svc: &Service,
    minter: Option<&Minter>,
    push: Option<&Push>,
    log_root: &Path,
    run_roots: &RunRoots,
    server_url: Option<&str>,
) -> Option<Result<(Child, PathBuf)>> {
    let token = service_token(minter, svc);
    let (key, fenced) = (svc.key(), svc.fence.is_some());
    if let Some(push) = push {
        // Its last process is gone: a fence is not for that one any more.
        push.live.lock().unwrap().remove(&key);
    }
    if push.is_some_and(|p| p.lapsed() && !p.keeps(&key, fenced)) {
        return None;
    }
    let started = token.and_then(|t| spawn(svc, log_root, run_roots, server_url, t.as_deref()));
    if let (Some(push), Ok((child, _))) = (push, &started) {
        // At once: the rest of this tick may wait past the self-fence time.
        let group = child.id();
        push.live
            .lock()
            .unwrap()
            .insert(key, Live { group, fenced });
        push.listed();
    }
    Some(started)
}

/// Starts `svc`: `sh -c <command>` in its cwd (default: [`default_dir`],
/// created if missing), in its own process group, with its bot's variables
/// and sealed env values and its own env, output appended
/// to its log. The process gets SIGTERM if the node dies without stopping
/// it.
fn spawn(
    svc: &Service,
    log_root: &Path,
    run_roots: &RunRoots,
    server_url: Option<&str>,
    token: Option<&str>,
) -> Result<(Child, PathBuf)> {
    crate::db::validate_name("service", &svc.name)?;
    let home = default_dir(run_roots, svc)?;
    let cwd = match &svc.spec.cwd {
        Some(c) if Path::new(c).is_absolute() => PathBuf::from(c),
        Some(c) => home.join(c),
        None => {
            std::fs::create_dir_all(&home).with_context(|| format!("create {}", home.display()))?;
            home.clone()
        }
    };
    if !cwd.is_dir() {
        bail!("cwd {} is not a directory", cwd.display());
    }
    let log = log_path(log_root, &svc.name);
    if let Some(dir) = log.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log)
        .with_context(|| format!("open {}", log.display()))?;
    writeln!(file, "--- axe: {} start: {} ---", wall(), svc.spec.command)?;
    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(&svc.spec.command)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(file.try_clone()?)
        .stderr(file)
        .process_group(0);
    for k in ENV_REMOVE {
        cmd.env_remove(k);
    }
    super::strip_node_token(&mut cmd);
    cmd.env("AXE_SERVICE", &svc.name);
    cmd.env("AXE_BOT", &svc.bot)
        .env("AXE_ACTOR", format!("bot:{}", svc.bot));
    if let Some(url) = server_url {
        cmd.env("AXE_SERVER", url);
    }
    let secrets = crate::sealed::secrets_dir(
        run_roots,
        &crate::sealed::Target::Bot {
            bot: svc.home.clone(),
        },
    );
    if let Some(secrets) = secrets {
        for (k, v) in crate::sealed::launch_env(&secrets) {
            cmd.env(k, v);
        }
        cmd.env("AXE_SECRETS_DIR", secrets);
    }
    cmd.envs(&svc.spec.env);
    if let Some(url) = &svc.tunnel_url {
        cmd.env("AXE_TUNNEL_URL", url);
    }
    // Its own API token, scoped to its owner bot, only when it opted in.
    if let Some(token) = token {
        cmd.env("AXE_TOKEN", token);
    }
    #[cfg(target_os = "linux")]
    unsafe {
        cmd.pre_exec(|| {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let program = match svc.spec.schedule {
        Some(_) => Program::ScheduledService,
        None => Program::Service,
    };
    let child = cmd
        .spawn_as(program)
        .with_context(|| format!("spawn service {}", svc.key()))?;
    Ok((child, log))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::NewService;

    fn cfg() -> Cfg {
        Cfg {
            stop_grace_seconds: 10,
            restart_delay_seconds: 1,
            restart_max_seconds: 4,
            stable_seconds: 60,
            crash_loop_restarts: 3,
            escalate_after_seconds: 300,
            ..Cfg::default()
        }
    }

    fn svc(name: &str, command: &str, restart: &str) -> Service {
        Service {
            node: None,
            fence: None,
            waiting: None,
            may_still_run: None,
            bot: "b".into(),
            home: "b".into(),
            owner: None,
            name: name.into(),
            spec: NewService {
                command: command.into(),
                cwd: None,
                env: BTreeMap::from([("GREETING".to_string(), "hi".to_string())]),
                restart: restart.into(),
                schedule: None,
                tunnel: None,
                api_token: false,
                tunnel_public: false,
            },
            enabled: true,
            status: Status::default(),
            created_at: String::new(),
            updated_at: String::new(),
            tunnel_id: None,
            tunnel_url: None,
            labels: Vec::new(),
        }
    }

    struct Rig {
        dir: tempfile::TempDir,
        sup: Supervisor,
        t0: Instant,
    }

    impl Rig {
        fn new(cfg: Cfg) -> Rig {
            let dir = tempfile::tempdir().unwrap();
            let sup = Supervisor::new(
                cfg,
                dir.path().join("logs"),
                dir.path().join("runs"),
                Some("http://axe.test".into()),
            );
            Rig {
                dir,
                sup,
                t0: Instant::now(),
            }
        }
        fn at(&self, secs: f64) -> Instant {
            self.t0 + Duration::from_secs_f64(secs)
        }
        fn state(&self, key: &str) -> Status {
            self.sup.statuses()[key].clone()
        }
        /// Ticks at fake time `secs` until `f` holds (the process is real).
        fn until(&mut self, secs: f64, mut f: impl FnMut(&Status) -> bool) -> Vec<Notice> {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut notices = Vec::new();
            loop {
                notices.extend(self.sup.tick(self.at(secs)));
                if f(&self.state("s")) {
                    return notices;
                }
                assert!(Instant::now() < deadline, "{:?}", self.state("s"));
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        fn log(&self) -> String {
            std::fs::read_to_string(log_path(&self.dir.path().join("logs"), "s"))
                .unwrap_or_default()
        }
    }

    #[test]
    fn a_live_service_uses_its_bot_folder_and_the_one_its_cwd_is_in() {
        let mut r = Rig::new(cfg());
        let of = |r: &Rig, home: &str| r.dir.path().join(format!("runs/bot-{home}"));
        std::fs::create_dir_all(of(&r, "other").join("app")).unwrap();
        let mut s = svc("s", "sleep 30", "always");
        s.spec.cwd = Some(of(&r, "other").join("app").display().to_string());
        assert_eq!(r.sup.using("b", &of(&r, "b")), None);
        r.sup.apply(std::slice::from_ref(&s), r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        assert_eq!(r.sup.using("b", &of(&r, "b")), Some("s"));
        assert_eq!(r.sup.using("other", &of(&r, "other")), Some("s"));
        assert_eq!(r.sup.using("third", &of(&r, "third")), None);
        r.sup.stop_all();
        assert_eq!(r.sup.using("b", &of(&r, "b")), None);
    }

    #[test]
    fn starts_with_the_bot_env_in_the_bot_run_folder_and_logs_output() {
        let mut r = Rig::new(cfg());
        let s = svc(
            "s",
            "echo \"$GREETING $AXE_BOT $AXE_SERVICE $AXE_SERVER $PWD\"; sleep 30",
            "always",
        );
        r.sup.apply(&[s], r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        let st = r.state("s");
        assert!(st.pid.is_some() && st.started_at.is_some() && st.restarts == 0);
        let runs = r.dir.path().join("runs").join("bot-b");
        let want = format!("hi b s http://axe.test {}", runs.display());
        let deadline = Instant::now() + Duration::from_secs(5);
        while !r.log().contains(&want) {
            assert!(Instant::now() < deadline, "{}", r.log());
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(r.sup.alive_by_bot()["b"], ["s"]);
        r.sup.kill_all();
    }

    #[test]
    fn a_service_no_bot_owns_does_not_start_and_says_how_to_fix_it() {
        let mut r = Rig::new(cfg());
        let mut s = svc("s", "echo started; sleep 30", "always");
        (s.bot, s.home, s.owner) = (String::new(), String::new(), Some("human".into()));
        r.sup.apply(&[s.clone()], r.at(0.0));
        r.until(0.0, |s| s.error.is_some());
        let st = r.state("s");
        assert_ne!(st.state, "running");
        assert!(
            st.error.as_deref().unwrap().contains(
                "service s has no owning bot: give it one with `axe service set s --owner bot:<name>"
            ),
            "{st:?}"
        );
        assert!(!r.log().contains("started"));
        assert!(!r.dir.path().join("runs").join("service-s").exists());
        assert!(default_dir(&PathBuf::from("/r").into(), &s).is_err());
        s.bot = "b".into();
        s.home = "b".into();
        assert_eq!(
            default_dir(&PathBuf::from("/r").into(), &s).unwrap(),
            Path::new("/r/bot-b")
        );
        r.sup.kill_all();
    }

    #[test]
    fn a_relative_cwd_is_under_the_service_folder_and_an_absolute_one_wins() {
        let mut r = Rig::new(cfg());
        let dir = r.dir.path().join("runs").join("bot-b").join("sub");
        std::fs::create_dir_all(&dir).unwrap();
        let mut s = svc("s", "echo \"at $PWD\"; sleep 30", "always");
        s.spec.cwd = Some("sub".into());
        r.sup.apply(&[s.clone()], r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        let want = format!("at {}", dir.display());
        let deadline = Instant::now() + Duration::from_secs(5);
        while !r.log().contains(&want) {
            assert!(Instant::now() < deadline, "{}", r.log());
            std::thread::sleep(Duration::from_millis(20));
        }
        r.sup.kill_all();
        let abs = tempfile::tempdir().unwrap();
        let mut r = Rig::new(cfg());
        s.spec.cwd = Some(abs.path().to_str().unwrap().into());
        r.sup.apply(&[s], r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        let want = format!("at {}", abs.path().display());
        let deadline = Instant::now() + Duration::from_secs(5);
        while !r.log().contains(&want) {
            assert!(Instant::now() < deadline, "{}", r.log());
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!r.dir.path().join("runs").join("bot-b").exists());
        r.sup.kill_all();
    }

    #[test]
    fn a_service_tunnel_address_is_in_axe_tunnel_url_on_every_start() {
        let mut r = Rig::new(cfg());
        let mut s = svc("s", "echo \"url=$AXE_TUNNEL_URL\"; exit 1", "on-failure");
        s.spec.tunnel = Some(5173);
        s.tunnel_id = Some("abc123".into());
        s.tunnel_url = Some("http://t-abc123.axe.lan/".into());
        r.sup.apply(std::slice::from_ref(&s), r.at(0.0));
        r.until(0.0, |s| s.state == "backoff");
        r.until(1.1, |s| s.restarts >= 1 && s.state == "backoff");
        let want = "url=http://t-abc123.axe.lan/\n";
        assert_eq!(r.log().matches(want).count(), 2, "{}", r.log());
        // Its address changing (tunnels turned on or off) restarts it.
        s.tunnel_url = None;
        r.sup.apply(std::slice::from_ref(&s), r.at(1.2));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !r.log().contains("url=\n") {
            r.sup.tick(r.at(5.0));
            assert!(Instant::now() < deadline, "{}", r.log());
            std::thread::sleep(Duration::from_millis(20));
        }
        r.sup.kill_all();
    }

    #[test]
    fn a_service_that_honours_sigterm_stops_at_once() {
        let mut r = Rig::new(cfg());
        let cmd = "trap 'echo bye; exit 0' TERM; while :; do sleep 0.05; done";
        r.sup.apply(&[svc("s", cmd, "always")], r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        std::thread::sleep(Duration::from_millis(100));
        let start = Instant::now();
        r.sup.stop_all();
        assert!(start.elapsed() < Duration::from_secs(5));
        assert_eq!(r.state("s").state, "stopped");
        assert_eq!(r.state("s").last_exit.as_deref(), Some("exit 0"));
        assert!(r.log().contains("bye"));
    }

    #[test]
    fn a_missing_cwd_is_a_start_failure_with_backoff() {
        let mut c = cfg();
        c.crash_loop_restarts = 2;
        let mut r = Rig::new(c);
        let mut s = svc("s", "true", "always");
        s.spec.cwd = Some("/nonexistent/axe-test".into());
        r.sup.apply(&[s], r.at(0.0));
        let n = r.sup.tick(r.at(0.0));
        assert!(n.is_empty());
        let st = r.state("s");
        assert_eq!(st.state, "backoff");
        assert!(st.error.unwrap().contains("not a directory"));
        let n = r.sup.tick(r.at(1.0));
        assert_eq!(n.len(), 1);
        assert!(n[0].text.contains("not a directory"), "{}", n[0].text);
    }

    /// What `axe service log` shows of a run by the clock.
    #[test]
    fn the_log_says_which_run_was_skipped_and_how_one_ended() {
        let begin = 1_800_000_030;
        let mut r = Rig::new(cfg());
        r.sup = r.sup.with_clock(r.t0, begin);
        let mut s = svc("s", "echo run-$AXE_SERVICE; sleep 30", "never");
        s.spec.schedule = Some(crate::service::Schedule {
            cron: "* * * * *".into(),
            timezone: "UTC".into(),
            timeout_seconds: 70,
            catch_up: false,
        });
        r.sup.apply(&[s], r.at(0.0));
        r.sup.tick(r.at(30.0));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !r.log().contains("run-s\n") {
            assert!(Instant::now() < deadline, "never wrote output: {}", r.log());
            std::thread::sleep(Duration::from_millis(10));
        }
        r.sup.tick(r.at(90.0));
        r.until(100.0, |s| s.state == "scheduled");
        let how = "timeout after 70s (signal 15)";
        assert_eq!(r.state("s").last_exit.as_deref(), Some(how));
        let skipped = format!("skipped the run of {}", crate::bot::ts(begin + 90));
        let log = r.log();
        for line in [
            &skipped,
            "timeout after 70s: SIGTERM",
            &format!("{how} ---"),
        ] {
            assert!(log.contains(line), "{line}: {log}");
        }
        assert!(log.contains("run-s\n"), "{log}");
    }

    #[test]
    fn logs_rotate_past_the_cap_and_tail_reads_across_files() {
        let mut c = cfg();
        c.log_bytes = 4096;
        let mut r = Rig::new(c);
        let cmd = "i=0; while [ $i -lt 1000 ]; do echo line-$i; i=$((i+1)); done; sleep 30";
        r.sup.apply(&[svc("s", cmd, "always")], r.at(0.0));
        r.until(0.0, |s| s.state == "running");
        let logs = r.dir.path().join("logs");
        let path = log_path(&logs, "s");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !std::fs::read_to_string(&path).unwrap().contains("line-999")
            && !path.with_extension("log.1").exists()
        {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(200));
        r.sup.tick(r.at(1.0));
        assert!(path.with_extension("log.1").exists());
        assert!(std::fs::metadata(&path).unwrap().len() <= 4096);
        let t = tail(&logs, "s", 5).unwrap();
        assert_eq!(t.lines().count(), 5, "{t}");
        assert!(t.ends_with("line-999"), "{t}");
        assert!(tail(&logs, "../x", 5).is_err());
        assert!(tail(&logs, "none", 5).is_err());
        r.sup.kill_all();
    }

    #[test]
    fn an_exited_service_reruns_when_updated_after_start_and_not_when_unchanged() {
        let mut r = Rig::new(cfg());
        let mut s = svc("s", "echo ran", "never");
        s.updated_at = "2024-06-01T00:00:00Z".into();
        r.sup.apply(std::slice::from_ref(&s), r.at(0.0));
        r.until(0.0, |st| st.state == "exited");
        assert_eq!(r.log().matches("ran\n").count(), 1, "{}", r.log());

        // Re-declaring the identical definition (unchanged updated_at) does not rerun it.
        r.sup.apply(std::slice::from_ref(&s), r.at(1.0));
        r.sup.tick(r.at(1.0));
        assert_eq!(r.state("s").state, "exited");
        assert_eq!(r.log().matches("ran\n").count(), 1, "{}", r.log());

        // Stop then start before the node reads bumps updated_at past started_at: reruns once.
        std::thread::sleep(Duration::from_millis(2));
        s.updated_at = wall();
        std::thread::sleep(Duration::from_millis(2));
        r.sup.apply(std::slice::from_ref(&s), r.at(2.0));
        assert_eq!(r.state("s").state, "starting");
        r.until(2.0, |st| st.state == "exited");
        assert_eq!(r.log().matches("ran\n").count(), 2, "{}", r.log());

        // Re-applying that same declaration after the second run stays exited.
        r.sup.apply(std::slice::from_ref(&s), r.at(3.0));
        r.sup.tick(r.at(3.0));
        assert_eq!(r.state("s").state, "exited");
        assert_eq!(r.log().matches("ran\n").count(), 2, "{}", r.log());

        // After a node restart, stored exited stays exited when updated_at <= started_at...
        let mut after_restart = Rig::new(cfg());
        let mut stayed = svc("s", "echo ran", "never");
        stayed.updated_at = "2024-06-01T00:00:00Z".into();
        stayed.status.state = "exited".into();
        stayed.status.started_at = Some("2025-01-01T00:00:00Z".into());
        after_restart
            .sup
            .apply(std::slice::from_ref(&stayed), after_restart.at(0.0));
        after_restart.sup.tick(after_restart.at(0.0));
        assert_eq!(after_restart.state("s").state, "exited");
        assert_eq!(after_restart.log().matches("ran\n").count(), 0);

        // ...and runs again when updated_at > started_at.
        let mut rearmed = Rig::new(cfg());
        let mut changed = stayed;
        changed.updated_at = "2025-01-02T00:00:00Z".into();
        rearmed
            .sup
            .apply(std::slice::from_ref(&changed), rearmed.at(0.0));
        assert_eq!(rearmed.state("s").state, "starting");
        rearmed.until(0.0, |st| st.state == "exited");
        assert_eq!(rearmed.log().matches("ran\n").count(), 1);

        // Re-declaring an unchanged running service never restarts it.
        let mut live = Rig::new(cfg());
        let mut running = svc("s", "sleep 30", "always");
        running.updated_at = "2024-06-01T00:00:00Z".into();
        live.sup.apply(std::slice::from_ref(&running), live.at(0.0));
        live.until(0.0, |st| st.state == "running");
        let pid = live.state("s").pid;
        live.sup.apply(std::slice::from_ref(&running), live.at(1.0));
        live.sup.tick(live.at(1.0));
        assert_eq!(live.state("s").state, "running");
        assert_eq!(live.state("s").pid, pid);
        assert_eq!(live.state("s").restarts, 0);
        live.sup.kill_all();
    }
}
