//! The node's self-upgrade (store doc
//! harvis/docs/decisions/axe-node-server-skew.md, 1.4): the node never
//! exits on version skew. Below the server's `min_protocol` it pauses claims
//! and new bot runs and keeps what it runs; with `[node] auto_upgrade` set
//! it replaces itself with the server's build.
//!
//! `breaking` upgrades when the server needs a newer protocol level (a 426
//! or a `min_protocol` above [`PROTOCOL`]); `match` whenever the server's
//! build differs from the node's, down as well as up. The node learns the
//! server's build on every `register` (a server deploy drops the control
//! socket, so that is within seconds) and from `GET /api/version` every
//! [`POLL`] (every [`PAUSED_POLL`] while paused).
//!
//! An upgrade: fetch the build the server names (`build.artifact`: the
//! GitHub release `v<tag>` with `axe upgrade`'s release code, or the image
//! `ghcr.io/popodidi/axe:sha-<commit>` of a `main` commit) and verify it, in the background while the node keeps working
//! (a failed fetch never interrupts a run); then pause and drain (the
//! rollout drain, aborting unprotected task runs at `drain_abort_seconds`
//! only with `upgrade_abort_unprotected`); swap the binary, keeping the old
//! one as `<exe>.previous`; and re-exec in place. The new process's start
//! check is its `register`: until then a failure restores `<exe>.previous`
//! and re-execs it, which reports the failure (an owner alert from the
//! server) and does not try that build again. Each step is reported with
//! `POST /api/dispatcher/upgrade`.
//!
//! A binary inside an app bundle ([`desktop_managed`], Axe Desktop's
//! `Contents/Resources/bin/axe`) never replaces itself: the app updates it,
//! and a swap would break the bundle and its signature. Such a node only
//! pauses on skew, and [`swap`] refuses it.
use crate::bot::ServerInfo;
use crate::config::AutoUpgrade;
use crate::version::{Build, PROTOCOL};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How often the node asks the server for its build (a backstop to
/// `register`).
pub const POLL: Duration = Duration::from_secs(600);
/// The same while paused below `min_protocol`, so a server rollback
/// resumes it soon; also how often it logs why it is paused.
pub const PAUSED_POLL: Duration = Duration::from_secs(60);
/// How long after a first failed fetch the node tries again: a server
/// deployed right after its build's image may name a release published
/// seconds later. A first failure is not reported (no owner alert).
pub const FIRST_RETRY: Duration = Duration::from_secs(60);
/// After that, how long between fetches of the same release.
pub const FETCH_RETRY: Duration = Duration::from_secs(600);

/// The environment variable a re-exec'd node finds its hand-off in.
pub const HANDOFF_ENV: &str = "AXE_NODE_UPGRADE";

/// Downloads and verifies the build named by an artifact (`v<tag>`,
/// `sha-<commit>`) and returns the path of its unpacked `axe`, beside the
/// running binary. `axe`'s `upgrade::stage`.
pub type Fetch = Arc<dyn Fn(&str) -> Result<PathBuf> + Send + Sync>;

/// What the node does about the server's build and levels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Work as usual.
    Run,
    /// Below `min_protocol` with nothing to upgrade to: claim nothing, keep
    /// what runs, wait.
    Wait { min_protocol: u32 },
    /// Replace this binary with the server's build, the release `artifact`.
    Upgrade { artifact: String, below_min: bool },
}

/// The decision for `mode`, this node's build `own` and what the server said
/// about itself (`build`, `min_protocol`). A server that names no build
/// (before protocol 1) is never followed.
pub fn decide(mode: AutoUpgrade, own: &Build, server: &ServerInfo) -> Decision {
    let below_min = PROTOCOL < server.min_protocol;
    let target = server.build.as_ref();
    let upgrade = |b: &Build| Decision::Upgrade {
        artifact: b.artifact.clone(),
        below_min,
    };
    match (mode, target) {
        (AutoUpgrade::Match, Some(b)) if !crate::version::same_build(own, b) => upgrade(b),
        (AutoUpgrade::Breaking, Some(b)) if below_min && !crate::version::same_build(own, b) => {
            upgrade(b)
        }
        _ if below_min => Decision::Wait {
            min_protocol: server.min_protocol,
        },
        _ => Decision::Run,
    }
}

