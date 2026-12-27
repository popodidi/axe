//! Housekeeping: remove what the node's tasks leave behind once a task
//! has been `done` long enough.
//!
//! Candidates are task run folders `<run_root>/task-<id>` (`run_workspace.rs`,
//! in every run root the node may have folders in, `run_roots.rs`;
//! each `repos/<name>` is a worktree, `bot-<name>` folders are never touched)
//! and the configured `[housekeeping] task_paths` (`.../task-{id}-target` and
//! the like, rebuildable output only). A worktree is removed only when nothing
//! in it could be lost: no live run, clean git status and every commit on a
//! remote branch, or, after a bounded fetch, its content already merged into
//! the remote default branch (a squash-merged branch whose remote branch was
//! deleted). Ignored files may go. A run folder goes on the same terms
//! for each of its repo worktrees, and only when it holds nothing but what
//! axe generates, or `[housekeeping] leftover_retention` has passed since the
//! task was done and no git checkout anywhere in it holds unsaved work. A
//! folder kept past the retention still loses its `.tmp` scratch. A checkout
//! in `.tmp` with uncommitted or unpushed work keeps `.tmp` and the folder.
//!
//! With `[housekeeping.pressure]`, low free space shortens the retention and
//! trims rebuildable caches; with `[housekeeping.alert]`, a long admission
//! pause on disk wakes a bot once.
//!
//! Optional reclaim rules for what that misses:
//! - `[housekeeping.build_output]`: build output (`target`, `node_modules`,
//!   ..., and any cache-tagged directory such as a cargo target dir of any
//!   name) in the worktrees of done tasks (once no run is live) and of any
//!   other task not in progress whose last run is `idle` old (pending,
//!   waiting, blocked or escalated), anywhere in a retained run folder. Inside
//!   a git work tree it must be git-ignored and untracked; outside one (say a
//!   `CARGO_TARGET_DIR` at the run folder's root) only a `CACHEDIR.TAG` counts.
//!   Source and commits stay. Run folders get this every tick, not only on the
//!   (hourly, unpressured) full sweep.
//! - `[housekeeping.tmp]`: task-named scratch in a temp directory once the task
//!   is done (or held and idle, above a size floor), and under pressure other
//!   stale scratch.
//! - `[housekeeping.orphan_caches]`: cache-root entries no task path claims,
//!   once unused for a while.
//!
//! - `[housekeeping.logs]` (on by default, 30 days): run logs and session
//!   transcripts past a max age or a max total size (`retention.rs`), hourly.
//!
//! Always runs as a tick inside `axe node`; `axe housekeeping --dry-run` prints
//! one sweep's decisions, one JSON line each, and deletes nothing.

use crate::telemetry::child::Start as _;
use crate::telemetry::names::{Job, Program};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::admission::{self, Probe};
use crate::client::Client;
use crate::config::{expand_tilde, Config};
use crate::db::{TaskState, TaskStates, TASK_STATES_MAX};
use crate::retention::{self, Item};

/// How often the node runs a housekeeping tick.
pub const TICK: Duration = Duration::from_secs(180);
/// Unpressured sweeps and cache trims run at most this often.
const HOURLY: Duration = Duration::from_secs(3600);

/// `[housekeeping]`, validated and resolved.
#[derive(Debug, Clone)]
pub struct Rules {
    /// The run roots (`Config::run_roots`): task run folders.
    runs: Vec<PathBuf>,
    retention: u64,
    /// `leftover_retention`; `None` keeps a folder with leftovers for good.
    leftovers: Option<u64>,
    task_paths: Vec<TaskPath>,
    pressure: Option<Pressure>,
    alert: Option<Alert>,
    build_output: Option<BuildOutput>,
    tmp: Option<Tmp>,
    orphans: Option<Orphans>,
    logs: Option<Logs>,
}

/// `[housekeeping.logs]` with what its sweep reads.
#[derive(Debug, Clone)]
struct Logs {
    limits: retention::Limits,
    log_dir: PathBuf,
    /// For the runtime registry, read at each sweep (runtimes come and go).
    cfg: Box<Config>,
}

#[derive(Debug, Clone)]
struct BuildOutput {
    idle: u64,
    names: Vec<String>,
}

#[derive(Debug, Clone)]
struct Tmp {
    dir: PathBuf,
    idle: u64,
    floor_bytes: u64,
    stale: u64,
    shared: Vec<String>,
}

#[derive(Debug, Clone)]
struct Orphans {
    roots: Vec<PathBuf>,
    unused: u64,
}

#[derive(Debug, Clone)]
struct Pressure {
    path: PathBuf,
    free_below_gib: u64,
    retention: u64,
    cache_trim: Vec<Vec<String>>,
}

#[derive(Debug, Clone)]
struct Alert {
    bot: String,
    after: i64,
}

/// A `task_paths` template: `<dir>/<prefix>{id}<suffix>`.
#[derive(Debug, Clone)]
struct TaskPath {
    template: String,
    dir: PathBuf,
    prefix: String,
    suffix: String,
}

impl TaskPath {
    fn parse(template: &str, runs: &[PathBuf]) -> Result<TaskPath> {
        let path = expand_tilde(template);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .with_context(|| format!("task_paths {template:?} has no file name"))?;
        let dir = path.parent().unwrap_or(Path::new("")).to_path_buf();
        let Some((prefix, suffix)) = name.split_once("{id}") else {
            bail!("task_paths {template:?}: the last component needs {{id}}");
        };
        ensure!(
            !prefix.is_empty(),
            "task_paths {template:?}: {{id}} needs a fixed prefix, e.g. task-{{id}}-target"
        );
        ensure!(
            !dir.to_string_lossy().contains('{') && !prefix.contains('{') && !suffix.contains('{'),
            "task_paths {template:?}: only one {{id}}, in the last component"
        );
        ensure!(dir.is_absolute(), "task_paths {template:?} is not absolute");
        if let Some(root) = runs.iter().find(|r| dir.starts_with(r)) {
            bail!(
                "task_paths {template:?} is inside {}, which holds run folders",
                root.display()
            );
        }
        Ok(TaskPath {
            template: name.to_string(),
            dir,
            prefix: prefix.to_string(),
            suffix: suffix.to_string(),
        })
    }

    /// The task id of `name`, a positive integer without leading zeros.
    fn task(&self, name: &str) -> Option<u64> {
        let id = name
            .strip_prefix(&self.prefix)?
            .strip_suffix(&self.suffix)?;
        parse_id(id)
    }
}

/// Seconds of a `[housekeeping]` duration (`90m`, `6h`, `1d`).
fn seconds(field: &str, value: &str) -> Result<u64> {
    let s = crate::bot::parse_duration(value).with_context(|| field.to_string())?;
    Ok(s as u64)
}

impl Rules {
    pub fn new(cfg: &Config) -> Result<Rules> {
        let h = &cfg.housekeeping;
        let runs: Vec<PathBuf> = cfg.run_roots().all().map(Path::to_path_buf).collect();
        // The run root that holds `dir` or lies in it.
        let overlaps = |dir: &Path| {
            runs.iter()
                .find(|r| r.starts_with(dir) || dir.starts_with(r))
        };
        let retention = seconds("retention", &h.retention)?;
        let leftovers = h
            .leftover_retention
            .as_deref()
            .map(|v| seconds("leftover_retention", v))
            .transpose()?;
        let task_paths = h
            .task_paths
            .iter()
            .map(|t| TaskPath::parse(t, &runs))
            .collect::<Result<Vec<_>>>()?;
        let pressure = match &h.pressure {
            None => None,
            Some(p) => {
                let path = p
                    .path
                    .as_deref()
                    .map_or_else(|| cfg.workspace_root(), expand_tilde);
                ensure!(path.is_absolute(), "pressure.path is not absolute");
                let short = seconds("pressure.retention", &p.retention)?;
                ensure!(short <= retention, "pressure.retention exceeds retention");
                ensure!(
                    p.cache_trim
                        .iter()
                        .all(|c| c.first().is_some_and(|b| Path::new(b).is_absolute())),
                    "pressure.cache_trim commands need an absolute program"
                );
                Some(Pressure {
                    path,
                    free_below_gib: p.free_below_gib,
                    retention: short,
                    cache_trim: p.cache_trim.clone(),
                })
            }
        };
        let alert = match &h.alert {
            None => None,
            Some(a) => {
                ensure!(!a.bot.is_empty(), "alert.bot is empty");
                Some(Alert {
                    bot: a.bot.clone(),
                    after: seconds("alert.after", &a.after)? as i64,
                })
            }
        };
        let build_output = match &h.build_output {
            None => None,
            Some(b) => {
                ensure!(
                    !b.names.is_empty()
                        && b.names.iter().all(|n| {
                            !n.is_empty()
                                && !n.contains('/')
                                && n != "."
                                && n != ".."
                                && n != ".git"
                        }),
                    "build_output.names must be plain directory names"
                );
                Some(BuildOutput {
                    idle: seconds("build_output.idle", &b.idle)?,
                    names: b.names.clone(),
                })
            }
        };
        let tmp = match &h.tmp {
            None => None,
            Some(t) => {
                let dir = expand_tilde(&t.dir);
                ensure!(dir.is_absolute(), "tmp.dir is not absolute");
                if let Some(root) = overlaps(&dir) {
                    bail!(
                        "tmp.dir {} overlaps {}, which holds run folders",
                        dir.display(),
                        root.display()
                    );
                }
                Some(Tmp {
                    dir,
                    idle: seconds("tmp.idle", &t.idle)?,
                    floor_bytes: t.floor_mib.saturating_mul(1 << 20),
                    stale: seconds("tmp.stale", &t.stale)?,
                    shared: t.shared.clone(),
                })
            }
        };
        let orphans = match &h.orphan_caches {
            None => None,
            Some(o) => {
                let roots = o.roots.iter().map(|r| expand_tilde(r)).collect::<Vec<_>>();
                for root in &roots {
                    ensure!(
                        root.is_absolute(),
                        "orphan_caches root {} is not absolute",
                        root.display()
                    );
                    if let Some(runs) = overlaps(root) {
                        bail!(
                            "orphan_caches root {} overlaps {}, which holds run folders",
                            root.display(),
                            runs.display()
                        );
                    }
                }
                Some(Orphans {
                    roots,
                    unused: seconds("orphan_caches.unused", &o.unused)?,
                })
            }
        };
        let limits = retention::Limits::new(&h.logs)?;
        let logs = (!limits.off()).then(|| Logs {
            limits,
            log_dir: cfg.log_dir(),
            cfg: Box::new(cfg.clone()),
        });
        Ok(Rules {
            logs,
            runs,
            retention,
            leftovers,
            task_paths,
            pressure,
            alert,
            build_output,
            tmp,
            orphans,
        })
    }
}

#[derive(Deserialize, Clone)]
struct TaskRow {
    id: u64,
    state: String,
    /// Derived: `blocked` also for a pending task that waits on a
    /// prerequisite or a wake time.
    #[serde(default)]
    status: String,
    #[serde(default)]
    updated_at: String,
    /// Read with the row (`GET /api/tasks/states`); `None` from an older
    /// server, whose event log tells it ([`Keeper::history`]).
    #[serde(skip)]
    history: Option<History>,
}

impl From<TaskState> for TaskRow {
    fn from(t: TaskState) -> TaskRow {
        TaskRow {
            id: t.id as u64,
            state: t.state,
            status: t.status,
            updated_at: t.updated_at,
            history: Some(History {
                done_at: t.done_at,
                run_live: t.run_live,
                last_run_at: t.last_run_at,
            }),
        }
    }
}

/// What the rules read of a task's event log.
#[derive(Debug, Clone, Default)]
struct History {
    /// The latest move to `done`.
    done_at: Option<String>,
    /// Whether the latest run has started and not ended.
    run_live: bool,
    /// The latest run start or end.
    last_run_at: Option<String>,
}

impl History {
    fn of(events: &[Event]) -> History {
        let run = events
            .iter()
            .rev()
            .find(|e| matches!(e.kind.as_str(), "run_start" | "run_end"));
        History {
            done_at: events
                .iter()
                .rev()
                .find(|e| e.kind == "state" && e.to_value.as_deref() == Some("done"))
                .map(|e| e.at.clone()),
            run_live: run.is_some_and(|e| e.kind == "run_start"),
            last_run_at: run.map(|e| e.at.clone()),
        }
    }

    /// Seconds since the task last moved to `done`.
    fn done_age(&self, now: i64) -> Result<i64, String> {
        let at = self.done_at.as_deref().ok_or("no state event to done")?;
        let at = OffsetDateTime::parse(at, &Rfc3339)
            .map_err(|e| format!("bad done event time {at:?}: {e}"))?;
        Ok((now - at.unix_timestamp()).max(0))
    }
}

impl TaskRow {
    fn status(&self) -> &str {
        if self.status.is_empty() {
            &self.state
        } else {
            &self.status
        }
    }

