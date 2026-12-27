//! The `git` program, which only work with repositories needs: clones and
//! worktrees, their cleanup, and packing the doc store. axe starts, keeps
//! docs and answers without it.
//!
//! A Mac without Apple's command line developer tools has a `/usr/bin/git`
//! that only opens a window offering to install them. It counts as no `git`
//! here and is never started.

use std::ffi::OsStr;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{bail, Result};

use crate::telemetry::child::Start as _;
use crate::telemetry::names::Program;

/// Why work with a repository cannot go on without `git`, and what to do.
pub const MISSING: &str = if cfg!(target_os = "macos") {
    "repositories need git, which this Mac does not have yet: run `xcode-select --install` \
     in Terminal, press Install, and try again when it is done"
} else {
    "repositories need git, which is not installed on this machine: install it and try again"
};

/// `git`, ready for arguments, or [`MISSING`].
pub fn command() -> Result<Command> {
    if !usable() {
        bail!(MISSING);
    }
    Ok(Command::new("git"))
}

/// Whether this machine has a `git` that runs. Asked again until it does, so
/// an install counts without a restart.
pub fn usable() -> bool {
    static FOUND: AtomicBool = AtomicBool::new(false);
    if !FOUND.load(Ordering::Relaxed) {
        let path = std::env::var_os("PATH").unwrap_or_default();
        FOUND.store(usable_in(&path, apple_tools), Ordering::Relaxed);
    }
    FOUND.load(Ordering::Relaxed)
}

/// [`usable`] for a `PATH` value; `tools`: whether Apple's tools are there.
fn usable_in(path: &OsStr, tools: impl Fn() -> bool) -> bool {
    let first: Option<PathBuf> = std::env::split_paths(path)
        .map(|d| d.join("git"))
        .find(|p| {
            std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        });
    match first {
        Some(p) if cfg!(target_os = "macos") && p == Path::new("/usr/bin/git") => tools(),
        found => found.is_some(),
    }
}

/// Whether Apple's developer tools are installed. Asking this opens no
/// window.
fn apple_tools() -> bool {
    Command::new("/usr/bin/xcode-select")
        .arg("-p")
        .output_as(Program::Tool)
        .is_ok_and(|out| {
            let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
            out.status.success() && Path::new(&dir).join("usr/bin/git").is_file()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn needs_a_git_that_can_run() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!usable_in(dir.path().as_os_str(), || true));
        let git = dir.path().join("git");
        std::fs::write(&git, "").unwrap();
        assert!(!usable_in(dir.path().as_os_str(), || true));
        std::fs::set_permissions(&git, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(usable_in(dir.path().as_os_str(), || false));
        assert!(!usable_in(OsStr::new(""), || true));
    }

    /// Apple's `/usr/bin/git` counts only with the tools behind it.
    #[cfg(target_os = "macos")]
    #[test]
    fn apples_stand_in_is_no_git() {
        assert!(!usable_in(OsStr::new("/usr/bin"), || false));
        assert!(usable_in(OsStr::new("/usr/bin"), || true));
    }
}
