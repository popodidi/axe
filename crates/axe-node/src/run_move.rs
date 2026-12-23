//! Moves a bot's run folder to the run root the node uses now
//! (`axe_core::run_roots`), just before the bot's next run.
//!
//! The folder holds git worktrees, which git knows by their path. One move:
//!
//! 1. write [`MARK`] in the folder: what moves and each worktree's state;
//! 2. lock the worktrees, so no `git worktree prune` drops one whose path is
//!    out of date;
//! 3. rename the folder (one step: it is in one place or the other, with
//!    everything in it);
//! 4. `git worktree repair`;
//! 5. check each worktree against its state before;
//! 6. unlock them and remove the mark.
//!
//! A failure before the rename leaves everything where it was; one after it
//! renames the folder back and repairs it there. A node that stops halfway
//! leaves the mark, wherever the folder is: [`finish`] completes the repair
//! at the next start or run. Two folders are never merged. Task folders do
//! not move.
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, ensure, Context, Result};
use axe_core::run_roots::{self, real, RunRoots};
use serde::{Deserialize, Serialize};

use crate::worktree::{git, git_timeout};

/// The file in a run folder that says a move of it is not over.
pub const MARK: &str = ".axe-move.json";

/// How the lock reason of a worktree this module locked starts; one locked
/// by someone else stays locked.
const LOCK: &str = "axe is moving this run folder";

/// `git status` of a large worktree, with nothing cached.
const STATUS_TIMEOUT: Duration = Duration::from_secs(180);

/// Not searched for checkouts; one of the node's clones with a worktree in
/// such a folder is still found by the clone's own list ([`trees`]).
const SKIP: [&str; 3] = [".git", "node_modules", "target"];

/// The steps of a move, for tests that stop at one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Marked,
    Locked,
    Renamed,
    Repaired,
    Checked,
    Unlocked,
    RenamedBack,
    RepairedBack,
}

/// Called after each step; `false` ends the move there, as a kill would.
type Go<'a> = &'a dyn Fn(Step) -> bool;

/// A checkout in the folder, or a worktree elsewhere of a clone in it. Paths
/// are as they were before the move; [`Mark::at`] gives them as they are.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Tree {
    path: PathBuf,
    /// The repository's git directory.
    common: PathBuf,
    /// A linked worktree's own git directory; none for a clone.
    admin: Option<PathBuf>,
    state: State,
}

/// What a move must not change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct State {
    head: String,
    branch: String,
    /// `git status`, untracked files included.
    status: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Mark {
    from: PathBuf,
    to: PathBuf,
    trees: Vec<Tree>,
}

/// Where a bot's folder is now, and what to tell about it.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Placed {
    pub dir: PathBuf,
    pub moved_from: Option<PathBuf>,
    /// Why the folder is not where it should be.
    pub note: Option<String>,
}

/// Puts the run folder of the bot keyed by `home` in the current run root,
/// when it is in another and nobody works in it: `in_use` names the service
/// or run that does (the move waits for a later run). `clones`: the node's
/// clones, whose worktrees may be in the folder. Never fails: the bot runs
/// in [`Placed::dir`] whatever happened.
pub fn place_bot(
    roots: &RunRoots,
    home: &str,
    in_use: &dyn Fn(&Path) -> Option<String>,
    clones: &[PathBuf],
) -> Placed {
    place(roots, home, in_use, clones, &|_| true)
}