/// What one process hands the next across a re-exec ([`HANDOFF_ENV`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum Handoff {
    /// The new build starting: its start check is still to pass. `exe`:
    /// the binary that was swapped (where `.previous` sits).
    Started {
        from: String,
        to: String,
        #[serde(default)]
        exe: Option<PathBuf>,
    },
    /// The old build again, after the new one failed to start or the swap
    /// failed: report it and do not try `to` again.
    Failed {
        from: String,
        to: String,
        error: String,
    },
}

impl Handoff {
    /// Reads and clears [`HANDOFF_ENV`]; call before any thread starts.
    pub fn take_env() -> Option<Handoff> {
        let v = std::env::var(HANDOFF_ENV).ok()?;
        std::env::remove_var(HANDOFF_ENV);
        serde_json::from_str(&v).ok()
    }
}

/// What a node or `axe upgrade` says for a binary inside an app bundle.
pub const DESKTOP_MANAGED: &str =
    "axe is managed by Axe Desktop; update via Axe Desktop \u{2192} Check for Updates";

/// Whether `exe` (canonical) is a binary an app bundle ships, under
/// `<name>.app/Contents/Resources/` (Axe Desktop's `Contents/Resources/bin/axe`):
/// replacing it would break the bundle and its signature, and the app
/// updates it. A symlink into the bundle canonicalizes there too.
pub fn desktop_managed(exe: &Path) -> bool {
    let parts: Vec<_> = exe.components().map(|c| c.as_os_str()).collect();
    parts.windows(3).any(|w| {
        Path::new(w[0])
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("app"))
            && w[1] == "Contents"
            && w[2] == "Resources"
    })
}

/// [`desktop_managed`] for a path that may not be canonical yet.
fn in_app_bundle(exe: &Path) -> bool {
    desktop_managed(exe) || exe.canonicalize().is_ok_and(|c| desktop_managed(&c))
}

/// `<exe>.previous`: the binary an upgrade replaced.
pub fn previous(exe: &Path) -> PathBuf {
    let mut name = exe.file_name().unwrap_or_default().to_os_string();
    name.push(".previous");
    exe.with_file_name(name)
}

/// Moves `staged` over `exe`, keeping the old binary as `<exe>.previous`.
/// `exe` is never missing: the old one is linked (or copied) aside first,
/// then the rename replaces it in one step. Refuses a binary inside an app
/// bundle ([`desktop_managed`]).
pub fn swap(exe: &Path, staged: &Path) -> Result<()> {
    if in_app_bundle(exe) {
        bail!("{DESKTOP_MANAGED}");
    }
    let prev = previous(exe);
    let _ = std::fs::remove_file(&prev);
    if std::fs::hard_link(exe, &prev).is_err() {
        std::fs::copy(exe, &prev)
            .with_context(|| format!("keep {} as {}", exe.display(), prev.display()))?;
    }
    std::fs::rename(staged, exe)
        .with_context(|| format!("move {} over {}", staged.display(), exe.display()))?;
    if let Some(dir) = staged.parent().filter(|d| is_stage_dir(d)) {
        let _ = std::fs::remove_dir_all(dir);
    }
    Ok(())
}

/// Puts `<exe>.previous` back over `exe`.
pub fn restore(exe: &Path) -> Result<()> {
    let prev = previous(exe);
    if !prev.is_file() {
        bail!("no {} to restore", prev.display());
    }
    std::fs::rename(&prev, exe)
        .with_context(|| format!("restore {} from {}", exe.display(), prev.display()))
}

/// The staging folders `upgrade::stage` makes beside the binary.
pub fn is_stage_dir(dir: &Path) -> bool {
    dir.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with(".axe-upgrade-"))
}