    /// `Ok(reason)` when the task is done, blocked or escalated and has not
    /// been updated for `idle` seconds: nothing runs in it soon.
    fn idle_for(&self, idle: u64, now: i64) -> Result<String, String> {
        let status = self.status();
        if !matches!(status, "done" | "blocked" | "escalated") {
            return Err(format!("task status is {status:?}"));
        }
        let at = OffsetDateTime::parse(&self.updated_at, &Rfc3339)
            .map_err(|e| format!("bad updated_at {:?}: {e}", self.updated_at))?;
        let age = (now - at.unix_timestamp()).max(0);
        if age < idle as i64 {
            return Err(format!("{status}, updated {age}s ago, idle {idle}s"));
        }
        Ok(format!("{status}, idle {age}s"))
    }

    /// Rule C's gate: any task not in progress whose last run (start or end
    /// in `history`; `updated_at` when it never ran) is `idle` old. A done
    /// task's build output may go at once (nothing resumes a done task on its
    /// own); a pending, blocked or escalated task rebuilds when it resumes.
    fn build_idle(&self, history: &History, idle: u64, now: i64) -> Result<String, String> {
        let status = self.status();
        if self.state == "in_progress" || status == "in_progress" {
            return Err(format!("task status is {status:?}"));
        }
        let idle = if status == "done" { 0 } else { idle };
        let (what, at) = history
            .last_run_at
            .as_deref()
            .map_or(("updated", self.updated_at.as_str()), |at| ("last run", at));
        let at = OffsetDateTime::parse(at, &Rfc3339)
            .map_err(|e| format!("bad {what} time {at:?}: {e}"))?;
        let age = (now - at.unix_timestamp()).max(0);
        if age < idle as i64 {
            return Err(format!("{status}, {what} {age}s ago, idle {idle}s"));
        }
        Ok(format!("{status}, idle {age}s since {what}"))
    }
}

#[derive(Deserialize, Clone)]
struct Event {
    at: String,
    kind: String,
    to_value: Option<String>,
}

struct Candidate {
    path: PathBuf,
    task: u64,
}

fn parse_id(id: &str) -> Option<u64> {
    let digits = !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit());
    if !digits || id.starts_with('0') {
        return None;
    }
    id.parse().ok()
}

fn sorted_entries(dir: &Path) -> std::io::Result<Vec<fs::DirEntry>> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    Ok(entries)
}

/// Entries of a run folder that axe generates (`run_workspace.rs`, its
/// `.tmp` scratch folder, the sealed form `.secrets` folder,
/// `sealed::secrets_dir`, and `.inbox`, where `axe chat file` and `axe tg
/// file` save copies of attachments the server keeps); anything else is the
/// task's own and keeps the folder (until `leftover_retention`, when set).
const RUN_GENERATED: [&str; 9] = [
    ".agents",
    ".claude",
    ".inbox",
    ".secrets",
    ".tmp",
    "AGENTS.md",
    "docs",
    "repos",
    "skills",
];

/// Task run folders `task-<id>` directly under `runs`; bot run folders
/// (`bot-<name>`) and other names are not candidates.
fn run_folders(runs: &Path) -> Result<Vec<Candidate>> {
    let entries = match sorted_entries(runs) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).with_context(|| format!("read {}", runs.display())),
    };
    Ok(entries
        .into_iter()
        .filter_map(|e| {
            let task = e
                .file_name()
                .to_str()?
                .strip_prefix("task-")
                .and_then(parse_id)?;
            Some(Candidate {
                path: e.path(),
                task,
            })
        })
        .collect())
}

/// Ensures `path` is a real directory (not a symlink) whose canonical path
/// lies strictly inside `root`.
fn contained_dir(path: &Path, root: &Path) -> Result<PathBuf, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    if !meta.is_dir() {
        return Err("not a real directory".into());
    }
    let root_canon = root
        .canonicalize()
        .map_err(|e| format!("canonicalize root {}: {e}", root.display()))?;
    let path_canon = path
        .canonicalize()
        .map_err(|e| format!("canonicalize {}: {e}", path.display()))?;
    if path_canon == root_canon || !path_canon.starts_with(&root_canon) {
        return Err(format!(
            "path {} escapes managed root {}",
            path.display(),
            root.display()
        ));
    }
    Ok(path_canon)
}

/// The repo worktrees of a run folder: every entry of `repos/`.
fn run_repos(path: &Path) -> Result<Vec<PathBuf>, String> {
    let dir = path.join("repos");
    match fs::symlink_metadata(&dir) {
        Ok(meta) if !meta.is_dir() => return Err("repos is not a real directory".into()),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot stat repos: {e}")),
    }
    match sorted_entries(&dir) {
        Ok(entries) => Ok(entries.iter().map(|e| e.path()).collect()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("cannot read repos: {e}")),
    }
}

/// Every git checkout in the tree at `root`, `root` included: a directory
/// with a `.git` entry, at any depth. Symlinks are not followed.
fn checkouts(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    if !fs::symlink_metadata(root).is_ok_and(|m| m.is_dir()) {
        return Ok(out);
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries =
            fs::read_dir(&dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
            if entry.file_name() == ".git" {
                out.push(dir.clone());
            } else if entry.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push(entry.path());
            }
        }
    }
    out.sort();
    Ok(out)
}

/// What `check_checkouts` found in a tree that may go.
#[derive(Default)]
struct Checkouts {
    /// The notes of `check_checkout`.
    notes: Vec<String>,
    /// Repositories outside the tree that have a worktree in it: to prune
    /// once the tree is gone.
    owners: Vec<PathBuf>,
}

/// Err when removing the tree `removed` could lose git work held in `within`
/// (`removed` or a directory in it). Each checkout must pass
/// `check_checkout` and not be locked; a repository that goes with the tree
/// must also have no stash, no other branch with unpushed commits and no
/// worktree outside the tree. A checkout git cannot read is kept.
fn check_checkouts(within: &Path, removed: &Path) -> Result<Checkouts, String> {
    let mut found = Checkouts::default();
    let dirs = checkouts(within)?;
    if dirs.is_empty() {
        return Ok(found);
    }
    let canon = |p: &Path| {
        p.canonicalize()
            .map_err(|e| format!("canonicalize {}: {e}", p.display()))
    };
    let removed = canon(removed)?;
    for dir in dirs {
        let dir = canon(&dir)?;
        let label = match dir.strip_prefix(&removed) {
            Ok(rel) if !rel.as_os_str().is_empty() => rel.display().to_string(),
            _ => dir.display().to_string(),
        };
        // git looks in the parents when `.git` is not a repository.
        let top = git_output(&dir, &["rev-parse", "--show-toplevel"])
            .map_err(|e| format!("{label}: {e}"))?;
        if Path::new(top.trim_end_matches('\n')) != dir {
            return Err(format!("{label} is not a usable git checkout"));
        }
        let git_dir = |flag: &str| {
            git_output(&dir, &["rev-parse", "--path-format=absolute", flag])
                .and_then(|out| canon(Path::new(out.trim_end_matches('\n'))))
        };
        let own = git_dir("--git-dir")?;
        let common = git_dir("--git-common-dir")?;
        if own != common && own.join("locked").exists() {
            return Err(format!("{label} is a locked git worktree"));
        }
        found.notes.extend(check_checkout(&dir, &label)?);
        if !common.starts_with(&removed) {
            found.owners.push(common);
            continue;
        }
        if git_output(&dir, &["rev-parse", "-q", "--verify", "refs/stash"]).is_ok() {
            return Err(format!("{label} has stashed changes"));
        }
        let count = git_output(
            &dir,
            &[
                "rev-list",
                "--count",
                "--branches",
                "--not",
                "--remotes",
                "HEAD",
            ],
        )?;
        if count.trim() != "0" {
            return Err(format!(
                "{label} has {} commits on other branches and no remote branch",
                count.trim()
            ));
        }
        let list = git_output(&dir, &["worktree", "list", "--porcelain", "-z"])?;
        let outside = list
            .split('\0')
            .filter_map(|l| l.strip_prefix("worktree "))
            .filter_map(|p| Path::new(p).canonicalize().ok())
            .find(|p| !p.starts_with(&removed));
        if let Some(p) = outside {
            return Err(format!("{label} has a worktree at {}", p.display()));
        }
    }
    found.owners.sort();
    found.owners.dedup();
    Ok(found)
}

/// `remove_tree`, then drops the worktrees that were in it from `owners`.
fn remove_tree_and_prune(path: &Path, owners: &[PathBuf]) -> Result<()> {
    remove_tree(path)?;
    for common in owners.iter().filter(|c| c.exists()) {
        git_in(common, &["worktree", "prune"], None)?;
    }
    Ok(())
}

/// Err when removing the run folder could lose work or disturb a live run;
/// Ok with the notes of `check_checkout`. `leftovers` is
/// `leftover_retention` with the task's done age: once it has passed, entries
/// axe did not generate no longer keep the folder, and every checkout in the
/// folder is checked, not only the repo worktrees and those in `.tmp`.
fn run_safety_check(
    path: &Path,
    history: &History,
    leftovers: Option<(u64, i64)>,
) -> Result<Vec<String>, String> {
    if history.run_live {
        return Err("task has a live run".into());
    }
    if let Some(pid) = process_inside(path) {
        return Err(format!("process {pid} is running inside"));
    }
    let entries = sorted_entries(path).map_err(|e| format!("cannot read folder: {e}"))?;
    let mut expired = Vec::new();
    for entry in entries {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if RUN_GENERATED.contains(&name.as_ref()) {
            continue;
        }
        match leftovers {
            None => return Err(format!("{name} is not generated by axe")),
            Some((keep, age)) if age < keep as i64 => {
                return Err(format!(
                    "{name} is not generated by axe; done {age}s ago, leftover retention {keep}s"
                ))
            }
            Some(_) => expired.push(name.into_owned()),
        }
    }
    let mut notes = Vec::new();
    if let Some(first) = expired.first() {
        notes.push(format!("{} expired leftovers ({first})", expired.len()));
    }
    for repo in run_repos(path)? {
        let label = format!(
            "repos/{}",
            repo.file_name().unwrap_or_default().to_string_lossy()
        );
        contained_dir(&repo, path).map_err(|e| format!("{label}: {e}"))?;
        if common_dir(&repo).is_none() {
            return Err(format!("{label} is not a registered git worktree"));
        }
        notes.extend(check_checkout(&repo, &label)?);
        for nested in nested_checkouts(&repo)? {
            let name = nested.file_name().unwrap_or_default().to_string_lossy();
            notes.extend(check_checkout(&nested, &format!("{label}/_repo/{name}"))?);
        }
    }
    owned(path)?;
    let within = if expired.is_empty() {
        path.join(".tmp")
    } else {
        path.to_path_buf()
    };
    for note in check_checkouts(&within, path)?.notes {
        if !notes.contains(&note) {
            notes.push(note);
        }
    }
    Ok(notes)
}