fn place(
    roots: &RunRoots,
    home: &str,
    in_use: &dyn Fn(&Path) -> Option<String>,
    clones: &[PathBuf],
    go: Go,
) -> Placed {
    let name = format!("bot-{home}");
    let _moving = run_roots::hold();
    let dir = || roots.dir(&name);
    let at = dir();
    let user = in_use(&at);
    if let Err(e) = finish_at(&at, user.is_none(), go) {
        return Placed {
            dir: dir(),
            note: Some(format!(
                "an interrupted move of {} is not finished: {e:#}",
                at.display()
            )),
            ..Default::default()
        };
    }
    // Finishing may have put it back.
    let at = dir();
    let to = roots.current().join(&name);
    let found = roots.found(&name);
    if found.len() > 1 {
        let others: Vec<String> = found
            .iter()
            .filter(|p| **p != at)
            .map(|p| p.display().to_string())
            .collect();
        return Placed {
            note: Some(format!(
                "bot {home} has more than one run folder and works in {}; nothing was merged: \
                 look at {} and remove or rename what is not needed",
                at.display(),
                others.join(" and ")
            )),
            dir: at,
            ..Default::default()
        };
    }
    if found.is_empty() || at == to {
        return Placed {
            dir: at,
            ..Default::default()
        };
    }
    if let Some(user) = user {
        return Placed {
            note: Some(format!(
                "{} moves to {} at a later run: {user} uses it",
                at.display(),
                to.display()
            )),
            dir: at,
            ..Default::default()
        };
    }
    match move_folder(&at, &to, clones, go) {
        Ok(()) => Placed {
            dir: to,
            moved_from: Some(at),
            note: None,
        },
        Err(e) => {
            // Where it is by now, not where it should be.
            let dir = dir();
            Placed {
                note: Some(format!(
                    "could not move {} to {}: {e:#}; the bot works in {}",
                    at.display(),
                    to.display(),
                    dir.display()
                )),
                dir,
                ..Default::default()
            }
        }
    }
}

/// Finishes the moves a stopped node left halfway in any of `roots`, before
/// anything uses the folders. Returns what could not be finished.
pub fn finish_all(roots: &RunRoots) -> Vec<String> {
    let _moving = run_roots::hold();
    let mut notes = Vec::new();
    for root in roots.all() {
        for e in std::fs::read_dir(root).into_iter().flatten().flatten() {
            if let Err(e) = finish_at(&e.path(), true, &|_| true) {
                notes.push(format!("{e:#}"));
            }
        }
    }
    notes
}

/// Finishes an interrupted move of the folder at `dir`, if there is one:
/// repairs its worktrees where it is; when that does not work and `free`
/// (nobody uses it), where it came from.
fn finish_at(dir: &Path, free: bool, go: Go) -> Result<()> {
    let file = dir.join(MARK);
    let text = match std::fs::read(&file) {
        Ok(t) => t,
        Err(_) => return Ok(()),
    };
    let mark: Mark =
        serde_json::from_slice(&text).with_context(|| format!("read {}", file.display()))?;
    let dir = real(dir);
    // The files may have changed since; the links must be right.
    match mark.settle(&dir, false) {
        Ok(()) => mark.close(&dir),
        Err(e) if free && dir == mark.to && std::fs::symlink_metadata(&mark.from).is_err() => {
            mark.back(go).with_context(|| format!("{e:#}"))
        }
        Err(e) => Err(e),
    }
}

/// Moves the folder `from` to `to`, which does not exist. On an error the
/// folder is at `from` again, repaired; if that failed too its [`MARK`]
/// stays and the error says so.
fn move_folder(from: &Path, to: &Path, clones: &[PathBuf], go: Go) -> Result<()> {
    let (from, to) = (real(from), real(to));
    ensure!(
        std::fs::symlink_metadata(&to).is_err(),
        "{} exists",
        to.display()
    );
    ensure!(
        device(&from)? == device(&to)?,
        "{} is on another disk",
        to.display()
    );
    let mark = Mark {
        trees: trees(&from, clones)?,
        from,
        to,
    };
    mark.write()?;
    if let Err(e) = mark.forward(go) {
        if e.downcast_ref::<Stopped>().is_some() {
            return Err(e);
        }
        // Still at its old place: only the locks to undo.
        if mark.from.join(MARK).exists() {
            mark.close(&mark.from).with_context(|| format!("{e:#}"))?;
            return Err(e);
        }
        mark.back(go)
            .with_context(|| format!("{e:#}, and it could not be put back"))?;
        return Err(e.context("it was put back"));
    }
    Ok(())
}