/// Replaces this process with `exe`, same arguments, and `handoff` in its
/// environment. Returns only on failure.
pub fn exec(exe: &Path, handoff: &Handoff) -> anyhow::Error {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args_os().skip(1)).env(
        HANDOFF_ENV,
        serde_json::to_string(handoff).expect("handoff serializes"),
    );
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let e = cmd.exec();
        anyhow::Error::new(e).context(format!("exec {}", exe.display()))
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
        anyhow::anyhow!("re-exec is not supported on this platform")
    }
}

/// The start check of a re-exec'd node: `r` is its start (config, journal,
/// `register`). On failure after an upgrade it restores `<exe>.previous` and
/// execs it with [`Handoff::Failed`]; it returns only if that fails too.
pub fn check_start<T>(exe: Option<&Path>, handoff: Option<&Handoff>, r: Result<T>) -> Result<T> {
    let (
        Err(e),
        Some(exe),
        Some(Handoff::Started {
            from,
            to,
            exe: swapped,
        }),
    ) = (&r, exe, handoff)
    else {
        return r;
    };
    let exe = swapped.as_deref().unwrap_or(exe);
    let error = format!("{e:#}");
    axe_core::warn!(
        "axe node: upgrade {from} -> {to}: start check failed ({error}); restoring {from}"
    );
    if let Err(re) = restore(exe) {
        return Err(re.context(format!("start check failed: {error}")));
    }
    let failed = Handoff::Failed {
        from: from.clone(),
        to: to.clone(),
        error: format!("start check: {error}"),
    };
    Err(exec(exe, &failed).context(format!("start check failed: {error}")))
}

/// A fetch in the background.
struct Fetching {
    to: String,
    rx: mpsc::Receiver<Result<PathBuf>>,
}

/// What [`Upgrader::tick`] tells the node loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// Work as usual.
    Run,
    /// Claim nothing and start no bot run; the reason is the admission
    /// report's.
    Pause(String),
    /// Drain for the upgrade (admission reason `upgrade: <from> -> <to>`).
    Drain(String),
}

/// A self-upgrade step for the server (`POST /api/dispatcher/upgrade`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Report {
    pub state: &'static str,
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The node loop's self-upgrade state.
pub struct Upgrader {
    pub mode: AutoUpgrade,
    pub abort_unprotected: bool,
    /// The running binary (`None`: re-exec is off, as in `axe mono`).
    exe: Option<PathBuf>,
    fetch: Option<Fetch>,
    own: Build,
    fetching: Option<Fetching>,
    /// A verified binary ready to swap in, and the release it is.
    staged: Option<(String, PathBuf)>,
    /// Releases not to fetch again before the time (`None`: not again).
    skip: BTreeMap<String, Option<Instant>>,
    /// Failed fetches in a row, per release.
    fails: BTreeMap<String, u32>,
    /// The drain for `staged` was reported.
    reported_upgrading: Option<String>,
    /// Reports not yet accepted by the server.
    pub reports: Vec<Report>,
    next_poll: Instant,
    /// When the pause reason was last logged.
    logged: Option<(String, Instant)>,
}

impl Upgrader {
    pub fn new(mode: AutoUpgrade, abort_unprotected: bool) -> Self {
        Upgrader {
            mode,
            abort_unprotected,
            exe: None,
            fetch: None,
            own: crate::version::build(),
            fetching: None,
            staged: None,
            skip: BTreeMap::new(),
            fails: BTreeMap::new(),
            reported_upgrading: None,
            reports: Vec::new(),
            next_poll: Instant::now() + POLL,
            logged: None,
        }
    }

    /// Lets it replace `exe` with what `fetch` returns; not a binary inside
    /// an app bundle, which only pauses on skew (the app updates it).
    pub fn with_exec(mut self, exe: PathBuf, fetch: Fetch) -> Self {
        if in_app_bundle(&exe) {
            axe_core::info!(
                "axe node: auto_upgrade is off for {}: {DESKTOP_MANAGED}",
                exe.display()
            );
            return self;
        }
        self.exe = Some(exe);
        self.fetch = Some(fetch);
        self
    }

