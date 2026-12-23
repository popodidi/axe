//! Where run folders are. A node has one run root it puts new folders in
//! (`Config::run_root`); a node whose supervisor names one with
//! `$AXE_RUN_ROOT` (Axe Desktop) may still hold folders in the root it used
//! before, or, once `[worktrees] run_root` is set by hand to undo that, in
//! the supervisor's. Whatever looks for a run folder asks [`RunRoots::dir`],
//! which finds it in either place. Without `$AXE_RUN_ROOT` there is one root.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// Names a node's run root: `[worktrees] run_root` wins over it, it wins
/// over `<workspace_root>/.runs`. Never passed on to runs and services: a
/// node one of them starts must not work in this node's folders.
pub const RUN_ROOT_ENV: &str = "AXE_RUN_ROOT";

/// The run roots of one node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRoots {
    /// New folders go here.
    current: PathBuf,
    /// Others that may hold folders.
    others: Vec<PathBuf>,
    /// The root the node uses without `$AXE_RUN_ROOT`.
    own: PathBuf,
}

impl From<PathBuf> for RunRoots {
    /// One root.
    fn from(root: PathBuf) -> RunRoots {
        RunRoots {
            own: root.clone(),
            current: root,
            others: Vec::new(),
        }
    }
}

impl RunRoots {
    /// `configured`: `[worktrees] run_root`; `env`: `$AXE_RUN_ROOT`;
    /// `default`: `<workspace_root>/.runs`.
    pub fn new(configured: Option<PathBuf>, env: Option<PathBuf>, default: PathBuf) -> RunRoots {
        let own = configured.clone().unwrap_or_else(|| default.clone());
        let Some(env) = env else {
            return RunRoots::from(own);
        };
        let current = configured.unwrap_or_else(|| env.clone());
        let mut others: Vec<PathBuf> = Vec::new();
        for r in [default, env] {
            // One folder under two names (a symlink) is one root.
            if real(&r) != real(&current) && !others.iter().any(|o| real(o) == real(&r)) {
                others.push(r);
            }
        }
        RunRoots {
            current,
            others,
            own,
        }
    }

    /// Where new run folders go.
    pub fn current(&self) -> &Path {
        &self.current
    }

    /// Every root, the current one first.
    pub fn all(&self) -> impl Iterator<Item = &Path> {
        std::iter::once(&self.current)
            .chain(&self.others)
            .map(PathBuf::as_path)
    }

    /// The places that hold a run folder `name` (`task-<id>`, `bot-<name>`).
    /// A symlink to one of them (left at the old place for a script) is not
    /// another.
    pub fn found(&self, name: &str) -> Vec<PathBuf> {
        let is = |p: &PathBuf, link: bool| {
            std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink() == link)
        };
        let at: Vec<PathBuf> = self.all().map(|r| r.join(name)).collect();
        let dirs: Vec<PathBuf> = at.iter().filter(|p| is(p, false)).cloned().collect();
        if !dirs.is_empty() {
            return dirs;
        }
        at.into_iter().filter(|p| is(p, true)).collect()
    }

    /// Run folder `name`: where it is, else where it will be made. With one
    /// in several roots: the one a run was built in (it has an `AGENTS.md`),
    /// and with several of those the one in the root the node uses without
    /// `$AXE_RUN_ROOT`, so a folder in use is never left for a leftover.
    pub fn dir(&self, name: &str) -> PathBuf {
        let found = self.found(name);
        let built: Vec<PathBuf> = found
            .iter()
            .filter(|p| p.join("AGENTS.md").is_file())
            .cloned()
            .collect();
        let of = if built.is_empty() { found } else { built };
        let own = self.own.join(name);
        if of.contains(&own) {
            return own;
        }
        of.into_iter()
            .next()
            .unwrap_or_else(|| self.current.join(name))
    }
}