/// A test ended the move after this step.
#[derive(Debug)]
struct Stopped(Step);

impl std::fmt::Display for Stopped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "stopped after {:?}", self.0)
    }
}

impl std::error::Error for Stopped {}

fn passed(go: Go, step: Step) -> Result<()> {
    match go(step) {
        true => Ok(()),
        false => Err(Stopped(step).into()),
    }
}

impl Mark {
    /// `path` (as before the move) with the folder at `dir`.
    fn at(&self, path: &Path, dir: &Path) -> PathBuf {
        match path.strip_prefix(&self.from) {
            Ok(rel) if rel.as_os_str().is_empty() => dir.to_path_buf(),
            Ok(rel) => dir.join(rel),
            Err(_) => path.to_path_buf(),
        }
    }

    /// The linked worktrees, each with its own git directory.
    fn linked(&self) -> impl Iterator<Item = (&Tree, &PathBuf)> {
        self.trees
            .iter()
            .filter_map(|t| Some((t, t.admin.as_ref()?)))
    }

    /// Writes the mark into the folder at its old place, on disk before
    /// anything changes.
    fn write(&self) -> Result<()> {
        let tmp = self.from.join(format!("{MARK}.tmp"));
        let write = || -> Result<()> {
            let mut f = std::fs::File::create(&tmp)?;
            std::io::Write::write_all(&mut f, &serde_json::to_vec(self)?)?;
            f.sync_all()?;
            std::fs::rename(&tmp, self.from.join(MARK))?;
            Ok(std::fs::File::open(&self.from)?.sync_all()?)
        };
        write().with_context(|| format!("write {}", self.from.join(MARK).display()))
    }

    fn forward(&self, go: Go) -> Result<()> {
        passed(go, Step::Marked)?;
        for (t, admin) in self.linked() {
            if admin.join("locked").exists() {
                continue;
            }
            let path = utf8(&t.path)?;
            let reason = format!("{LOCK} to {}", self.to.display());
            git(&t.common, &["worktree", "lock", "--reason", &reason, path])?;
        }
        passed(go, Step::Locked)?;
        let parent = self.to.parent().context("the new place has no parent")?;
        private_dirs(parent)?;
        ensure!(
            std::fs::symlink_metadata(&self.to).is_err(),
            "{} exists",
            self.to.display()
        );
        std::fs::rename(&self.from, &self.to).context("rename")?;
        passed(go, Step::Renamed)?;
        let repaired = self.repair(&self.to);
        passed(go, Step::Repaired)?;
        self.check(&self.to, true).map_err(|e| why(e, repaired))?;
        passed(go, Step::Checked)?;
        self.unlock(&self.to)?;
        passed(go, Step::Unlocked)?;
        self.unmark(&self.to)
    }

    /// Puts the folder back at its old place and repairs it there.
    fn back(&self, go: Go) -> Result<()> {
        ensure!(
            std::fs::symlink_metadata(&self.from).is_err(),
            "{} exists again",
            self.from.display()
        );
        std::fs::rename(&self.to, &self.from).context("rename it back")?;
        passed(go, Step::RenamedBack)?;
        self.settle(&self.from, false)?;
        passed(go, Step::RepairedBack)?;
        self.close(&self.from)
    }

    /// Repairs and checks the worktrees with the folder at `dir`.
    fn settle(&self, dir: &Path, same: bool) -> Result<()> {
        let repaired = self.repair(dir);
        self.check(dir, same).map_err(|e| why(e, repaired))
    }