    /// What the previous process handed over: a failed upgrade to report and
    /// not repeat, or a start that passed its check (reported `done`).
    pub fn handed(&mut self, h: &Handoff) {
        match h {
            Handoff::Failed { from, to, error } => {
                axe_core::warn!("axe node: upgrade {from} -> {to} failed: {error}; running {from}, not trying {to} again");
                self.skip.insert(to.clone(), None);
                self.reports.push(Report {
                    state: "failed",
                    from: from.clone(),
                    to: to.clone(),
                    error: Some(error.clone()),
                });
            }
            Handoff::Started { from, to, .. } => {
                axe_core::info!("axe node: upgraded {from} -> {to}");
                // A release whose binary says it is another build would
                // otherwise be fetched again and again.
                if self.own.artifact != *to {
                    axe_core::warn!(
                        "axe node: {to} runs as build {}; not upgrading to {to} again",
                        self.own.artifact
                    );
                    self.skip.insert(to.clone(), None);
                }
                self.reports.push(Report {
                    state: "done",
                    from: from.clone(),
                    to: to.clone(),
                    error: None,
                });
            }
        }
    }

    /// Whether the server should be asked for its build now; resets the
    /// timer (`paused`: the short one).
    pub fn poll_due(&mut self, now: Instant, paused: bool) -> bool {
        if now < self.next_poll {
            return false;
        }
        self.next_poll = now + if paused { PAUSED_POLL } else { POLL };
        true
    }

    /// Asks for a poll on the next tick (after a 426).
    pub fn poll_soon(&mut self) {
        self.next_poll = Instant::now();
    }

    /// One tick against what the server said last.
    pub fn tick(&mut self, server: &ServerInfo, now: Instant) -> Step {
        let decision = decide(self.mode, &self.own, server);
        let step = self.step(decision, server.min_protocol, now);
        if let Step::Pause(why) = &step {
            let due = self
                .logged
                .as_ref()
                .is_none_or(|(w, at)| w != why || now.duration_since(*at) >= PAUSED_POLL);
            if due {
                axe_core::warn!("axe node: claims paused: {why}");
                self.logged = Some((why.clone(), now));
            }
        } else if self.logged.take().is_some() && step == Step::Run {
            axe_core::info!("axe node: claims resumed");
        }
        step
    }

    fn step(&mut self, decision: Decision, min: u32, now: Instant) -> Step {
        let (to, below_min) = match decision {
            Decision::Run => {
                self.drop_staged();
                return Step::Run;
            }
            Decision::Wait { min_protocol } => {
                self.drop_staged();
                return Step::Pause(wait_reason(min_protocol));
            }
            Decision::Upgrade {
                artifact,
                below_min,
            } => (artifact, below_min),
        };
        let pause_or_run = |why: String| {
            if below_min {
                Step::Pause(why)
            } else {
                Step::Run
            }
        };
        if self.exe.is_none() {
            return pause_or_run(wait_reason(min));
        }
        if self.staged.as_ref().is_some_and(|(a, _)| *a == to) {
            return Step::Drain(format!("upgrade: {} -> {to}", self.own.artifact));
        }
        self.drop_staged();
        let failed = format!(
            "{}; upgrade to {to} failed (see the node log)",
            wait_reason(min)
        );
        if let Some(until) = self.skip.get(&to) {
            if until.is_none_or(|u| now < u) {
                return pause_or_run(failed);
            }
            self.skip.remove(&to);
        }
        self.poll_fetch(&to, now);
        if self.staged.as_ref().is_some_and(|(a, _)| *a == to) {
            return Step::Drain(format!("upgrade: {} -> {to}", self.own.artifact));
        }
        if self.skip.contains_key(&to) {
            return pause_or_run(failed);
        }
        pause_or_run(format!("{}; fetching {to}", wait_reason(min)))
    }