/// `path` with its longest existing part resolved (symlinks).
pub fn real(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut at = path;
    loop {
        if let Ok(p) = at.canonicalize() {
            return rest.iter().rev().fold(p, |p, name| p.join(name));
        }
        match (at.parent(), at.file_name()) {
            (Some(up), Some(name)) => {
                rest.push(name.to_os_string());
                at = up;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Held while a run folder moves, and by whatever writes into one from
/// another thread (a sealed form's values), which would else write to the
/// place the folder just left.
pub fn hold() -> MutexGuard<'static, ()> {
    static MOVING: Mutex<()> = Mutex::new(());
    MOVING.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn built(root: &Path, name: &str) {
        std::fs::create_dir_all(root.join(name)).unwrap();
        std::fs::write(root.join(name).join("AGENTS.md"), "x").unwrap();
    }

    #[test]
    fn config_wins_over_the_environment_and_both_are_looked_in() {
        let p = |s: &str| PathBuf::from(s);
        let all = |r: &RunRoots| r.all().map(Path::to_path_buf).collect::<Vec<_>>();
        // Without the variable: one root, set by hand or the default.
        let r = RunRoots::new(None, None, p("/w/.runs"));
        assert_eq!(all(&r), [p("/w/.runs")]);
        let r = RunRoots::new(Some(p("/hand")), None, p("/w/.runs"));
        assert_eq!(all(&r), [p("/hand")]);
        let r = RunRoots::new(None, Some(p("/env")), p("/w/.runs"));
        assert_eq!(all(&r), [p("/env"), p("/w/.runs")]);
        // Undo.
        let r = RunRoots::new(Some(p("/w/.runs")), Some(p("/env")), p("/w/.runs"));
        assert_eq!(all(&r), [p("/w/.runs"), p("/env")]);
        let r = RunRoots::new(Some(p("/hand")), Some(p("/env")), p("/w/.runs"));
        assert_eq!(all(&r), [p("/hand"), p("/w/.runs"), p("/env")]);
    }

    #[test]
    fn a_folder_is_found_where_it_is() {
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join("old root"), tmp.path().join("new"));
        let r = RunRoots::new(None, Some(new.clone()), old.clone());
        assert_eq!(r.dir("task-1"), new.join("task-1"), "none: made in the new");
        built(&old, "task-1");
        assert_eq!(r.dir("task-1"), old.join("task-1"));
        // A leftover without a run's files does not win over the real one.
        std::fs::create_dir_all(new.join("task-1/.secrets")).unwrap();
        assert_eq!(r.dir("task-1"), old.join("task-1"));
        built(&new, "bot-b");
        std::fs::create_dir_all(old.join("bot-b")).unwrap();
        assert_eq!(r.dir("bot-b"), new.join("bot-b"));
        // Two built: the one used without the variable.
        built(&old, "bot-b");
        assert_eq!(r.dir("bot-b"), old.join("bot-b"));
        let hand = tmp.path().join("hand");
        let r = RunRoots::new(Some(hand.clone()), Some(new), old);
        built(&hand, "bot-b");
        assert_eq!(r.dir("bot-b"), hand.join("bot-b"));
    }

    #[test]
    fn a_link_left_at_the_old_place_is_not_a_second_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        built(&new, "bot-b");
        std::fs::create_dir_all(&old).unwrap();
        std::os::unix::fs::symlink(new.join("bot-b"), old.join("bot-b")).unwrap();
        let r = RunRoots::new(None, Some(new.clone()), old);
        assert_eq!(r.found("bot-b"), [new.join("bot-b")]);
        assert_eq!(r.dir("bot-b"), new.join("bot-b"));
    }

    #[test]
    fn a_symlink_to_the_root_is_the_same_root() {
        let tmp = tempfile::tempdir().unwrap();
        let new = tmp.path().join("new");
        std::fs::create_dir(&new).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&new, &link).unwrap();
        let r = RunRoots::new(None, Some(new.clone()), link);
        assert_eq!(r.all().collect::<Vec<_>>(), [new.as_path()]);
    }
}