    /// Points git at the worktrees where they are with the folder at `dir`.
    /// Its result is a hint only: it also reports on worktrees that are not
    /// ours. [`Mark::check`] decides.
    fn repair(&self, dir: &Path) -> Result<()> {
        let mut result = Ok(());
        let mut commons: Vec<&PathBuf> = self.linked().map(|(t, _)| &t.common).collect();
        commons.sort();
        commons.dedup();
        for common in commons {
            let paths: Vec<PathBuf> = self
                .linked()
                .filter(|(t, _)| &t.common == common)
                .map(|(t, _)| self.at(&t.path, dir))
                .collect();
            let mut args = vec!["worktree", "repair"];
            for p in &paths {
                args.push(utf8(p)?);
            }
            if let Err(e) = git(&self.at(common, dir), &args) {
                result = Err(e);
            }
        }
        result
    }

    /// Every checkout opens where it is, belongs to its repository and,
    /// with `same`, has the HEAD, branch and changes it had.
    fn check(&self, dir: &Path, same: bool) -> Result<()> {
        for t in &self.trees {
            let path = self.at(&t.path, dir);
            let bad = |what: &str| format!("{} {what} after the move", path.display());
            if let Some(admin) = &t.admin {
                let admin = self.at(admin, dir);
                let own = git(&path, &["rev-parse", "--absolute-git-dir"])
                    .with_context(|| bad("does not open"))?;
                ensure!(
                    real(Path::new(&own)) == real(&admin),
                    bad("has another git directory")
                );
                let back = listed(&admin).with_context(|| bad("is not in its repository"))?;
                ensure!(
                    real(&back) == real(&path),
                    bad("is listed at another place")
                );
            }
            let now = state(&path)
                .with_context(|| bad("cannot be read"))?
                .with_context(|| bad("does not open"))?;
            ensure!(!same || now == t.state, bad("is not as it was"));
        }
        Ok(())
    }

    /// Unlocks what this module locked. A worktree's `locked` file is what
    /// `git worktree unlock` removes; this works whatever its links say.
    fn unlock(&self, dir: &Path) -> Result<()> {
        for (_, admin) in self.linked() {
            let file = self.at(admin, dir).join("locked");
            if std::fs::read_to_string(&file).is_ok_and(|r| r.starts_with(LOCK)) {
                std::fs::remove_file(&file)
                    .with_context(|| format!("remove {}", file.display()))?;
            }
        }
        Ok(())
    }

    fn unmark(&self, dir: &Path) -> Result<()> {
        let file = dir.join(MARK);
        std::fs::remove_file(&file).with_context(|| format!("remove {}", file.display()))
    }

    fn close(&self, dir: &Path) -> Result<()> {
        self.unlock(dir)?;
        self.unmark(dir)
    }
}

fn why(e: anyhow::Error, repaired: Result<()>) -> anyhow::Error {
    match repaired {
        Ok(()) => e,
        Err(r) => e.context(format!("{r:#}")),
    }
}

/// The checkouts a move of `folder` (a real path) affects: every clone and
/// linked worktree in it, and the worktrees elsewhere of a clone in it. One
/// git cannot open now is left out: the move cannot make it worse.
fn trees(folder: &Path, clones: &[PathBuf]) -> Result<Vec<Tree>> {
    let mut paths = Vec::new();
    let mut commons: Vec<PathBuf> = clones.iter().map(|c| real(&c.join(".git"))).collect();
    let mut stack = vec![folder.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if std::fs::symlink_metadata(dir.join(".git")).is_ok() {
            paths.push(dir.clone());
        }
        // A folder that cannot be listed holds no checkout git could use.
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
            if is_dir && !SKIP.iter().any(|s| e.file_name() == *s) {
                stack.push(e.path());
            }
        }
    }
    commons.extend(paths.iter().filter_map(|p| common_dir(p)));
    commons.sort();
    commons.dedup();
    for common in &commons {
        let ours = common.starts_with(folder);
        for e in std::fs::read_dir(common.join("worktrees"))
            .into_iter()
            .flatten()
            .flatten()
        {
            let Some(path) = listed(&e.path()).map(|p| real(&p)) else {
                continue;
            };
            if ours || path.starts_with(folder) {
                paths.push(path);
            }
        }
    }
    paths.sort();
    paths.dedup();
    let mut out = Vec::new();
    for path in paths {
        // A submodule is checked with the checkout it is in.
        let Some(common) = common_dir(&path) else {
            continue;
        };
        let Some(state) = state(&path)? else {
            continue;
        };
        let admin = real(Path::new(&git(
            &path,
            &["rev-parse", "--absolute-git-dir"],
        )?));
        out.push(Tree {
            admin: (admin != common).then_some(admin),
            path,
            common,
            state,
        });
    }
    Ok(out)
}