    /// Starts a fetch of `to`, or takes the result of the one running.
    fn poll_fetch(&mut self, to: &str, now: Instant) {
        if let Some(f) = &self.fetching {
            if f.to == to {
                match f.rx.try_recv() {
                    Err(mpsc::TryRecvError::Empty) => return,
                    Ok(Ok(path)) => {
                        self.fails.remove(to);
                        let from = if to.starts_with("sha-") {
                            "image ghcr.io/popodidi/axe"
                        } else {
                            "GitHub release"
                        };
                        axe_core::info!("axe node: fetched and verified {to} ({from})");
                        self.staged = Some((to.to_string(), path));
                    }
                    Ok(Err(e)) => self.fetch_failed(to, format!("fetch: {e:#}"), now),
                    Err(mpsc::TryRecvError::Disconnected) => {
                        self.fetch_failed(to, "fetch: the fetch stopped".into(), now)
                    }
                }
                self.fetching = None;
                return;
            }
        }
        let Some(fetch) = self.fetch.clone() else {
            return;
        };
        axe_core::info!(
            "axe node: server runs {to}; fetching it ({})",
            self.mode.as_str()
        );
        let (tx, rx) = mpsc::channel();
        let tag = to.to_string();
        std::thread::spawn(move || {
            let _ = tx.send(fetch(&tag));
        });
        self.fetching = Some(Fetching {
            to: to.to_string(),
            rx,
        });
    }

    fn fetch_failed(&mut self, to: &str, error: String, now: Instant) {
        let n = self.fails.entry(to.to_string()).or_default();
        *n += 1;
        let (n, retry) = (*n, if *n == 1 { FIRST_RETRY } else { FETCH_RETRY });
        axe_core::warn!(
            "axe node: upgrade to {to} failed ({error}); retrying in {}s",
            retry.as_secs()
        );
        self.skip.insert(to.to_string(), Some(now + retry));
        if n < 2 {
            return;
        }
        self.reports.push(Report {
            state: "failed",
            from: self.own.artifact.clone(),
            to: to.to_string(),
            error: Some(error),
        });
    }

    /// A staged binary the server no longer runs is deleted.
    fn drop_staged(&mut self) {
        if let Some((a, path)) = self.staged.take() {
            axe_core::info!("axe node: server no longer runs {a}; upgrade called off");
            if let Some(dir) = path.parent().filter(|d| is_stage_dir(d)) {
                let _ = std::fs::remove_dir_all(dir);
            }
            self.reported_upgrading = None;
        }
    }

    /// The `upgrading` report, once per staged release, when its drain starts.
    pub fn draining(&mut self) {
        let Some((to, _)) = &self.staged else { return };
        if self.reported_upgrading.as_ref() == Some(to) {
            return;
        }
        self.reported_upgrading = Some(to.clone());
        axe_core::info!(
            "axe node: upgrade {} -> {to}: draining{}",
            self.own.artifact,
            if self.abort_unprotected {
                " (unprotected task runs are aborted at the drain deadline)"
            } else {
                " (waiting for every run)"
            }
        );
        self.reports.push(Report {
            state: "upgrading",
            from: self.own.artifact.clone(),
            to: to.clone(),
            error: None,
        });
    }

    /// The drained node's next step: the binary to swap in, then re-exec.
    pub fn take_ready(&mut self) -> Option<Ready> {
        let (to, staged) = self.staged.take()?;
        Some(Ready {
            from: self.own.artifact.clone(),
            to,
            staged,
            exe: self.exe.clone()?,
        })
    }
}

fn wait_reason(min_protocol: u32) -> String {
    format!("server needs protocol >= {min_protocol}, this node is {PROTOCOL}: run axe upgrade")
}