/// Removes each repo worktree like a task worktree (git refuses a dirty
/// one), then the generated rest of the folder.
fn remove_run(path: &Path, runs_root: &Path) -> Result<String> {
    contained_dir(path, runs_root).map_err(anyhow::Error::msg)?;
    // Worktrees outside `repos/` are not removed through git: prune them.
    let mut owners = Vec::new();
    for entry in sorted_entries(path)? {
        let name = entry.file_name();
        if name == ".tmp" || !RUN_GENERATED.iter().any(|n| name == *n) {
            let found = check_checkouts(&entry.path(), path).map_err(anyhow::Error::msg)?;
            owners.extend(found.owners);
        }
    }
    owners.sort();
    owners.dedup();
    let mut done = Vec::new();
    for repo in run_repos(path).map_err(anyhow::Error::msg)? {
        let name = repo
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        done.push(format!("repos/{name} {}", remove(&repo, path)?));
    }
    remove_tree_and_prune(path, &owners)?;
    done.push("folder removed".into());
    Ok(done.join("; "))
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// A process whose working directory is inside `path`.
fn process_inside(path: &Path) -> Option<u32> {
    let path = path.canonicalize().ok()?;
    fs::read_dir("/proc").ok()?.flatten().find_map(|entry| {
        let pid = entry.file_name().to_str()?.parse().ok()?;
        // Processes of other users are unreadable and cannot use this tree.
        let cwd = fs::read_link(entry.path().join("cwd")).ok()?;
        cwd.starts_with(&path).then_some(pid)
    })
}

fn git_output(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::git::command()
        .map_err(|e| e.to_string())?
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output_as(Program::Git)
        .map_err(|e| format!("run git: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("git {} failed: {}", args[0], stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Initialized submodules (mode 160000 gitlinks with a `.git` entry) under
/// `dir`, verified not to escape `dir` via symlinks.
fn initialized_submodules(dir: &Path) -> Result<Vec<(String, PathBuf)>, String> {
    let out = git_output(dir, &["ls-files", "--stage", "-z"])?;
    let mut subs = Vec::new();
    for record in out.split('\0') {
        if record.is_empty() {
            continue;
        }
        let Some((meta, rel)) = record.split_once('\t') else {
            continue;
        };
        if !meta.starts_with("160000 ") {
            continue;
        }
        let sub_path = dir.join(rel);
        match fs::symlink_metadata(&sub_path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("cannot stat submodule {rel}: {e}")),
            Ok(m) if !m.is_dir() => {
                return Err(format!("submodule {rel} is not a real directory"));
            }
            Ok(_) => {}
        }
        if fs::symlink_metadata(sub_path.join(".git")).is_ok() {
            contained_dir(&sub_path, dir).map_err(|e| format!("submodule {rel}: {e}"))?;
            subs.push((rel.to_string(), sub_path));
        }
    }
    Ok(subs)
}

/// Err when the checkout (or any initialized submodule inside it) has
/// uncommitted or untracked files or unpushed commits whose content is not
/// on the remote default branch (`merged_upstream`). Ok with a note for each
/// checkout whose unpushed commits that rule let go.
fn check_checkout(dir: &Path, label: &str) -> Result<Vec<String>, String> {
    let status = git_output(dir, &["status", "--porcelain", "--untracked-files=all"])?;
    let changed = status.lines().count();
    if changed > 0 {
        return Err(format!("{label} has {changed} modified or untracked paths"));
    }
    let mut notes = Vec::new();
    let count = git_output(dir, &["rev-list", "--count", "HEAD", "--not", "--remotes"])?;
    let count = count.trim();
    if count != "0" {
        match merged_upstream(dir) {
            Ok(how) => notes.push(format!(
                "{label}: {count} unpushed commits, content on {how}"
            )),
            Err(why) => {
                return Err(format!(
                    "{label} has {count} commits on no remote branch ({why})"
                ))
            }
        }
    }
    for (rel, sub_path) in initialized_submodules(dir)? {
        notes.extend(check_checkout(&sub_path, &format!("{label}/{rel}"))?);
    }
    Ok(notes)
}

/// How long one fetch of a remote default branch may take.
const FETCH_TIMEOUT: Duration = Duration::from_secs(60);
/// A repository's default branch is fetched at most this often.
const FETCH_EVERY: Duration = Duration::from_secs(900);

/// Most commits of the remote default branch `merged_upstream` tries as the
/// one a branch was squash-merged as.
const SQUASH_CANDIDATES: usize = 20;

/// `Ok("origin/<default>[ at <commit>]")` when HEAD's content is on the
/// remote default branch, after a bounded fetch of it: merging HEAD into it
/// (`git merge-tree`) is clean and leaves its tree unchanged (a branch
/// squash-, rebase- or merge-merged there, whatever came after without
/// touching the same lines), or else does so for one of the newest
/// `SQUASH_CANDIDATES` commits on it since the merge base that touch every
/// path the branch changed (the squash commit or a later one, when those
/// paths were moved or rewritten since). Err with why not; a failed fetch
/// is a no.
fn merged_upstream(dir: &Path) -> Result<String, String> {
    let head = git_output(dir, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
        .map_err(|_| "no origin/HEAD".to_string())?;
    let branch = head
        .trim()
        .strip_prefix("refs/remotes/origin/")
        .filter(|b| !b.is_empty())
        .ok_or("no origin/HEAD")?
        .to_string();
    let upstream = format!("origin/{branch}");
    let common = git_output(
        dir,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    fetch_default(dir, Path::new(common.trim()), &branch)?;
    if contains_head(dir, &upstream) {
        return Ok(upstream);
    }
    let not = || format!("not merged into {upstream}");
    let base = git_output(dir, &["merge-base", &upstream, "HEAD"]).map_err(|_| not())?;
    let base = base.trim();
    let paths = git_output(dir, &["diff", "--name-only", "-z", base, "HEAD"])?;
    let paths: HashSet<&str> = paths.split('\0').filter(|p| !p.is_empty()).collect();
    if paths.is_empty() {
        return Err(not());
    }
    // Newest first: each commit's hash, then the branch's paths it touches.
    let mut args = vec![
        "log".to_string(),
        "--no-merges".into(),
        "--format=%x01%H".into(),
        "--name-only".into(),
        "-z".into(),
        format!("{base}..{upstream}"),
        "--".into(),
    ];
    args.extend(paths.iter().map(|p| format!(":(literal){p}")));
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let log = git_output(dir, &args)?;
    let candidates = log.split('\u{1}').filter_map(|record| {
        let mut fields = record.split(['\0', '\n']).filter(|f| !f.is_empty());
        let commit = fields.next()?;
        let touched: HashSet<&str> = fields.collect();
        (touched == paths).then_some(commit)
    });
    for commit in candidates.take(SQUASH_CANDIDATES) {
        if contains_head(dir, commit) {
            let short = commit.get(..12).unwrap_or(commit);
            return Ok(format!("{upstream} at {short}"));
        }
    }
    Err(not())
}

/// Whether merging HEAD into `commit` is clean and leaves its tree as is.
fn contains_head(dir: &Path, commit: &str) -> bool {
    let Ok(tree) = git_output(dir, &["rev-parse", &format!("{commit}^{{tree}}")]) else {
        return false;
    };
    git_output(dir, &["merge-tree", "--write-tree", commit, "HEAD"])
        .is_ok_and(|out| out.lines().next().map(str::trim) == Some(tree.trim()))
}

/// Fetches `origin <branch>` in `dir` once per `FETCH_EVERY` for its
/// repository (`common`), killed after `FETCH_TIMEOUT`. Remembers failures
/// for the same time.
fn fetch_default(dir: &Path, common: &Path, branch: &str) -> Result<(), String> {
    /// (repository, branch) -> (when fetched, whether it worked).
    type Fetches = HashMap<(PathBuf, String), (Instant, bool)>;
    static FETCHED: std::sync::Mutex<Option<Fetches>> = std::sync::Mutex::new(None);
    let key = (common.to_path_buf(), branch.to_string());
    if let Some((at, ok)) = FETCHED
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .get(&key)
    {
        if at.elapsed() < FETCH_EVERY {
            return ok.then_some(()).ok_or_else(|| "fetch failed".to_string());
        }
    }
    let ok = fetch_bounded(dir, branch);
    FETCHED
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(key, (Instant::now(), ok));
    ok.then_some(()).ok_or_else(|| "fetch failed".to_string())
}

fn fetch_bounded(dir: &Path, branch: &str) -> bool {
    let Ok(mut git) = crate::git::command() else {
        return false;
    };
    let child = git
        .arg("-C")
        .arg(dir)
        .args([
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "origin",
            branch,
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn_as(Program::Git);
    let Ok(mut child) = child else {
        return false;
    };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if start.elapsed() < FETCH_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// Nested dependency checkouts: `_repo/<name>` entries with their own `.git`.
fn nested_checkouts(path: &Path) -> Result<Vec<PathBuf>, String> {
    let dir = path.join("_repo");
    match fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("cannot stat _repo: {e}")),
        Ok(m) if m.file_type().is_symlink() => return Err("_repo is a symlink".into()),
        Ok(m) if !m.is_dir() => return Ok(Vec::new()),
        Ok(_) => {}
    }
    let mut out = Vec::new();
    for entry in sorted_entries(&dir).map_err(|e| format!("cannot read _repo: {e}"))? {
        let p = entry.path();
        let meta = fs::symlink_metadata(&p).map_err(|e| {
            format!(
                "cannot stat _repo/{}: {e}",
                entry.file_name().to_string_lossy()
            )
        })?;
        if meta.file_type().is_symlink() {
            return Err(format!(
                "_repo/{} is a symlink",
                entry.file_name().to_string_lossy()
            ));
        }
        if meta.is_dir() && fs::symlink_metadata(p.join(".git")).is_ok() {
            contained_dir(&p, path)
                .map_err(|e| format!("_repo/{}: {e}", entry.file_name().to_string_lossy()))?;
            out.push(p);
        }
    }
    Ok(out)
}

/// The first path in the tree not owned by `uid`; these cannot be deleted.
fn foreign_path(path: &Path, uid: u32) -> std::io::Result<Option<PathBuf>> {
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.uid() != uid {
                return Ok(Some(entry.path()));
            }
            if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    Ok(None)
}

fn owned(path: &Path) -> Result<(), String> {
    match foreign_path(path, euid()) {
        Ok(None) => Ok(()),
        Ok(Some(found)) => Err(format!("{} is owned by another user", found.display())),
        Err(e) => Err(format!("cannot inspect tree: {e}")),
    }
}

/// The task id a scratch entry name maps to: `task-<id>*`, `task<id>*`,
/// `t<id>*`, or `<id>-<non-digit>*` (so dates like `2026-11-12` are not ids).
fn scratch_task(name: &str) -> Option<u64> {
    fn digits(s: &str) -> (&str, &str) {
        let end = s
            .bytes()
            .position(|b| !b.is_ascii_digit())
            .unwrap_or(s.len());
        s.split_at(end)
    }
    for prefix in ["task-", "task", "t"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            let (id, _) = digits(rest);
            if !id.is_empty() {
                return parse_id(id);
            }
        }
    }
    let (id, rest) = digits(name);
    let rest = rest.strip_prefix('-')?;
    if rest.is_empty() || rest.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    parse_id(id)
}

/// `pattern` with `*` matching any run of characters.
fn glob(pattern: &str, name: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == name,
        Some((head, tail)) => {
            let Some(rest) = name.strip_prefix(head) else {
                return false;
            };
            (0..=rest.len())
                .filter(|&i| rest.is_char_boundary(i))
                .any(|i| glob(tail, &rest[i..]))
        }
    }
}

/// What one walk of a tree (symlinks not followed) finds.
#[derive(Debug, Default, PartialEq)]
struct TreeStats {
    /// Allocated bytes.
    bytes: u64,
    /// Newest modification time of any entry, the root included.
    modified: i64,
    /// Newest access time of a regular file.
    read: i64,
    /// The first entry not owned by the walking user.
    foreign: Option<PathBuf>,
}

impl TreeStats {
    /// Seconds since last use at `now`; `reads` counts file reads as use.
    fn unused(&self, now: i64, reads: bool) -> i64 {
        let last = if reads {
            self.modified.max(self.read)
        } else {
            self.modified
        };
        (now - last).max(0)
    }
}

fn euid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

fn tree_stats(path: &Path) -> std::io::Result<TreeStats> {
    let uid = euid();
    let meta = fs::symlink_metadata(path)?;
    let mut stats = TreeStats {
        bytes: meta.blocks() * 512,
        modified: meta.mtime(),
        read: if meta.is_file() { meta.atime() } else { 0 },
        foreign: (meta.uid() != uid).then(|| path.to_path_buf()),
    };
    if !meta.is_dir() {
        return Ok(stats);
    }
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            // A directory we cannot list (mode 000 or not ours) blocks removal.
            Err(_) if stats.foreign.is_some() => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            let meta = entry.metadata()?;
            stats.bytes += meta.blocks() * 512;
            stats.modified = stats.modified.max(meta.mtime());
            if meta.is_file() {
                stats.read = stats.read.max(meta.atime());
            }
            if meta.uid() != uid {
                stats.foreign.get_or_insert_with(|| entry.path());
            } else if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    Ok(stats)
}

/// Stats of a tree, Err when another user owns part of it.
fn inspect(path: &Path) -> Result<TreeStats, String> {
    let stats = tree_stats(path).map_err(|e| format!("cannot inspect tree: {e}"))?;
    if let Some(found) = &stats.foreign {
        return Err(format!("{} is owned by another user", found.display()));
    }
    Ok(stats)
}

/// Removes `path`: a file or symlink, or a tree after giving each directory
/// `u+rwx` (Go module caches are read-only). Refuses a tree with an entry
/// owned by another user.
fn remove_tree(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).with_context(|| format!("stat {}", path.display()))?;
    if !meta.is_dir() {
        return fs::remove_file(path).with_context(|| format!("remove {}", path.display()));
    }
    if let Some(found) = tree_stats(path)?.foreign {
        bail!("{} is owned by another user", found.display());
    }
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mode = fs::symlink_metadata(&dir)?.permissions().mode();
        if mode & 0o700 != 0o700 {
            fs::set_permissions(&dir, fs::Permissions::from_mode(mode | 0o700))
                .with_context(|| format!("chmod u+rwx {}", dir.display()))?;
        }
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    fs::remove_dir_all(path).with_context(|| format!("remove {}", path.display()))
}

/// Paths in use: every readable process's working directory and open files,
/// and every bound unix socket (a live tmux or ssh-agent listens on one).
/// Processes of other users are unreadable and cannot use our trees.
#[derive(Default)]
struct OpenPaths {
    paths: Vec<PathBuf>,
    taken: Option<Instant>,
}

impl OpenPaths {
    fn scan() -> OpenPaths {
        let mut paths = Vec::new();
        for entry in fs::read_dir("/proc").into_iter().flatten().flatten() {
            if entry
                .file_name()
                .to_str()
                .and_then(|p| p.parse::<u32>().ok())
                .is_none()
            {
                continue;
            }
            let proc = entry.path();
            paths.extend(fs::read_link(proc.join("cwd")));
            for fd in fs::read_dir(proc.join("fd"))
                .into_iter()
                .flatten()
                .flatten()
            {
                if let Ok(target) = fs::read_link(fd.path()) {
                    if target.is_absolute() {
                        paths.push(target);
                    }
                }
            }
        }
        // Path is the 8th field; abstract sockets start with `@`.
        let sockets = fs::read_to_string("/proc/net/unix").unwrap_or_default();
        paths.extend(
            sockets
                .lines()
                .skip(1)
                .filter_map(|l| l.split_whitespace().nth(7))
                .filter(|p| p.starts_with('/'))
                .map(PathBuf::from),
        );
        paths.sort();
        paths.dedup();
        OpenPaths {
            paths,
            taken: Some(Instant::now()),
        }
    }

    /// The first open path inside `path`.
    fn inside(&self, path: &Path) -> Option<&Path> {
        let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        self.paths
            .iter()
            .find(|p| p.starts_with(&path))
            .map(PathBuf::as_path)
    }
}

/// `reason` followed by each note.
fn with_notes(reason: String, notes: Vec<String>) -> String {
    std::iter::once(reason)
        .chain(notes)
        .collect::<Vec<_>>()
        .join("; ")
}

/// The owning repository's common git dir, from the worktree's `.git` file.
fn common_dir(worktree: &Path) -> Option<PathBuf> {
    let dot_git = worktree.join(".git");
    if !fs::symlink_metadata(&dot_git).ok()?.is_file() {
        return None;
    }
    let text = fs::read_to_string(&dot_git).ok()?;
    let gitdir = worktree.join(text.trim().strip_prefix("gitdir:")?.trim());
    let common = match fs::read_to_string(gitdir.join("commondir")) {
        Ok(rel) => gitdir.join(rel.trim()),
        Err(_) => gitdir.parent()?.parent()?.to_path_buf(),
    };
    let common = common.canonicalize().ok()?;
    let inside = worktree
        .canonicalize()
        .map_or(true, |w| common.starts_with(w));
    (!inside).then_some(common)
}

fn git_in(common: &Path, args: &[&str], path: Option<&Path>) -> Result<()> {
    let mut command = crate::git::command()?;
    command.arg("-C").arg(common).args(args);
    if let Some(path) = path {
        command.arg(path);
    }
    let out = command.output_as(Program::Git).context("run git")?;
    ensure!(
        out.status.success(),
        "git {} in {} failed: {}",
        args.join(" "),
        common.display(),
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(())
}

const SUBMODULE_REMOVE_ERR: &str = "working trees containing submodules cannot be moved or removed";

/// Whether `worktree`'s gitdir has a `modules` directory (created when
/// submodules were initialized, and kept even after `submodule deinit`).
fn has_submodule_metadata(worktree: &Path) -> bool {
    let Ok(text) = fs::read_to_string(worktree.join(".git")) else {
        return false;
    };
    let Some(gitdir) = text.trim().strip_prefix("gitdir:").map(str::trim) else {
        return false;
    };
    fs::symlink_metadata(worktree.join(gitdir).join("modules")).is_ok_and(|m| m.is_dir())
}

/// Removes one worktree through its owning repository: tries `git worktree
/// remove` without `--force` first, and only falls back to single `--force`
/// (which still refuses locked worktrees) when Git refuses because of
/// submodules and a fresh safety re-check passes.
fn remove_worktree_git(worktree: &Path, common: &Path) -> Result<()> {
    match git_in(common, &["worktree", "remove"], Some(worktree)) {
        Ok(()) => Ok(()),
        Err(err) if format!("{err:#}").contains(SUBMODULE_REMOVE_ERR) => {
            let has_subs = has_submodule_metadata(worktree)
                || !initialized_submodules(worktree)
                    .map_err(anyhow::Error::msg)?
                    .is_empty();
            ensure!(has_subs, "{err:#}");
            if let Some(pid) = process_inside(worktree) {
                bail!("process {pid} is running inside");
            }
            check_checkout(worktree, "worktree").map_err(anyhow::Error::msg)?;
            owned(worktree).map_err(anyhow::Error::msg)?;
            git_in(common, &["worktree", "remove", "--force"], Some(worktree))
        }
        Err(err) => Err(err),
    }
}

/// `git worktree remove` without force (falling back to single `--force` only
/// for clean submodule worktrees after re-checking): nested dependency
/// worktrees first, then the worktree, then prune each owner.
fn remove(path: &Path, root: &Path) -> Result<String> {
    contained_dir(path, root).map_err(anyhow::Error::msg)?;
    let mut worktrees: Vec<(PathBuf, PathBuf)> = nested_checkouts(path)
        .map_err(anyhow::Error::msg)?
        .into_iter()
        .filter_map(|p| common_dir(&p).map(|common| (p, common)))
        .collect();
    let own = common_dir(path).context("not a registered git worktree")?;
    worktrees.push((path.to_path_buf(), own));
    for (worktree, common) in &worktrees {
        remove_worktree_git(worktree, common)?;
    }
    let mut owners: Vec<PathBuf> = worktrees.into_iter().map(|(_, c)| c).collect();
    owners.sort();
    owners.dedup();
    for common in &owners {
        git_in(common, &["worktree", "prune"], None)?;
    }
    let names: Vec<String> = owners.iter().map(|c| c.display().to_string()).collect();
    Ok(format!("removed; pruned {}", names.join(", ")))
}

fn under_pressure(free: u64, below_gib: u64) -> bool {
    free < below_gib.saturating_mul(1 << 30)
}

/// Whether `last` is unset or at least `interval` ago.
fn due(last: Option<Instant>, interval: Duration) -> bool {
    last.is_none_or(|t| t.elapsed() >= interval)
}

/// One step of a disk-pause episode, `(started_at, alerted)`: the next state
/// and whether to alert now.
fn alert_step(
    state: Option<(i64, bool)>,
    paused: bool,
    now: i64,
    after: i64,
) -> (Option<(i64, bool)>, bool) {
    if !paused {
        return (None, false);
    }
    let (since, alerted) = state.unwrap_or((now, false));
    (Some((since, alerted)), !alerted && now - since >= after)
}

fn read_episode(path: &Path) -> Option<(i64, bool)> {
    let text = fs::read_to_string(path).ok()?;
    let (since, alerted) = text.trim().split_once(' ')?;
    Some((since.parse().ok()?, alerted == "alerted"))
}

fn write_episode(path: &Path, since: i64, alerted: bool) -> Result<()> {
    let flag = if alerted { "alerted" } else { "waiting" };
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    fs::write(path, format!("{since} {flag}\n"))
        .with_context(|| format!("write {}", path.display()))
}

/// Whether admission is paused on disk, from an admission view
/// (`admission::view` or `GET /api/admission`); `None` when not known.
pub fn paused_on_disk(view: &Value) -> Option<bool> {
    // An enabled gate that has not sampled yet says nothing.
    if view["enabled"] == true && view["checked_at"].is_null() {
        return None;
    }
    let disk = view["signals"].as_array().is_some_and(|s| {
        s.iter()
            .any(|s| s["name"] == "disk" && s["level"] == "constrained")
    });
    view["admitting"]
        .as_bool()
        .map(|admitting| !admitting && disk)
}

fn trim_cache(argv: &[String]) -> Result<()> {
    let (bin, args) = argv.split_first().context("empty cache_trim command")?;
    let out = Command::new(bin)
        .args(args)
        .output_as(Program::Tool)
        .with_context(|| format!("run {bin}"))?;
    ensure!(
        out.status.success(),
        "{bin} failed: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(())
}

/// Default file for the disk-pause episode, next to the admission hold.
pub fn episode_path() -> PathBuf {
    admission::hold_path().with_file_name("housekeeping-disk-pause")
}

/// The result of one tick: decision and event lines, and whether none failed.
#[derive(Debug, Default)]
pub struct Tick {
    pub ok: bool,
    pub lines: Vec<Value>,
}

/// Housekeeping state across ticks.
pub struct Keeper {
    rules: Rules,
    client: Client,
    apply: bool,
    /// A one-off sweep (`axe housekeeping`): no hourly cadence.
    one_off: bool,
    last_sweep: Option<Instant>,
    last_trim: Option<Instant>,
    last_logs: Option<Instant>,
    episode: PathBuf,
    /// Task rows looked up during this tick; re-checks bypass it.
    tasks: RefCell<HashMap<u64, Result<TaskRow, String>>>,
    histories: RefCell<HashMap<u64, Result<History, String>>>,
    /// Whether the server answered this tick's batch read; else tasks are
    /// read one by one, as from a server without it.
    batch: Cell<bool>,
    open: RefCell<OpenPaths>,
}

impl Keeper {
    /// `client` reads tasks and, in apply mode, sends alert wakes.
    pub fn new(rules: Rules, client: Client, apply: bool) -> Keeper {
        Keeper {
            rules,
            client,
            apply,
            one_off: false,
            last_sweep: None,
            last_trim: None,
            last_logs: None,
            episode: episode_path(),
            tasks: RefCell::default(),
            histories: RefCell::default(),
            batch: Cell::default(),
            open: RefCell::default(),
        }
    }

    /// Sweeps on every tick instead of hourly while there is no pressure.
    pub fn one_off(mut self) -> Keeper {
        self.one_off = true;
        self
    }

    /// Keeps the disk-pause episode in `path` instead of [`episode_path`].
    pub fn with_episode(mut self, path: PathBuf) -> Keeper {
        self.episode = path;
        self
    }

    /// Reads the tasks a tick looks at in one request (more past
    /// [`TASK_STATES_MAX`]) into this tick's cache. An id left out stays
    /// unread and is read by itself. If the server does not answer (an older
    /// one has no such route), the rest of the tick reads one by one.
    fn read_ahead(&self, mut ids: Vec<u64>) {
        ids.retain(|id| i64::try_from(*id).is_ok());
        ids.sort_unstable();
        ids.dedup();
        self.batch.set(!ids.is_empty());
        for ids in ids.chunks(TASK_STATES_MAX) {
            match self.states(ids) {
                Ok(found) => self.tasks.borrow_mut().extend(found),
                Err(_) => return self.batch.set(false),
            }
        }
    }

    /// `GET /api/tasks/states`: a row or why there is none, for each id the
    /// server answered.
    fn states(&self, ids: &[u64]) -> Result<HashMap<u64, Result<TaskRow, String>>> {
        let list: Vec<String> = ids.iter().map(u64::to_string).collect();
        let found: TaskStates = self
            .client
            .get("/api/tasks/states", &[("ids", &list.join(","))])?;
        let missing = found.missing.into_iter().map(|id| {
            let why = format!("task lookup failed: task {id} not found");
            (id as u64, Err(why))
        });
        let rows = found.tasks.into_iter().map(|t| (t.id as u64, Ok(t.into())));
        Ok(rows.chain(missing).collect())
    }

    /// The task as the server has it now.
    fn task(&self, id: u64) -> Result<TaskRow, String> {
        if self.batch.get() && i64::try_from(id).is_ok() {
            return self
                .states(&[id])
                .map_err(|e| format!("task lookup failed: {e:#}"))?
                .remove(&id)
                .unwrap_or_else(|| Err("task lookup failed: no answer for it".into()));
        }
        let task: TaskRow = self
            .client
            .get(&format!("/api/tasks/{id}"), &[])
            .map_err(|e| format!("task lookup failed: {e:#}"))?;
        if task.id != id {
            return Err(format!("server returned task {}", task.id));
        }
        Ok(task)
    }

    /// The task row, cached for this tick unless `fresh`.
    fn task_row(&self, id: u64, fresh: bool) -> Result<TaskRow, String> {
        if !fresh {
            if let Some(found) = self.tasks.borrow().get(&id) {
                return found.clone();
            }
        }
        let found = self.task(id);
        self.tasks.borrow_mut().insert(id, found.clone());
        found
    }

    /// The history of `task`: as read with it, else from its event log,
    /// cached for this tick unless `fresh`.
    fn history(&self, task: &TaskRow, fresh: bool) -> Result<History, String> {
        if let Some(h) = &task.history {
            return Ok(h.clone());
        }
        let id = task.id;
        if !fresh {
            if let Some(found) = self.histories.borrow().get(&id) {
                return found.clone();
            }
        }
        let found = self
            .client
            .get::<Vec<Event>>(&format!("/api/tasks/{id}/events"), &[])
            .map(|events| History::of(&events))
            .map_err(|e| format!("events lookup failed: {e:#}"));
        self.histories.borrow_mut().insert(id, found.clone());
        found
    }

    /// An open path inside `path`, from a process scan of this tick, or of
    /// the last second when `fresh`.
    fn in_use(&self, path: &Path, fresh: bool) -> Result<(), String> {
        let mut open = self.open.borrow_mut();
        let max_age = if fresh { Duration::from_secs(1) } else { TICK };
        if open.taken.is_none_or(|t| t.elapsed() >= max_age) {
            *open = OpenPaths::scan();
        }
        match open.inside(path) {
            Some(p) => Err(format!("{} is in use by a process", p.display())),
            None => Ok(()),
        }
    }

    /// Runs `check` (cached lookups), and in apply mode again with fresh
    /// lookups right before `remove`.
    fn act(
        &self,
        check: impl Fn(bool) -> Result<String, String>,
        remove: impl FnOnce() -> Result<()>,
    ) -> (&'static str, String) {
        match check(false) {
            Err(reason) => ("retain", reason),
            Ok(reason) if !self.apply => ("would_delete", reason),
            Ok(_) => match check(true) {
                Err(reason) => ("retain", format!("re-check: {reason}")),
                Ok(reason) => match remove() {
                    Ok(()) => ("deleted", reason),
                    Err(e) => ("error", format!("{e:#}")),
                },
            },
        }
    }

    /// Stats of a tree we may remove: Err when another user owns part of it,
    /// a socket lives in it or a process uses it.
    fn removable(&self, path: &Path, fresh: bool) -> Result<TreeStats, String> {
        let stats = inspect(path)?;
        self.in_use(path, fresh)?;
        Ok(stats)
    }

    /// Rule A: scratch named for `id`. A done task's goes after `retention`;
    /// a blocked or escalated task's once idle and at least the size floor.
    fn evaluate_scratch(
        &self,
        tmp: &Tmp,
        path: &Path,
        id: u64,
        retention: u64,
        fresh: bool,
    ) -> Result<String, String> {
        let task = self.task_row(id, fresh)?;
        let held = if task.state == "done" {
            None
        } else {
            Some(task.idle_for(tmp.idle, unix_now())?)
        };
        let history = self.history(&task, fresh)?;
        if history.run_live {
            return Err("task has a live run".into());
        }
        let is_held = held.is_some();
        let reason = match held {
            None => {
                let age = history.done_age(unix_now())?;
                if age < retention as i64 {
                    return Err(format!("done {age}s ago, retention {retention}s"));
                }
                format!("done {age}s ago")
            }
            Some(reason) => reason,
        };
        let stats = self.removable(path, fresh)?;
        if is_held && stats.bytes < tmp.floor_bytes {
            return Err(format!(
                "{reason}; {} bytes, below the floor of {}",
                stats.bytes, tmp.floor_bytes
            ));
        }
        Ok(format!("{reason}, {} bytes", stats.bytes))
    }

    /// Rule B: a directory no task claims, unused for `stale`.
    fn evaluate_stale(&self, tmp: &Tmp, path: &Path, fresh: bool) -> Result<String, String> {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let shared = tmp.shared.iter().any(|p| glob(p, &name));
        let stats = tree_stats(path).map_err(|e| format!("cannot inspect tree: {e}"))?;
        let unused = stats.unused(unix_now(), shared);
        if unused < tmp.stale as i64 {
            return Err(format!("used {unused}s ago, stale {}s", tmp.stale));
        }
        let stats = self.removable(path, fresh)?;
        let kind = if shared { "shared cache" } else { "scratch" };
        Ok(format!("{kind} unused {unused}s, {} bytes", stats.bytes))
    }

    /// Rules A and B over the entries of `tmp.dir` this user owns.
    fn sweep_tmp(
        &self,
        tmp: &Tmp,
        retention: u64,
        under: bool,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> bool {
        let entries = match sorted_entries(&tmp.dir) {
            Ok(entries) => entries,
            Err(e) => {
                out.push(rule_line(
                    "tmp",
                    &tmp.dir,
                    None,
                    "error",
                    &format!("read: {e}"),
                ));
                return false;
            }
        };
        let uid = euid();
        let mut ok = true;
        let mut waiting = 0;
        for entry in entries {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let path = entry.path();
            // Other users' entries (root's sockets, systemd) are not ours.
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.uid() != uid || meta.file_type().is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(id) = scratch_task(&name) {
                let (decision, reason) = self.act(
                    |fresh| self.evaluate_scratch(tmp, &path, id, retention, fresh),
                    || remove_tree(&path),
                );
                ok &= decision != "error";
                out.push(rule_line("tmp_task", &path, Some(id), decision, &reason));
                continue;
            }
            if !meta.is_dir() {
                continue;
            }
            // Recently used directories say nothing; only stale ones get a line.
            let first = self.evaluate_stale(tmp, &path, false);
            if first.as_ref().is_err_and(|r| r.starts_with("used ")) {
                continue;
            }
            let (decision, reason) = if under {
                self.act(
                    |fresh| self.evaluate_stale(tmp, &path, fresh),
                    || remove_tree(&path),
                )
            } else if !self.one_off {
                // The node counts them instead of a line each hour.
                waiting += 1;
                continue;
            } else {
                match first {
                    Ok(r) => ("retain", format!("not under pressure; would go: {r}")),
                    Err(r) => ("retain", format!("not under pressure; {r}")),
                }
            };
            ok &= decision != "error";
            out.push(rule_line("tmp_stale", &path, None, decision, &reason));
        }
        if waiting > 0 {
            out.push(json!({"event": "tmp_stale", "under_pressure": false, "stale_dirs": waiting}));
        }
        ok
    }

    /// Rule C check for one build-output directory of task `id`'s worktree.
    fn evaluate_build(
        &self,
        bo: &BuildOutput,
        id: u64,
        dir: &Path,
        fresh: bool,
    ) -> Result<String, String> {
        let task = self.task_row(id, fresh)?;
        let history = self.history(&task, fresh)?;
        if history.run_live {
            return Err("task has a live run".into());
        }
        let reason = task.build_idle(&history, bo.idle, unix_now())?;
        let how = build_output_safe(dir)?;
        let stats = self.removable(dir, fresh)?;
        Ok(format!("{reason}, {how}, {} bytes", stats.bytes))
    }

    /// Rule C: build output under an idle task's worktree or run folder
    /// (`c.path`, minus its top-level entries named in `skip`), after its own
    /// decision retained it. Silent unless the task is idle and output exists;
    /// with `quiet`, also for output it keeps.
    #[allow(clippy::too_many_arguments)]
    fn sweep_build_output(
        &self,
        bo: &BuildOutput,
        c: &Candidate,
        skip: &[&str],
        quiet: bool,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> bool {
        let idle = || {
            self.task_row(c.task, false).is_ok_and(|t| {
                t.state != "in_progress"
                    && self
                        .history(&t, false)
                        .is_ok_and(|h| t.build_idle(&h, bo.idle, unix_now()).is_ok())
            })
        };
        // Already read with the batch: ask before walking the tree. Else the
        // walk comes first, so a tree without build output costs no request.
        if self.batch.get() && !idle() {
            return true;
        }
        let dirs = build_dirs(&c.path, &bo.names, skip);
        if dirs.is_empty() || !idle() {
            return true;
        }
        let mut ok = true;
        for dir in dirs {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let (decision, reason) = self.act(
                |fresh| self.evaluate_build(bo, c.task, &dir, fresh),
                || remove_tree(&dir),
            );
            ok &= decision != "error";
            if quiet && decision == "retain" {
                continue;
            }
            out.push(rule_line(
                "build_output",
                &dir,
                Some(c.task),
                decision,
                &reason,
            ));
        }
        ok
    }

    /// Rule D check: an entry of a cache root, unused for `unused`.
    fn evaluate_orphan(&self, o: &Orphans, path: &Path, fresh: bool) -> Result<String, String> {
        let stats = tree_stats(path).map_err(|e| format!("cannot inspect tree: {e}"))?;
        let unused = stats.unused(unix_now(), true);
        if unused < o.unused as i64 {
            return Err(format!("used {unused}s ago, unused {}s", o.unused));
        }
        let stats = self.removable(path, fresh)?;
        Ok(format!("unused {unused}s, {} bytes", stats.bytes))
    }

    /// Rule D: cache-root entries that no `task_paths` template claims.
    fn sweep_orphans(&self, o: &Orphans, stop: &AtomicBool, out: &mut Vec<Value>) -> bool {
        let uid = euid();
        let mut ok = true;
        for root in &o.roots {
            let entries = match sorted_entries(root) {
                Ok(entries) => entries,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    out.push(rule_line(
                        "orphan_cache",
                        root,
                        None,
                        "error",
                        &format!("read: {e}"),
                    ));
                    ok = false;
                    continue;
                }
            };
            for entry in entries {
                if stop.load(Ordering::SeqCst) {
                    return ok;
                }
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                let claimed = self
                    .rules
                    .task_paths
                    .iter()
                    .any(|t| t.dir == *root && t.task(&name).is_some());
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if claimed || meta.uid() != uid || meta.file_type().is_symlink() {
                    continue;
                }
                let (decision, reason) = self.act(
                    |fresh| self.evaluate_orphan(o, &path, fresh),
                    || remove_tree(&path),
                );
                ok &= decision != "error";
                out.push(rule_line("orphan_cache", &path, None, decision, &reason));
            }
        }
        ok
    }

    /// The done task's history and done age, Err unless done for `retention`.
    fn done_for(
        &self,
        task: &TaskRow,
        retention: u64,
        fresh: bool,
    ) -> Result<(History, i64), String> {
        if task.state != "done" {
            return Err(format!("task state is {:?}", task.state));
        }
        let history = self.history(task, fresh)?;
        let age = history.done_age(unix_now())?;
        if age < retention as i64 {
            return Err(format!("done {age}s ago, retention {retention}s"));
        }
        Ok((history, age))
    }

    /// Like `evaluate_run` for a task path: no git checks, since it holds only
    /// rebuildable output.
    fn evaluate_path(&self, c: &Candidate, retention: u64, fresh: bool) -> Result<String, String> {
        let meta = fs::symlink_metadata(&c.path).map_err(|e| format!("stat failed: {e}"))?;
        if !meta.is_dir() {
            return Err("not a real directory".into());
        }
        let task = self.task_row(c.task, fresh)?;
        let (history, age) = self.done_for(&task, retention, fresh)?;
        if history.run_live {
            return Err("task has a live run".into());
        }
        if let Some(pid) = process_inside(&c.path) {
            return Err(format!("process {pid} is running inside"));
        }
        owned(&c.path)?;
        Ok(format!("done {age}s ago"))
    }

    /// `Ok(reason)` when the task's run folder, in `runs`, may be deleted.
    fn evaluate_run(
        &self,
        c: &Candidate,
        runs: &Path,
        retention: u64,
        fresh: bool,
    ) -> Result<String, String> {
        contained_dir(&c.path, runs)?;
        let task = self.task_row(c.task, fresh)?;
        let (history, age) = self.done_for(&task, retention, fresh)?;
        let leftovers = self.rules.leftovers.map(|keep| (keep, age));
        let notes = run_safety_check(&c.path, &history, leftovers)?;
        if leftovers.is_some_and(|(keep, age)| age >= keep as i64) {
            // A leftover may be a file some process still writes.
            self.in_use(&c.path, fresh)?;
        }
        Ok(with_notes(format!("done {age}s ago"), notes))
    }

    fn decide_run(&self, c: &Candidate, runs: &Path, retention: u64) -> (&'static str, String) {
        match self.evaluate_run(c, runs, retention, false) {
            Err(reason) => ("retain", reason),
            Ok(reason) if !self.apply => ("would_delete", reason),
            Ok(_) => match self.evaluate_run(c, runs, retention, true) {
                Err(reason) => ("retain", format!("re-check: {reason}")),
                Ok(reason) => match remove_run(&c.path, runs) {
                    Ok(done) => ("deleted", format!("{reason}; {done}")),
                    Err(e) => ("error", format!("{e:#}")),
                },
            },
        }
    }

    /// `Ok(reason)` when the `.tmp` of a retained run folder may go: the
    /// folder's own gates (done for the retention, no live run, no process
    /// inside), and nothing in `.tmp` in use, foreign or unsaved.
    fn evaluate_run_tmp(
        &self,
        c: &Candidate,
        runs: &Path,
        retention: u64,
        fresh: bool,
    ) -> Result<String, String> {
        let tmp = c.path.join(".tmp");
        contained_dir(&c.path, runs)?;
        contained_dir(&tmp, &c.path)?;
        let task = self.task_row(c.task, fresh)?;
        let (history, age) = self.done_for(&task, retention, fresh)?;
        if history.run_live {
            return Err("task has a live run".into());
        }
        if let Some(pid) = process_inside(&c.path) {
            return Err(format!("process {pid} is running inside"));
        }
        let stats = self.removable(&tmp, fresh)?;
        let notes = check_checkouts(&tmp, &tmp)?.notes;
        Ok(with_notes(
            format!("done {age}s ago, {} bytes", stats.bytes),
            notes,
        ))
    }

    /// The `.tmp` of a run folder its own decision retained. Silent when
    /// there is none or the task is not done for `retention`: the folder's
    /// line says so.
    fn sweep_run_tmp(
        &self,
        c: &Candidate,
        runs: &Path,
        retention: u64,
        out: &mut Vec<Value>,
    ) -> bool {
        let tmp = c.path.join(".tmp");
        let done = || {
            let task = self.task_row(c.task, false)?;
            self.done_for(&task, retention, false)
        };
        if contained_dir(&c.path, runs).is_err()
            || fs::symlink_metadata(&tmp).is_err()
            || done().is_err()
        {
            return true;
        }
        let (decision, reason) = self.act(
            |fresh| self.evaluate_run_tmp(c, runs, retention, fresh),
            || {
                let found = check_checkouts(&tmp, &tmp).map_err(anyhow::Error::msg)?;
                remove_tree_and_prune(&tmp, &found.owners)
            },
        );
        out.push(rule_line("run_tmp", &tmp, Some(c.task), decision, &reason));
        decision != "error"
    }

    /// A decision line for each task run folder under the run root. A
    /// retained folder's `.tmp` gets its own; with `build_output`, its repo
    /// worktrees go through Rule C.
    fn sweep_runs(
        &self,
        runs: &Path,
        retention: u64,
        build_output: Option<&BuildOutput>,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> bool {
        let found = match run_folders(runs) {
            Ok(found) => found,
            Err(e) => {
                out.push(rule_line(
                    "run_folder",
                    runs,
                    None,
                    "error",
                    &format!("{e:#}"),
                ));
                return false;
            }
        };
        let mut ok = true;
        for c in found {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let (decision, reason) = self.decide_run(&c, runs, retention);
            ok &= decision != "error";
            out.push(rule_line(
                "run_folder",
                &c.path,
                Some(c.task),
                decision,
                &reason,
            ));
            if decision != "retain" {
                continue;
            }
            ok &= self.sweep_run_tmp(&c, runs, retention, out);
            if let Some(bo) = build_output {
                ok &= self.sweep_run_build_output(bo, &c, false, stop, out);
            }
        }
        ok
    }

    /// Rule C alone over every run folder, between full sweeps, so a done
    /// task's build output goes within a tick instead of the next hourly sweep.
    fn sweep_run_caches(
        &self,
        runs: &Path,
        bo: &BuildOutput,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> bool {
        let Ok(found) = run_folders(runs) else {
            return true;
        };
        let mut ok = true;
        for c in found {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            ok &= self.sweep_run_build_output(bo, &c, true, stop, out);
        }
        ok
    }

    /// Rule C over a retained run folder: its repo worktrees and whatever the
    /// task added beside them (a `CARGO_TARGET_DIR` at the root, `_repo/`
    /// checkouts), never the generated files.
    fn sweep_run_build_output(
        &self,
        bo: &BuildOutput,
        c: &Candidate,
        quiet: bool,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> bool {
        let skip: Vec<&str> = RUN_GENERATED
            .iter()
            .copied()
            .filter(|n| *n != "repos")
            .collect();
        self.sweep_build_output(bo, c, &skip, quiet, stop, out)
    }

    fn decide_path(&self, c: &Candidate, retention: u64) -> (&'static str, String) {
        match self.evaluate_path(c, retention, false) {
            Err(reason) => ("retain", reason),
            Ok(reason) if !self.apply => ("would_delete", reason),
            Ok(_) => match self.evaluate_path(c, retention, true) {
                Err(reason) => ("retain", format!("re-check: {reason}")),
                Ok(reason) => match fs::remove_dir_all(&c.path) {
                    Ok(()) => ("deleted", format!("{reason}; removed")),
                    Err(e) => ("error", format!("remove: {e}")),
                },
            },
        }
    }

    /// A decision line for each task-path entry of `dir`: entries matching one
    /// of `paths`, and entries starting with one of their prefixes but
    /// matching none (retained and reported with a null task).
    fn sweep_paths(
        &self,
        dir: &Path,
        paths: &[&TaskPath],
        retention: u64,
        stop: &AtomicBool,
        out: &mut Vec<Value>,
    ) -> Result<bool> {
        let entries = match sorted_entries(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(e).with_context(|| format!("read {}", dir.display())),
        };
        let mut ok = true;
        for entry in entries {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !paths.iter().any(|p| name.starts_with(&p.prefix)) {
                continue;
            }
            let path = entry.path();
            let Some(task) = paths.iter().find_map(|p| p.task(&name)) else {
                // An orphan-cache root reports these under its own rule.
                if self
                    .rules
                    .orphans
                    .as_ref()
                    .is_some_and(|o| o.roots.iter().any(|r| r == dir))
                {
                    continue;
                }
                let expected: Vec<&str> = paths.iter().map(|p| p.template.as_str()).collect();
                let reason = format!("no task id: expected {}", expected.join(" or "));
                out.push(path_line(&path, None, "retain", &reason));
                continue;
            };
            let c = Candidate { path, task };
            let (decision, reason) = self.decide_path(&c, retention);
            ok &= decision != "error";
            out.push(path_line(&c.path, Some(task), decision, &reason));
        }
        Ok(ok)
    }

    /// The server's session ids: `(resumable, known)` (`GET /api/sessions`).
    fn sessions(&self) -> Result<(HashSet<String>, HashSet<String>)> {
        let v: Value = self.client.get("/api/sessions", &[])?;
        let list = |key: &str| -> Result<HashSet<String>> {
            let ids = v[key]
                .as_array()
                .with_context(|| format!("no {key} session list (axe server too old?)"))?;
            Ok(ids
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect())
        };
        Ok((list("resumable")?, list("known")?))
    }

    /// `[housekeeping.logs]`: the run logs and session transcripts past the
    /// limits go, oldest first (`retention.rs`). A kind whose protection
    /// cannot be read (the node journal, the server's session list) is left
    /// alone for this sweep, as a failed task lookup retains: only a failed
    /// removal fails the tick.
    fn sweep_logs(&self, l: &Logs, stop: &AtomicBool, out: &mut Vec<Value>) -> bool {
        let mut ok = true;
        let mut skipped = Vec::new();
        let mut items = Vec::new();
        let running = match retention::unfinished_logs(&l.log_dir) {
            Ok(running) => {
                items.extend(retention::scan_logs(&l.log_dir));
                running
            }
            Err(e) => {
                skipped.push(format!("logs: {e:#}"));
                HashSet::new()
            }
        };
        let sessions = self
            .sessions()
            .and_then(|ids| Ok((ids, retention::login_roots(&l.cfg)?)));
        let (resumable, known) = match sessions {
            Ok((ids, roots)) => {
                items.extend(retention::scan_sessions(&roots));
                ids
            }
            Err(e) => {
                skipped.push(format!("sessions: {e:#}"));
                (HashSet::new(), HashSet::new())
            }
        };
        let protect = |i: &Item, fresh: bool| -> Option<String> {
            if retention::listed(i, &running) {
                return Some("its run is still going".into());
            }
            if let Some(s) = &i.session {
                if !known.contains(s) {
                    return Some("not a session of an axe run".into());
                }
                if resumable.contains(s) {
                    return Some("its session can still be resumed".into());
                }
            }
            i.paths.iter().find_map(|p| self.in_use(p, fresh).err())
        };
        let bytes: u64 = items.iter().map(|i| i.bytes).sum();
        let (mut deleted, mut freed, mut kept) = (0u64, 0u64, 0u64);
        for d in retention::plan(&items, &l.limits, unix_now(), |i| protect(i, false)) {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            let item = &items[d.index];
            let (decision, reason) = match d.keep {
                Some(keep) => ("retain", format!("{}; kept: {keep}", d.reason)),
                None if !self.apply => ("would_delete", d.reason),
                None => match item.restat() {
                    None => ("retain", "re-check: gone".to_string()),
                    Some(now) if now.modified > item.modified => {
                        ("retain", "re-check: modified since the scan".to_string())
                    }
                    Some(_) => match protect(item, true) {
                        Some(keep) => ("retain", format!("re-check: {keep}")),
                        None => match retention::remove(item) {
                            Ok(()) => ("deleted", d.reason),
                            Err(e) => ("error", format!("{e:#}")),
                        },
                    },
                },
            };
            match decision {
                "retain" => kept += 1,
                "error" => ok = false,
                _ => {
                    deleted += 1;
                    freed += item.bytes;
                }
            }
            out.push(json!({"kind": item.kind.name(), "path": item.paths[0],
                "session": item.session, "bytes": item.bytes, "decision": decision, "reason": reason}));
        }
        out.push(json!({"event": "log_retention", "apply": self.apply,
            "max_age_seconds": l.limits.max_age, "max_size_bytes": l.limits.max_size,
            "items": items.len(), "bytes": bytes, "deleted": deleted, "freed_bytes": freed,
            "kept_over_limit": kept, "skipped": skipped}));
        ok
    }

    /// Advances the episode file and wakes the bot once per episode. A failed
    /// wake is retried by the next tick; the key makes that idempotent.
    fn check_alert(&self, alert: &Alert, paused: bool, now: i64) -> Result<&'static str> {
        let (next, fire) = alert_step(read_episode(&self.episode), paused, now, alert.after);
        let Some((since, alerted)) = next else {
            match fs::remove_file(&self.episode) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => return Ok("clear"),
            }
        };
        if !fire {
            write_episode(&self.episode, since, alerted)?;
            return Ok(if alerted { "alerted" } else { "waiting" });
        }
        write_episode(&self.episode, since, false)?;
        let minutes = (now - since) / 60;
        let note = format!(
            "Housekeeping: task admission has been paused on disk for about {minutes} min. \
             Short retention and cache trim are already running; see the axe node journal."
        );
        let _: Value = self.client.send(
            "POST",
            &format!("/api/bots/{}/wakes", alert.bot),
            json!({"now": true, "note": note, "key": format!("housekeeping-disk-pause-{since}")}),
        )?;
        write_episode(&self.episode, since, true)?;
        Ok("fired")
    }

    /// The tasks a tick will look up: of run folders (between full sweeps only
    /// for `build_output`), task paths and scratch.
    fn candidates(&self, sweep: bool) -> Vec<u64> {
        let rules = &self.rules;
        let mut ids = Vec::new();
        if sweep || rules.build_output.is_some() {
            let found = rules.runs.iter().flat_map(|r| run_folders(r));
            ids.extend(found.flatten().map(|c| c.task));
        }
        if !sweep {
            return ids;
        }
        let names = |dir: &Path| {
            let entries = sorted_entries(dir).unwrap_or_default();
            entries
                .into_iter()
                .map(|e| e.file_name().to_string_lossy().into_owned())
        };
        for p in &rules.task_paths {
            ids.extend(names(&p.dir).filter_map(|n| p.task(&n)));
        }
        if let Some(tmp) = &rules.tmp {
            ids.extend(names(&tmp.dir).filter_map(|n| scratch_task(&n)));
        }
        ids
    }

    /// One tick. `admission` is the node's admission view, for the
    /// disk-pause alert; `None` skips the alert. Stops early once `stop` is set.
    pub fn tick(&mut self, admission: Option<&Value>, stop: &AtomicBool) -> Tick {
        let mut out = Tick {
            ok: true,
            lines: Vec::new(),
        };
        let rules = self.rules.clone();
        self.tasks.borrow_mut().clear();
        self.histories.borrow_mut().clear();
        self.batch.set(false);
        *self.open.borrow_mut() = OpenPaths::default();
        let mut under = false;
        let mut retention = rules.retention;
        // Task paths are rebuildable: under pressure they go as soon as the task is done.
        let mut path_retention = rules.retention;
        let mut sweep = true;
        if let Some(p) = &rules.pressure {
            match admission::LinuxProbe.disk_available(&p.path) {
                Err(e) => {
                    out.ok = false;
                    out.lines
                        .push(json!({"event": "pressure", "error": format!("{e:#}")}));
                }
                Ok(free) => {
                    under = under_pressure(free, p.free_below_gib);
                    if under {
                        retention = p.retention;
                        path_retention = 0;
                    } else if !self.one_off {
                        sweep = due(self.last_sweep, HOURLY);
                    }
                    out.lines.push(json!({"event": "pressure", "free_bytes": free, "under_pressure": under, "retention_seconds": retention, "sweep": sweep}));
                    if under
                        && !p.cache_trim.is_empty()
                        && (self.one_off || due(self.last_trim, HOURLY))
                    {
                        self.last_trim = Some(Instant::now());
                        for argv in &p.cache_trim {
                            let result = if self.apply { trim_cache(argv) } else { Ok(()) };
                            out.ok &= result.is_ok();
                            let outcome = match (&result, self.apply) {
                                (Err(e), _) => format!("error: {e:#}"),
                                (Ok(()), true) => "trimmed".to_string(),
                                (Ok(()), false) => "would_run".to_string(),
                            };
                            out.lines.push(
                                json!({"event": "cache_trim", "command": argv, "result": outcome}),
                            );
                        }
                    }
                }
            }
        }
        if let Some(l) = &rules.logs {
            if self.one_off || due(self.last_logs, HOURLY) {
                self.last_logs = Some(Instant::now());
                out.ok &= self.sweep_logs(l, stop, &mut out.lines);
            }
        }
        if let (Some(alert), Some(view), true) = (&rules.alert, admission, self.apply) {
            // An unknown status says nothing: the episode file stays.
            let outcome = match paused_on_disk(view) {
                Some(paused) => self.check_alert(alert, paused, unix_now()),
                None => Ok("unknown"),
            }
            .map_err(|e| format!("{e:#}"));
            out.ok &= outcome.is_ok();
            out.lines
                .push(json!({"event": "disk_pause_alert", "result": format!("{outcome:?}")}));
        }
        self.read_ahead(self.candidates(sweep));
        if !sweep {
            if let Some(bo) = &rules.build_output {
                for runs in &rules.runs {
                    out.ok &= self.sweep_run_caches(runs, bo, stop, &mut out.lines);
                }
            }
            return out;
        }
        if rules.pressure.is_some() {
            self.last_sweep = Some(Instant::now());
        }
        for runs in &rules.runs {
            out.ok &= self.sweep_runs(
                runs,
                retention,
                rules.build_output.as_ref(),
                stop,
                &mut out.lines,
            );
        }
        let mut dirs: Vec<&Path> = rules.task_paths.iter().map(|p| p.dir.as_path()).collect();
        dirs.sort();
        dirs.dedup();
        for dir in dirs {
            let paths: Vec<&TaskPath> = rules.task_paths.iter().filter(|p| p.dir == dir).collect();
            match self.sweep_paths(dir, &paths, path_retention, stop, &mut out.lines) {
                Err(e) => {
                    out.ok = false;
                    out.lines
                        .push(path_line(dir, None, "error", &format!("{e:#}")));
                }
                Ok(ok) => out.ok &= ok,
            }
        }
        if let Some(tmp) = &rules.tmp {
            out.ok &= self.sweep_tmp(tmp, path_retention, under, stop, &mut out.lines);
        }
        if let Some(o) = &rules.orphans {
            out.ok &= self.sweep_orphans(o, stop, &mut out.lines);
        }
        out
    }
}

/// Directories under `root` (not `root` itself) named one of `names` or
/// cache-tagged, not descending into them, `.git`, symlinks or the top-level
/// entries named in `skip`.
fn build_dirs(root: &Path, names: &[String], skip: &[&str]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in sorted_entries(&dir).unwrap_or_default() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            if !kind.is_dir() || name == ".git" {
                continue;
            }
            if dir == root && skip.iter().any(|s| name == *s) {
                continue;
            }
            let path = entry.path();
            if names.iter().any(|n| name == n.as_str()) || cache_tagged(&path) {
                out.push(path);
            } else {
                stack.push(path);
            }
        }
    }
    out.sort();
    out
}

/// The Cache Directory Tagging signature (<https://bford.info/cachedir/>).
/// Cargo writes it into every target directory, whatever the directory's name.
const CACHEDIR_SIGNATURE: &[u8; 43] = b"Signature: 8a477f597d28d172789f06886806bc55";

/// True when `dir` holds a regular `CACHEDIR.TAG` file that starts with the
/// signature: its owner declares it a rebuildable cache.
fn cache_tagged(dir: &Path) -> bool {
    let tag = dir.join("CACHEDIR.TAG");
    if !fs::symlink_metadata(&tag).is_ok_and(|m| m.is_file()) {
        return false;
    }
    let mut head = [0u8; 43];
    fs::File::open(&tag)
        .and_then(|mut f| f.read_exact(&mut head))
        .is_ok_and(|()| &head == CACHEDIR_SIGNATURE)
}

/// Ok with how `dir` qualifies as deletable build output: inside a git work
/// tree, git-ignored with nothing tracked; outside any, cache-tagged (a name
/// alone says too little there).
fn build_output_safe(dir: &Path) -> Result<&'static str, String> {
    let parent = dir.parent().ok_or("no parent")?;
    if in_work_tree(parent)? {
        git_ignored_untracked(dir)?;
        return Ok("git-ignored");
    }
    if cache_tagged(dir) {
        Ok("cache-tagged outside git")
    } else {
        Err("outside git and not cache-tagged".into())
    }
}

/// Whether `dir` lies inside a git work tree; Err when git cannot tell.
fn in_work_tree(dir: &Path) -> Result<bool, String> {
    // No checkout around it: no need to ask git, which may not be there.
    let real = dir
        .canonicalize()
        .map_err(|e| format!("canonicalize {}: {e}", dir.display()))?;
    if !real.ancestors().any(|d| d.join(".git").exists()) {
        return Ok(false);
    }
    let out = crate::git::command()
        .map_err(|e| e.to_string())?
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output_as(Program::Git)
        .map_err(|e| format!("run git: {e}"))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).trim() == "true");
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.contains("not a git repository") {
        return Ok(false);
    }
    Err(format!("git rev-parse failed: {}", stderr.trim()))
}

/// Ok when git ignores `dir` and tracks nothing inside it.
fn git_ignored_untracked(dir: &Path) -> Result<(), String> {
    let parent = dir.parent().ok_or("no parent")?;
    let name = dir.file_name().ok_or("no name")?;
    let out = crate::git::command()
        .map_err(|e| e.to_string())?
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(parent)
        .args(["check-ignore", "-q", "--"])
        .arg(name)
        .output_as(Program::Git)
        .map_err(|e| format!("run git: {e}"))?;
    match out.status.code() {
        Some(0) => {}
        Some(1) => return Err("not ignored by git".into()),
        _ => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("git check-ignore failed: {}", stderr.trim()));
        }
    }
    let mut parent_name = PathBuf::from(name);
    parent_name.push("");
    let tracked = git_output(parent, &["ls-files", "--", &parent_name.to_string_lossy()])?;
    if let Some(first) = tracked.lines().next() {
        return Err(format!("git tracks {first}"));
    }
    Ok(())
}