/// Where the worktree with git directory `admin` is, as its repository
/// lists it.
fn listed(admin: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(admin.join("gitdir")).ok()?;
    Some(admin.join(text.trim()).parent()?.to_path_buf())
}

/// The repository of the checkout at `path`, from its `.git`: a clone's own
/// folder, a linked worktree's common directory; none for a submodule or
/// what is neither.
fn common_dir(path: &Path) -> Option<PathBuf> {
    let dot = path.join(".git");
    let meta = std::fs::symlink_metadata(&dot).ok()?;
    if meta.is_dir() {
        return Some(real(&dot));
    }
    let text = std::fs::read_to_string(&dot).ok()?;
    let admin = path.join(text.trim().strip_prefix("gitdir:")?.trim());
    let common = std::fs::read_to_string(admin.join("commondir")).ok()?;
    Some(real(&admin.join(common.trim())))
}

/// The state of the checkout at `path`; none when git cannot open it there.
fn state(path: &Path) -> Result<Option<State>> {
    match git(path, &["rev-parse", "--show-toplevel"]) {
        Ok(top) if real(Path::new(&top)) == real(path) => {}
        Ok(_) => return Ok(None),
        Err(e) if format!("{e:#}").contains("timed out") => return Err(e),
        Err(_) => return Ok(None),
    }
    let status = git_timeout(
        path,
        &[
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
        ],
        STATUS_TIMEOUT,
    )?;
    Ok(Some(State {
        // Neither exists in every checkout (no commit yet, a detached HEAD).
        head: git(path, &["rev-parse", "-q", "--verify", "HEAD"]).unwrap_or_default(),
        branch: git(path, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default(),
        // The run folder may be a checkout itself: our mark is not its change.
        status: status
            .split('\0')
            .filter(|l| !l.contains(MARK))
            .collect::<Vec<_>>()
            .join("\n"),
    }))
}

/// The disk `path`, or the nearest folder above it that exists, is on.
fn device(path: &Path) -> Result<u64> {
    use std::os::unix::fs::MetadataExt;
    for p in path.ancestors() {
        match std::fs::metadata(p) {
            Ok(m) => return Ok(m.dev()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("stat {}", p.display())),
        }
    }
    bail!("{} is on no disk", path.display())
}

fn private_dirs(dir: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .with_context(|| format!("create {}", dir.display()))
}

fn utf8(p: &Path) -> Result<&str> {
    p.to_str()
        .with_context(|| format!("{} is not UTF-8", p.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs;

    const STEPS: [Step; 6] = [
        Step::Marked,
        Step::Locked,
        Step::Renamed,
        Step::Repaired,
        Step::Checked,
        Step::Unlocked,
    ];

    fn g(dir: &Path, args: &[&str]) -> String {
        let mut all = vec![
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "protocol.file.allow=always",
        ];
        all.extend(args);
        git(dir, &all).unwrap()
    }

    fn free(_: &Path) -> Option<String> {
        None
    }

    /// A node with two run roots and bot `b` in the old one: a worktree of
    /// clone `app` with staged, changed and untracked files and a commit of
    /// its own, a second worktree the bot made deeper down, and a clone of
    /// its own with a worktree outside the run folder.
    struct Rig {
        _tmp: tempfile::TempDir,
        base: PathBuf,
        clone: PathBuf,
        old: PathBuf,
        new: PathBuf,
    }

    impl Rig {
        fn new(old: &str, new: &str) -> Rig {
            let tmp = tempfile::tempdir().unwrap();
            let base = tmp.path().canonicalize().unwrap();
            let clone = base.join("work space/app");
            fs::create_dir_all(&clone).unwrap();
            g(&clone, &["init", "-q", "-b", "main"]);
            fs::write(clone.join("a.txt"), "a\n").unwrap();
            fs::write(clone.join("b.txt"), "b\n").unwrap();
            g(&clone, &["add", "."]);
            g(&clone, &["commit", "-q", "-m", "init"]);
            let rig = Rig {
                old: base.join(old),
                new: base.join(new),
                clone,
                base,
                _tmp: tmp,
            };
            let bot = rig.old.join("bot-b");
            let wt = bot.join("repos/app");
            fs::create_dir_all(bot.join("repos")).unwrap();
            fs::write(bot.join("AGENTS.md"), "generated").unwrap();
            fs::write(bot.join("notes.txt"), "scratch").unwrap();
            let add = |branch: &str, at: &Path| {
                g(
                    &rig.clone,
                    &[
                        "worktree",
                        "add",
                        "-q",
                        "-b",
                        branch,
                        at.to_str().unwrap(),
                        "main",
                    ],
                );
            };
            add("bot-b--work", &wt);
            add("side", &bot.join("node_modules/x/side"));
            fs::write(wt.join("c.txt"), "c\n").unwrap();
            g(&wt, &["add", "c.txt"]);
            g(&wt, &["commit", "-q", "-m", "own"]);
            fs::write(wt.join("a.txt"), "changed\n").unwrap();
            fs::write(wt.join("b.txt"), "staged\n").unwrap();
            g(&wt, &["add", "b.txt"]);
            fs::write(wt.join("new file.txt"), "untracked\n").unwrap();
            let own = bot.join("own");
            fs::create_dir(&own).unwrap();
            g(&own, &["init", "-q", "-b", "main"]);
            g(&own, &["commit", "-q", "--allow-empty", "-m", "x"]);
            let out = rig.base.join("elsewhere");
            g(&own, &["worktree", "add", "-q", out.to_str().unwrap()]);
            rig
        }

        fn standard() -> Rig {
            Rig::new("Application Support/.runs", "axe/runs/edge/p")
        }

        /// The roots before the move, after it and for the undo.
        fn roots(&self) -> RunRoots {
            RunRoots::new(None, Some(self.new.clone()), self.old.clone())
        }

        fn undo(&self) -> RunRoots {
            RunRoots::new(
                Some(self.old.clone()),
                Some(self.new.clone()),
                self.old.clone(),
            )
        }

        fn place(&self, roots: &RunRoots, go: Go) -> Placed {
            place(roots, "b", &free, std::slice::from_ref(&self.clone), go)
        }

        /// The bot's folder is at `root`, and only there, with all its work,
        /// every worktree registered where it is, and nothing left over.
        fn assert_whole(&self, root: &Path) {
            self.assert_work(root);
            for r in [&self.old, &self.new] {
                assert_eq!(r.join("bot-b").exists(), r == root, "{}", r.display());
            }
            assert!(!root.join("bot-b").join(MARK).exists());
            let list = g(&self.clone, &["worktree", "list", "--porcelain"]);
            assert!(!list.contains("locked"), "{list}");
        }

        fn assert_work(&self, root: &Path) {
            let bot = root.join("bot-b");
            let wt = bot.join("repos/app");
            assert_eq!(
                fs::read_to_string(bot.join("notes.txt")).unwrap(),
                "scratch"
            );
            assert_eq!(
                g(&wt, &["status", "--porcelain=v1"]),
                "M a.txt\nM  b.txt\n?? \"new file.txt\"",
                "the output is trimmed"
            );
            assert_eq!(fs::read_to_string(wt.join("a.txt")).unwrap(), "changed\n");
            assert_eq!(
                fs::read_to_string(wt.join("new file.txt")).unwrap(),
                "untracked\n"
            );
            assert_eq!(g(&wt, &["log", "-1", "--format=%s"]), "own");
            assert_eq!(g(&wt, &["branch", "--show-current"]), "bot-b--work");
            let list = g(&self.clone, &["worktree", "list", "--porcelain"]);
            for at in [&wt, &bot.join("node_modules/x/side")] {
                let line = format!("worktree {}\n", at.display());
                assert!(list.contains(&line), "{line}: {list}");
            }
            assert!(!list.contains("prunable"), "{list}");
            assert_eq!(
                g(&self.base.join("elsewhere"), &["log", "-1", "--format=%s"]),
                "x"
            );
        }
    }

    #[test]
    fn moves_with_all_its_work_and_back() {
        for (old, new) in [
            ("Application Support/.runs", "axe/runs"),
            ("plain/.runs", "other/runs"),
            ("plain/.runs", "with space/runs"),
        ] {
            let r = Rig::new(old, new);
            r.assert_work(&r.old);
            let p = r.place(&r.roots(), &|_| true);
            assert_eq!(p.note, None);
            assert_eq!(p.dir, r.new.join("bot-b"));
            assert_eq!(p.moved_from, Some(r.old.join("bot-b")));
            r.assert_whole(&r.new);
            // Nothing to do the next time.
            let p = r.place(&r.roots(), &|_| panic!("no move"));
            assert_eq!((p.moved_from, p.note), (None, None));
            // Undo: `run_root` set to the old path.
            let p = r.place(&r.undo(), &|_| true);
            assert_eq!((p.dir, p.note), (r.old.join("bot-b"), None));
            r.assert_whole(&r.old);
        }
    }

    #[test]
    fn a_stop_after_any_step_loses_nothing_and_the_next_run_finishes() {
        for at_start in [true, false] {
            for stop in STEPS {
                let r = Rig::standard();
                r.place(&r.roots(), &|s| s != stop);
                // Whatever cleans up meanwhile drops no worktree.
                g(&r.clone, &["worktree", "prune", "--expire=now"]);
                let one = [&r.old, &r.new].iter().filter(|p| p.join("bot-b").exists());
                assert_eq!(one.count(), 1, "{stop:?}");
                if at_start {
                    assert_eq!(finish_all(&r.roots()), [""; 0], "{stop:?}");
                    let at = if r.new.join("bot-b").exists() {
                        &r.new
                    } else {
                        &r.old
                    };
                    r.assert_whole(at);
                }
                let p = r.place(&r.roots(), &|_| true);
                assert_eq!((p.dir, p.note), (r.new.join("bot-b"), None), "{stop:?}");
                r.assert_whole(&r.new);
            }
        }
    }

    /// A worktree with a submodule, whose links `git worktree repair` does
    /// not repair: the check after the move fails.
    fn add_submodule(r: &Rig) {
        let lib = r.base.join("lib");
        fs::create_dir(&lib).unwrap();
        g(&lib, &["init", "-q", "-b", "main"]);
        g(&lib, &["commit", "-q", "--allow-empty", "-m", "lib"]);
        let wt = r.old.join("bot-b/node_modules/x/side");
        g(
            &wt,
            &["submodule", "--quiet", "add", lib.to_str().unwrap(), "lib"],
        );
        g(&wt, &["status"]);
    }

    #[test]
    fn a_failed_check_puts_the_folder_back() {
        // At another depth, so the submodule's relative link breaks.
        let r = Rig::new("Application Support/.runs", "runs");
        add_submodule(&r);
        let p = r.place(&r.roots(), &|_| true);
        assert_eq!(p.dir, r.old.join("bot-b"));
        let note = p.note.unwrap();
        assert!(note.contains("it was put back"), "{note}");
        r.assert_whole(&r.old);
        g(&r.old.join("bot-b/node_modules/x/side/lib"), &["status"]);
    }

    #[test]
    fn a_stop_while_putting_it_back_is_finished_too() {
        for stop in [
            Step::Renamed,
            Step::Repaired,
            Step::RenamedBack,
            Step::RepairedBack,
        ] {
            let r = Rig::new("Application Support/.runs", "runs");
            add_submodule(&r);
            r.place(&r.roots(), &|s| s != stop);
            g(&r.clone, &["worktree", "prune", "--expire=now"]);
            assert_eq!(finish_all(&r.roots()), [""; 0], "{stop:?}");
            r.assert_whole(&r.old);
        }
    }

    #[test]
    fn a_failed_rename_moves_nothing() {
        let r = Rig::standard();
        // The new root cannot be made: a file is in its place.
        fs::write(r.base.join("axe"), "").unwrap();
        let p = r.place(&r.roots(), &|_| true);
        assert_eq!(p.dir, r.old.join("bot-b"));
        assert!(p.note.unwrap().contains("could not move"));
        r.assert_whole(&r.old);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn another_disk_moves_nothing() {
        let r = Rig::standard();
        let Ok(disk) = tempfile::tempdir_in("/dev/shm") else {
            return;
        };
        if device(disk.path()).unwrap() == device(&r.base).unwrap() {
            return;
        }
        let roots = RunRoots::new(None, Some(disk.path().join("runs")), r.old.clone());
        let p = r.place(&roots, &|_| panic!("nothing starts"));
        assert_eq!(p.dir, r.old.join("bot-b"));
        assert!(p.note.unwrap().contains("another disk"));
        r.assert_whole(&r.old);
    }

    #[test]
    fn two_folders_are_never_merged() {
        let r = Rig::standard();
        let other = r.new.join("bot-b");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("AGENTS.md"), "other").unwrap();
        fs::write(other.join("notes.txt"), "other").unwrap();
        let p = r.place(&r.roots(), &|_| panic!("nothing starts"));
        assert_eq!(p.dir, r.old.join("bot-b"));
        assert!(p.note.unwrap().contains("more than one run folder"));
        r.assert_work(&r.old);
        assert_eq!(
            fs::read_to_string(other.join("notes.txt")).unwrap(),
            "other"
        );
    }

    #[test]
    fn a_folder_in_use_waits() {
        let r = Rig::standard();
        let used = Cell::new(true);
        let in_use = |_: &Path| used.get().then(|| "service web".to_string());
        let clones = [r.clone.clone()];
        let p = place_bot(&r.roots(), "b", &in_use, &clones);
        assert_eq!(p.dir, r.old.join("bot-b"));
        assert!(p.note.unwrap().contains("service web uses it"));
        r.assert_whole(&r.old);
        used.set(false);
        let p = place_bot(&r.roots(), "b", &in_use, &clones);
        assert_eq!(p.dir, r.new.join("bot-b"));
        r.assert_whole(&r.new);
    }

    #[test]
    fn a_lock_of_someone_else_stays() {
        let r = Rig::standard();
        let wt = |root: &Path| root.join("bot-b/repos/app").display().to_string();
        g(
            &r.clone,
            &["worktree", "lock", "--reason", "mine", &wt(&r.old)],
        );
        assert_eq!(r.place(&r.roots(), &|_| true).note, None);
        r.assert_work(&r.new);
        let list = g(&r.clone, &["worktree", "list", "--porcelain"]);
        assert_eq!(list.matches("locked").count(), 1, "{list}");
        assert!(list.contains("locked mine"), "{list}");
    }

    #[test]
    fn task_folders_stay() {
        let r = Rig::standard();
        fs::create_dir_all(r.old.join("task-1")).unwrap();
        r.place(&r.roots(), &|_| true);
        finish_all(&r.roots());
        assert_eq!(r.roots().dir("task-1"), r.old.join("task-1"));
        assert_eq!(r.roots().dir("task-2"), r.new.join("task-2"));
    }
}