/// A drained node's upgrade, for `axe node` to finish once the node loop
/// has stopped: [`Ready::swap_and_exec`].
/// Before the swap: the new binary loads this node's config (`axe
/// config`), so a build that would refuse it is never swapped in. (Its
/// `--version` ran when it was fetched.)
fn preflight(staged: &Path) -> Result<()> {
    let out = std::process::Command::new(staged)
        .arg("config")
        .stdin(std::process::Stdio::null())
        .output()
        .with_context(|| format!("run {} config", staged.display()))?;
    if !out.status.success() {
        bail!(
            "start check: the new build refuses this node's config: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

#[derive(Debug)]
pub struct Ready {
    pub from: String,
    pub to: String,
    pub staged: PathBuf,
    pub exe: PathBuf,
}

impl Ready {
    /// Swaps the binary in and re-execs it. On a failed swap, re-execs the
    /// old binary with [`Handoff::Failed`]. Returns only when no exec worked.
    pub fn swap_and_exec(self) -> anyhow::Error {
        let handoff = match preflight(&self.staged).and_then(|()| swap(&self.exe, &self.staged)) {
            Ok(()) => {
                axe_core::info!(
                    "axe node: upgrade {} -> {}: swapped {} (old binary kept as {}); re-exec",
                    self.from,
                    self.to,
                    self.exe.display(),
                    previous(&self.exe).display()
                );
                Handoff::Started {
                    from: self.from.clone(),
                    to: self.to.clone(),
                    exe: Some(self.exe.clone()),
                }
            }
            Err(e) => {
                axe_core::warn!("axe node: upgrade {} -> {}: {e:#}", self.from, self.to);
                if let Some(dir) = self.staged.parent().filter(|d| is_stage_dir(d)) {
                    let _ = std::fs::remove_dir_all(dir);
                }
                Handoff::Failed {
                    from: self.from.clone(),
                    to: self.to.clone(),
                    error: format!("{e:#}"),
                }
            }
        };
        let e = exec(&self.exe, &handoff);
        if matches!(handoff, Handoff::Started { .. }) && restore(&self.exe).is_ok() {
            let failed = Handoff::Failed {
                from: self.from,
                to: self.to,
                error: format!("exec: {e:#}"),
            };
            return exec(&self.exe, &failed);
        }
        e
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build(commit: &str) -> Build {
        Build {
            version: "0.10.0".into(),
            commit: Some(commit.into()),
            artifact: format!("sha-{commit}"),
        }
    }

    fn server(b: Option<Build>, min: u32) -> ServerInfo {
        ServerInfo {
            build: b,
            protocol: PROTOCOL,
            min_protocol: min,
            ..ServerInfo::default()
        }
    }

    #[test]
    fn off_never_upgrades_and_waits_below_min() {
        let own = build("a");
        let other = Some(build("b"));
        assert_eq!(
            decide(AutoUpgrade::Off, &own, &server(other.clone(), 0)),
            Decision::Run
        );
        assert_eq!(
            decide(AutoUpgrade::Off, &own, &server(other, PROTOCOL + 1)),
            Decision::Wait {
                min_protocol: PROTOCOL + 1
            }
        );
    }

    #[test]
    fn breaking_ignores_a_build_change_at_the_same_protocol() {
        let own = build("a");
        assert_eq!(
            decide(
                AutoUpgrade::Breaking,
                &own,
                &server(Some(build("b")), PROTOCOL)
            ),
            Decision::Run
        );
        assert_eq!(
            decide(
                AutoUpgrade::Breaking,
                &own,
                &server(Some(build("b")), PROTOCOL + 1)
            ),
            Decision::Upgrade {
                artifact: "sha-b".into(),
                below_min: true
            }
        );
        // A server that names no build: wait.
        assert_eq!(
            decide(AutoUpgrade::Breaking, &own, &server(None, PROTOCOL + 1)),
            Decision::Wait {
                min_protocol: PROTOCOL + 1
            }
        );
    }

    #[test]
    fn match_follows_any_build_change_including_a_rollback() {
        let own = build("new");
        assert_eq!(
            decide(AutoUpgrade::Match, &own, &server(Some(build("new")), 0)),
            Decision::Run
        );
        // The server rolled back to an older build: follow it down.
        assert_eq!(
            decide(AutoUpgrade::Match, &own, &server(Some(build("old")), 0)),
            Decision::Upgrade {
                artifact: "sha-old".into(),
                below_min: false
            }
        );
        // A tag build of the same commit is the same build.
        let tag = Build {
            artifact: "v0.10.0".into(),
            ..build("new")
        };
        assert_eq!(
            decide(AutoUpgrade::Match, &own, &server(Some(tag), 0)),
            Decision::Run
        );
        // An older server that names no build is not followed.
        assert_eq!(
            decide(AutoUpgrade::Match, &own, &server(None, 0)),
            Decision::Run
        );
    }

    fn upgrader(mode: AutoUpgrade, fetch: Fetch) -> Upgrader {
        let dir = std::env::temp_dir();
        Upgrader::new(mode, false).with_exec(dir.join("axe"), fetch)
    }

    fn settle(u: &mut Upgrader, s: &ServerInfo) -> Step {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let step = u.tick(s, Instant::now());
            if u.fetching.is_none() || Instant::now() > deadline {
                return step;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_compatible_node_keeps_working_while_it_fetches_and_drains_only_once_staged() {
        let tmp = tempfile::tempdir().unwrap();
        let staged = tmp.path().join("axe");
        let p = staged.clone();
        let mut u = upgrader(AutoUpgrade::Match, Arc::new(move |_| Ok(p.clone())));
        let s = server(Some(build("other")), 0);
        let first = u.tick(&s, Instant::now());
        assert_eq!(first, Step::Run, "fetching does not stop work");
        let step = settle(&mut u, &s);
        assert!(
            matches!(&step, Step::Drain(w) if w.ends_with("-> sha-other")),
            "{step:?}"
        );
        u.draining();
        u.draining();
        assert_eq!(u.reports.len(), 1);
        assert_eq!(u.reports[0].state, "upgrading");
        let ready = u.take_ready().unwrap();
        assert_eq!(ready.to, "sha-other");
        assert_eq!(ready.staged, staged);
    }

    /// Ticks at `at` until the fetch started there has finished.
    fn settle_at(u: &mut Upgrader, s: &ServerInfo, at: Instant) -> Step {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let step = u.tick(s, at);
            if u.fetching.is_none() || Instant::now() > deadline {
                return step;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_failed_fetch_is_retried_and_reported_from_the_second_failure_while_a_below_min_node_waits()
    {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = Arc::clone(&calls);
        let mut u = upgrader(
            AutoUpgrade::Breaking,
            Arc::new(move |tag| {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                bail!("no release {tag} in popodidi/axe")
            }),
        );
        let n =
            |c: &Arc<std::sync::atomic::AtomicUsize>| c.load(std::sync::atomic::Ordering::SeqCst);
        let s = server(Some(build("b")), PROTOCOL + 1);
        let t0 = Instant::now();
        let step = settle_at(&mut u, &s, t0);
        assert!(
            matches!(&step, Step::Pause(w) if w.contains("failed")),
            "{step:?}"
        );
        for _ in 0..5 {
            assert!(matches!(u.tick(&s, t0), Step::Pause(_)));
        }
        assert_eq!(n(&calls), 1);
        assert!(u.reports.is_empty(), "a first failure alerts nobody");
        // A minute later it fetches again; the second failure is reported.
        let t1 = t0 + FIRST_RETRY + Duration::from_secs(1);
        settle_at(&mut u, &s, t1);
        assert_eq!(n(&calls), 2);
        assert_eq!(u.reports.len(), 1);
        assert_eq!(u.reports[0].state, "failed");
        assert!(u.reports[0]
            .error
            .as_deref()
            .unwrap()
            .contains("no release sha-b"));
        // Then every FETCH_RETRY, not sooner.
        u.tick(&s, t1 + FIRST_RETRY + Duration::from_secs(1));
        assert_eq!(n(&calls), 2);
        settle_at(&mut u, &s, t1 + FETCH_RETRY + Duration::from_secs(1));
        assert_eq!(n(&calls), 3);
    }

    #[test]
    fn a_staged_upgrade_is_called_off_when_the_server_goes_back() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("axe");
        let mut u = upgrader(AutoUpgrade::Match, Arc::new(move |_| Ok(p.clone())));
        let s = server(Some(build("other")), 0);
        u.tick(&s, Instant::now());
        assert!(matches!(settle(&mut u, &s), Step::Drain(_)));
        let back = server(Some(u.own.clone()), 0);
        assert_eq!(u.tick(&back, Instant::now()), Step::Run);
        assert!(u.take_ready().is_none());
    }

    #[test]
    fn a_failed_start_is_not_tried_again() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = Arc::clone(&calls);
        let mut u = upgrader(
            AutoUpgrade::Match,
            Arc::new(move |_| {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                bail!("unreachable")
            }),
        );
        u.handed(&Handoff::Failed {
            from: "sha-a".into(),
            to: "sha-b".into(),
            error: "start check: boom".into(),
        });
        let s = server(Some(build("b")), 0);
        let far = Instant::now() + Duration::from_secs(86400);
        assert_eq!(u.tick(&s, far), Step::Run);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_eq!(u.reports[0].state, "failed");
    }

    #[test]
    fn app_bundle_binaries_are_desktop_managed() {
        for managed in [
            "/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
            "/Users/me/Applications/Axe Desktop.APP/Contents/Resources/bin/axe",
            "/Volumes/Axe/Axe Desktop.app/Contents/Resources/axe",
        ] {
            assert!(desktop_managed(Path::new(managed)), "{managed}");
        }
        for manual in [
            "/usr/local/bin/axe",
            "/Users/me/.local/bin/axe",
            "/Users/me/.cargo/bin/axe",
            "/Applications/Axe Desktop.app/Contents/MacOS/axe",
            "/opt/my.app/bin/axe",
            "/opt/Resources/Contents/axe.app",
        ] {
            assert!(!desktop_managed(Path::new(manual)), "{manual}");
        }
    }

    /// The bundled binary is never swapped, also through a symlink, and
    /// the node never fetches for it: it pauses below `min_protocol`.
    #[test]
    fn a_binary_inside_an_app_bundle_is_never_swapped_or_fetched() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("Axe Desktop.app/Contents/Resources/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let exe = bin.join("axe");
        std::fs::write(&exe, "old").unwrap();
        let staged = dir.path().join("new");
        std::fs::write(&staged, "new").unwrap();
        let e = swap(&exe, &staged).unwrap_err();
        assert!(format!("{e:#}").contains("managed by Axe Desktop"), "{e:#}");
        #[cfg(unix)]
        {
            let link = dir.path().join("axe");
            std::os::unix::fs::symlink(&exe, &link).unwrap();
            assert!(swap(&link, &staged).is_err());
        }
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "old");
        assert!(staged.is_file() && !previous(&exe).exists());

        let fetched = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let f = Arc::clone(&fetched);
        let fetch: Fetch = Arc::new(move |_: &str| {
            f.store(true, std::sync::atomic::Ordering::SeqCst);
            bail!("never")
        });
        let mut u = Upgrader::new(AutoUpgrade::Breaking, false).with_exec(exe, fetch);
        let step = settle(&mut u, &server(Some(build("b")), PROTOCOL + 1));
        assert!(matches!(step, Step::Pause(_)), "{step:?}");
        assert!(!fetched.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn swap_keeps_the_previous_binary_and_restore_puts_it_back() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("axe");
        std::fs::write(&exe, "old").unwrap();
        let stage = tmp.path().join(".axe-upgrade-sha-b");
        std::fs::create_dir(&stage).unwrap();
        std::fs::write(stage.join("axe"), "new").unwrap();
        swap(&exe, &stage.join("axe")).unwrap();
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(previous(&exe)).unwrap(), "old");
        assert!(!stage.exists());
        restore(&exe).unwrap();
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "old");
        assert!(!previous(&exe).exists());
    }

    #[test]
    fn handoff_round_trips_through_its_env_json() {
        let h = Handoff::Failed {
            from: "sha-a".into(),
            to: "v1.0.0".into(),
            error: "x".into(),
        };
        let s = serde_json::to_string(&h).unwrap();
        assert!(s.contains("\"state\":\"failed\""), "{s}");
        assert_eq!(serde_json::from_str::<Handoff>(&s).unwrap(), h);
    }
}