fn rule_line(kind: &str, path: &Path, task: Option<u64>, decision: &str, reason: &str) -> Value {
    json!({"kind": kind, "path": path, "task": task, "decision": decision, "reason": reason})
}

fn path_line(path: &Path, task: Option<u64>, decision: &str, reason: &str) -> Value {
    json!({"kind": "cache", "path": path, "task": task, "decision": decision, "reason": reason})
}

fn print(tick: &Tick) {
    for l in &tick.lines {
        println!("{l}");
    }
}

/// The node's lines for one tick, to the process log (`log.rs`): what
/// changed, failed or is under pressure. Lines that report no change are
/// left out ([`is_quiet`]); `axe housekeeping --dry-run` still prints them.
fn log_tick(tick: &Tick) {
    for l in tick.lines.iter().filter(|l| !is_quiet(l)) {
        if l["decision"] == "error" {
            crate::warn!("{l}");
        } else {
            crate::info!("{l}");
        }
    }
}

/// A kept file, a pressure check with room to spare, a disk-pause alert
/// with nothing to report, or a log sweep that deleted nothing.
fn is_quiet(line: &Value) -> bool {
    let no_error = line.get("error").is_none();
    line["decision"] == "retain"
        || (line["event"] == "pressure" && line["under_pressure"] == false && no_error)
        || (line["event"] == "disk_pause_alert" && line["result"] == r#"Ok("clear")"#)
        || (line["event"] == "log_retention"
            && line["deleted"] == 0
            && line["skipped"].as_array().is_none_or(|s| s.is_empty()))
}

/// `axe housekeeping --dry-run`: one sweep that prints every decision.
/// Returns whether no step failed.
pub fn once(cfg: &Config, client: Client) -> Result<bool> {
    let rules = Rules::new(cfg)?;
    let mut keeper = Keeper::new(rules, client, false).one_off();
    let tick = keeper.tick(None, &AtomicBool::new(false));
    print(&tick);
    Ok(tick.ok)
}

/// Starts the node's housekeeping thread, which removes what the rules
/// allow (`axe housekeeping --dry-run` only reports). It ticks every
/// [`TICK`] until `stop` is set.
pub fn start(
    cfg: &Config,
    client: Client,
    admission: admission::Handle,
    stop: Arc<AtomicBool>,
) -> Result<JoinHandle<()>> {
    let rules = Rules::new(cfg)?;
    let logs = rules.logs.as_ref().map(|l| {
        format!(
            "{} logs and sessions past max age {:?}s, max size {:?} bytes",
            l.log_dir.display(),
            l.limits.max_age,
            l.limits.max_size
        )
    });
    crate::info!(
        "axe node: housekeeping every {}s, retention {}s, run folders under {}; {}",
        TICK.as_secs(),
        rules.retention,
        rules
            .runs
            .iter()
            .map(|r| r.display().to_string())
            .collect::<Vec<_>>()
            .join(" and "),
        logs.as_deref().unwrap_or("[housekeeping.logs] off")
    );
    let mut keeper = Keeper::new(rules, client, true);
    let handle = std::thread::Builder::new()
        .name("housekeeping".into())
        .spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let view = admission::view(&admission);
                crate::telemetry::job(Job::NodeHousekeeping, || {
                    log_tick(&keeper.tick(Some(&view), &stop))
                });
                let end = Instant::now() + TICK;
                while !stop.load(Ordering::SeqCst) && Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        })?;
    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_node_log_leaves_out_lines_that_report_no_change() {
        let p = Path::new("/w/task-1--work");
        assert!(is_quiet(&path_line(p, Some(1), "retain", "busy")));
        assert!(!is_quiet(&path_line(p, Some(1), "deleted", "done")));
        assert!(!is_quiet(&path_line(p, Some(1), "error", "EPERM")));
        let pressure =
            |under| json!({"event": "pressure", "free_bytes": 1, "under_pressure": under});
        assert!(is_quiet(&pressure(false)));
        assert!(!is_quiet(&pressure(true)));
        assert!(!is_quiet(&json!({"event": "pressure", "error": "statvfs"})));
        let alert = |r: &str| json!({"event": "disk_pause_alert", "result": r});
        assert!(is_quiet(&alert(r#"Ok("clear")"#)));
        assert!(!is_quiet(&alert(r#"Ok("fired")"#)));
        assert!(!is_quiet(&alert(r#"Err("boom")"#)));
        let logs = |deleted, skipped: Value| json!({"event": "log_retention", "deleted": deleted, "skipped": skipped});
        assert!(is_quiet(&logs(0, json!([]))));
        assert!(!is_quiet(&logs(3, json!([]))));
        assert!(!is_quiet(&logs(0, json!(["/x: busy"]))));
    }

    #[test]
    fn task_path_names() {
        let p = TaskPath::parse("/c/task-{id}-target", &[PathBuf::from("/w/.runs")]).unwrap();
        assert_eq!(p.task("task-508-target"), Some(508));
        for name in [
            "task-target",
            "task--target",
            "task-08-target",
            "task-0-target",
            "task-x-target",
            "task-5",
            "taskx-target",
            "task-5--work",
        ] {
            assert_eq!(p.task(name), None, "{name}");
        }
        let scratch = TaskPath::parse("/tmp/axe-task-{id}", &[PathBuf::from("/w/.runs")]).unwrap();
        assert_eq!(scratch.task("axe-task-12"), Some(12));
        assert_eq!(scratch.task("axe-task-12.x"), None);
    }

    #[test]
    fn scratch_names_map_to_tasks() {
        for (name, id) in [
            ("t757", 757),
            ("t671cache2", 671),
            ("t604-reczz28Y.eKSK", 604),
            ("t5_list.json", 5),
            ("task152-m2", 152),
            ("task-12-run", 12),
            ("task-12", 12),
            ("502-build.log", 502),
            ("502-lark", 502),
        ] {
            assert_eq!(scratch_task(name), Some(id), "{name}");
        }
        for name in [
            "2026-09-26-0020-plan.html",
            "502-",
            "502",
            "t07",
            "t0",
            "tsx-1000",
            "tmp.KGRcEZcOfj",
            "tmux-1000",
            "axe-rehearsal-574",
            "node-compile-cache",
        ] {
            assert_eq!(scratch_task(name), None, "{name}");
        }
    }

    #[test]
    fn glob_star() {
        assert!(glob("tsx-*", "tsx-1000"));
        assert!(glob("tsx-*", "tsx-"));
        assert!(glob("gh-cli-cache", "gh-cli-cache"));
        assert!(glob("*-of-*", "pytest-of-harvis"));
        assert!(!glob("tsx-*", "xtsx-1"));
        assert!(!glob("gh-cli-cache", "gh-cli-cache2"));
    }

    #[test]
    fn tree_stats_and_remove_read_only_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let tree = tmp.path().join("tree");
        fs::create_dir_all(tree.join("a/b")).unwrap();
        fs::write(tree.join("a/b/f"), vec![1u8; 10000]).unwrap();
        fs::set_permissions(tree.join("a/b"), fs::Permissions::from_mode(0o555)).unwrap();
        fs::set_permissions(tree.join("a"), fs::Permissions::from_mode(0o500)).unwrap();
        let stats = tree_stats(&tree).unwrap();
        assert!(stats.bytes >= 10000, "{stats:?}");
        assert_eq!(stats.foreign, None);
        assert!(stats.modified > 0 && stats.read > 0);
        remove_tree(&tree).unwrap();
        assert!(!tree.exists());
        let file = tmp.path().join("f");
        fs::write(&file, "x").unwrap();
        remove_tree(&file).unwrap();
        assert!(!file.exists());
    }

    #[test]
    fn idle_needs_a_held_status_and_age() {
        let row = |state: &str, status: &str, at: &str| TaskRow {
            id: 1,
            state: state.into(),
            status: status.into(),
            updated_at: at.into(),
            history: None,
        };
        let now = OffsetDateTime::parse("2026-11-12T12:00:00Z", &Rfc3339)
            .unwrap()
            .unix_timestamp();
        let two_h = "2026-11-12T10:00:00Z";
        assert!(row("pending", "blocked", two_h).idle_for(3600, now).is_ok());
        assert!(row("blocked", "", two_h).idle_for(3600, now).is_ok());
        assert!(row("escalated", "escalated", two_h)
            .idle_for(3600, now)
            .is_ok());
        assert!(row("done", "done", two_h).idle_for(3600, now).is_ok());
        assert!(row("done", "done", two_h).idle_for(7201, now).is_err());
        assert!(row("pending", "pending", two_h).idle_for(0, now).is_err());
        assert!(row("in_progress", "in_progress", two_h)
            .idle_for(0, now)
            .is_err());
        assert!(row("blocked", "blocked", "garbage")
            .idle_for(0, now)
            .is_err());
    }

    #[test]
    fn build_idle_counts_from_the_last_run_of_any_task_not_in_progress() {
        let row = |state: &str, status: &str| TaskRow {
            id: 1,
            state: state.into(),
            status: status.into(),
            updated_at: "2026-11-12T11:59:00Z".into(),
            history: None,
        };
        let run = |kind: &str, at: &str| Event {
            at: at.into(),
            kind: kind.into(),
            to_value: None,
        };
        let now = OffsetDateTime::parse("2026-11-12T12:00:00Z", &Rfc3339)
            .unwrap()
            .unix_timestamp();
        let old = [
            run("run_start", "2026-11-12T09:00:00Z"),
            run("run_end", "2026-11-12T10:00:00Z"),
        ];
        let recent = [
            run("run_end", "2026-11-12T10:00:00Z"),
            run("run_start", "2026-11-12T11:30:00Z"),
            run("run_end", "2026-11-12T11:40:00Z"),
        ];
        let (old, recent) = (History::of(&old), History::of(&recent));
        let never = History::default();
        // Ready, waiting, blocked, escalated: the last run counts, not updated_at.
        for (state, status) in [
            ("pending", "pending"),
            ("pending", "blocked"),
            ("blocked", "blocked"),
            ("escalated", "escalated"),
        ] {
            let ok = row(state, status).build_idle(&old, 3600, now);
            assert!(
                ok.as_ref().is_ok_and(|r| r.contains("since last run")),
                "{ok:?}"
            );
            assert!(row(state, status).build_idle(&recent, 3600, now).is_err());
        }
        // Never ran: updated_at counts.
        assert!(row("pending", "pending")
            .build_idle(&never, 3600, now)
            .is_err());
        assert!(row("pending", "pending")
            .build_idle(&never, 60, now)
            .is_ok());
        // Done goes at once; in progress never.
        assert!(row("done", "done").build_idle(&recent, 3600, now).is_ok());
        assert!(row("in_progress", "in_progress")
            .build_idle(&old, 0, now)
            .is_err());
    }

    #[test]
    fn task_path_templates_are_checked() {
        let w = &[PathBuf::from("/w/.runs")];
        for bad in [
            "/c/task-target",
            "/c/{id}-target",
            "/c/{id}/target",
            "/c/task-{id}-{id}",
            "relative/task-{id}",
            "/w/.runs/task-{id}",
        ] {
            assert!(TaskPath::parse(bad, w).is_err(), "{bad}");
        }
    }

    fn event(kind: &str, to: &str, at: &str) -> Event {
        Event {
            kind: kind.into(),
            to_value: Some(to.into()),
            at: at.into(),
        }
    }

    #[test]
    fn latest_done_event_wins() {
        let now = OffsetDateTime::parse("2026-10-30T00:00:00Z", &Rfc3339)
            .unwrap()
            .unix_timestamp();
        let events = vec![
            event("state", "done", "2026-10-01T00:00:00Z"),
            event("state", "pending", "2026-10-02T00:00:00Z"),
            event("state", "done", "2026-10-29T23:00:00Z"),
            event("note", "done", "2026-10-29T23:59:00Z"),
        ];
        assert_eq!(History::of(&events).done_age(now), Ok(3600));
        assert!(History::of(&events[1..2]).done_age(now).is_err());
        assert_eq!(
            History::of(&[event("state", "done", "2027-01-01T00:00:00Z")]).done_age(now),
            Ok(0)
        );
    }

    #[test]
    fn live_run_is_latest_start_without_end() {
        let at = "2026-10-01T00:00:00Z";
        let start = || event("run_start", "c", at);
        let end = || event("run_end", "c", at);
        let run_is_live = |events: &[Event]| History::of(events).run_live;
        assert!(!run_is_live(&[]));
        assert!(run_is_live(&[start()]));
        assert!(!run_is_live(&[start(), end()]));
        assert!(run_is_live(&[start(), end(), start()]));
        assert!(run_is_live(&[start(), event("state", "done", at)]));
    }

    #[test]
    fn pressure_switches_strictly_below_threshold() {
        const GIB: u64 = 1 << 30;
        assert!(under_pressure(30 * GIB - 1, 30));
        assert!(!under_pressure(30 * GIB, 30), "boundary is not pressure");
        assert!(!under_pressure(30 * GIB + 1, 30));
        assert!(!under_pressure(0, 0));
    }

    #[test]
    fn alert_fires_once_per_episode() {
        // Not paused: no episode.
        assert_eq!(alert_step(None, false, 100, 900), (None, false));
        // First sighting starts the clock.
        assert_eq!(
            alert_step(None, true, 100, 900),
            (Some((100, false)), false)
        );
        // Just before and at the deadline.
        let waiting = Some((100, false));
        assert_eq!(alert_step(waiting, true, 999, 900), (waiting, false));
        assert_eq!(alert_step(waiting, true, 1000, 900), (waiting, true));
        // Already alerted stays quiet however long it lasts.
        let alerted = Some((100, true));
        assert_eq!(alert_step(alerted, true, 99_999, 900), (alerted, false));
        // Clearing ends the episode; the next pause starts over.
        assert_eq!(alert_step(alerted, false, 2000, 900), (None, false));
        assert_eq!(
            alert_step(None, true, 3000, 900),
            (Some((3000, false)), false)
        );
    }

    #[test]
    fn missing_or_old_stamp_is_due() {
        assert!(due(None, HOURLY));
        assert!(!due(Some(Instant::now()), HOURLY));
        assert!(due(Some(Instant::now()), Duration::ZERO));
    }

    #[test]
    fn disk_pause_from_admission_view() {
        let view = |admitting: Value, disk: &str, checked: Value| {
            json!({"enabled": true, "admitting": admitting, "checked_at": checked,
                   "signals": [{"name": "disk", "level": disk}, {"name": "memory", "level": "clear"}]})
        };
        let at = json!("2026-11-10T00:00:00Z");
        assert_eq!(
            paused_on_disk(&view(json!(false), "constrained", at.clone())),
            Some(true)
        );
        assert_eq!(
            paused_on_disk(&view(json!(false), "clear", at.clone())),
            Some(false)
        );
        assert_eq!(
            paused_on_disk(&view(json!(true), "clear", at.clone())),
            Some(false)
        );
        assert_eq!(paused_on_disk(&view(Value::Null, "constrained", at)), None);
        // Not sampled yet: unknown, so a restart does not end an episode.
        assert_eq!(
            paused_on_disk(&view(json!(false), "constrained", Value::Null)),
            None
        );
        // No [resources]: admitting, never a disk pause.
        let off = json!({"enabled": false, "admitting": true, "checked_at": null, "signals": []});
        assert_eq!(paused_on_disk(&off), Some(false));
    }

    #[test]
    fn foreign_path_finds_other_owner() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("sub")).unwrap();
        fs::write(tmp.path().join("sub/file"), "x").unwrap();
        let uid = unsafe { libc::geteuid() };
        assert_eq!(foreign_path(tmp.path(), uid).unwrap(), None);
        assert!(foreign_path(tmp.path(), uid + 1).unwrap().is_some());
    }

    #[test]
    fn common_dir_from_git_file() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let admin = tmp.join("repo/.git/worktrees/wt");
        fs::create_dir_all(&admin).unwrap();
        let wt = tmp.join("wt");
        fs::create_dir(&wt).unwrap();
        fs::write(wt.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        assert_eq!(common_dir(&wt), Some(tmp.join("repo/.git")));
        fs::write(admin.join("commondir"), "../..\n").unwrap();
        assert_eq!(common_dir(&wt), Some(tmp.join("repo/.git")));
        fs::write(wt.join(".git"), "garbage").unwrap();
        assert_eq!(common_dir(&wt), None);
        fs::remove_file(wt.join(".git")).unwrap();
        assert_eq!(common_dir(&wt), None);
    }

    #[test]
    fn contained_dir_rejects_outside_root_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let root = tmp.join("runs");
        let child = root.join("task-1");
        let outside = tmp.join("outside");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir_all(&outside).unwrap();

        assert_eq!(contained_dir(&child, &root).unwrap(), child);
        assert!(contained_dir(&root, &root).is_err());
        assert!(contained_dir(&outside, &root).is_err());

        let link = root.join("task-2");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(contained_dir(&link, &root).is_err());

        // Direct removal calls also refuse paths outside their managed root.
        assert!(remove(&outside, &root).is_err());
        assert!(remove_run(&outside, &root).is_err());
        assert!(outside.is_dir());
    }

    #[test]
    fn rules_from_config() {
        let cfg = Config::parse(
            "workspace_root = \"/w\"\n[housekeeping]\ntask_paths = [\"/c/task-{id}-target\"]\n\
             [housekeeping.pressure]\nfree_below_gib = 30\ncache_trim = [[\"/bin/true\"]]\n\
             [housekeeping.alert]\nbot = \"ops\"\n",
        )
        .unwrap();
        let r = Rules::new(&cfg).unwrap();
        assert_eq!(r.runs, [PathBuf::from("/w/.runs")]);
        assert_eq!((r.retention, r.leftovers), (21600, None));
        let p = r.pressure.unwrap();
        assert_eq!((p.path, p.retention), (PathBuf::from("/w"), 3600));
        assert_eq!(r.alert.unwrap().after, 900);
        let cfg = Config::parse(
            "workspace_root = \"/w\"\n[housekeeping]\nleftover_retention = \"3d\"\n\
             [housekeeping.build_output]\n[housekeeping.tmp]\n\
             [housekeeping.orphan_caches]\nroots = [\"/c\"]\n",
        )
        .unwrap();
        let r = Rules::new(&cfg).unwrap();
        assert_eq!(r.leftovers, Some(259200));
        let b = r.build_output.unwrap();
        assert_eq!(b.idle, 3600);
        assert_eq!(b.names, ["target", "node_modules", ".next", "out"]);
        let t = r.tmp.unwrap();
        assert_eq!(
            (t.dir, t.idle, t.floor_bytes, t.stale),
            (PathBuf::from("/tmp"), 3600, 1 << 30, 172800)
        );
        assert!(t.shared.iter().any(|p| p == "node-compile-cache"));
        let o = r.orphans.unwrap();
        assert_eq!((o.roots, o.unused), (vec![PathBuf::from("/c")], 604800));
        for bad in [
            "[housekeeping]\nretention = \"soon\"\n",
            "[housekeeping]\nextra = 1\n",
            "[housekeeping]\nleftover_retention = \"soon\"\n",
            "[housekeeping]\nretention = \"1h\"\n[housekeeping.pressure]\nfree_below_gib = 1\nretention = \"2h\"\n",
            "[housekeeping.pressure]\nfree_below_gib = 1\ncache_trim = [[\"go\"]]\n",
            "[housekeeping]\ntask_paths = [\"/c/target\"]\n",
            "[housekeeping.alert]\nbot = \"\"\n",
            "[housekeeping.build_output]\nnames = []\n",
            "[housekeeping.build_output]\nnames = [\"a/b\"]\n",
            "[housekeeping.build_output]\nnames = [\".git\"]\n",
            "[housekeeping.tmp]\ndir = \"tmp\"\n",
            "workspace_root = \"/w\"\n[housekeeping.tmp]\ndir = \"/w\"\n",
            "[housekeeping.tmp]\nstale = \"soon\"\n",
            "workspace_root = \"/w\"\n[housekeeping.orphan_caches]\nroots = [\"/w/.runs/p\"]\n",
            "[housekeeping.orphan_caches]\nroots = [\"cache\"]\n",
            "[housekeeping.orphan_caches]\n",
        ] {
            assert!(Config::parse(bad).is_err(), "{bad}");
        }
    }
}
