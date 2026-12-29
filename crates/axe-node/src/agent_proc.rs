//! Agent process plumbing shared by task and bot runs: command templates,
//! spawning in an owned process group with a log, session parsing, telemetry
//! attributes, and termination.
use axe_core::telemetry::child::Child;
use std::collections::BTreeMap;
use std::fs::File;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
use anyhow::Context;
use anyhow::Result;

/// Longest argument kept verbatim in a `run_start` event's `cmd`.
pub const MAX_LOGGED_ARG: usize = 200;

/// A worker command: its own process group (and, on Linux, a child subreaper),
/// stdin closed, stdout and stderr appended to `log`. `env` is applied after
/// `env_remove`, so a removed variable can be set again.
pub fn command(
    argv: &[String],
    cwd: &Path,
    env_remove: &[&str],
    env: &[(&str, String)],
    log: File,
) -> Result<Command> {
    let mut command = Command::new(&argv[0]);
    // Keep double-forked descendants attached to the managed worker, even
    // when they create a new session. Retained across exec on Linux.
    #[cfg(target_os = "linux")]
    unsafe {
        command.pre_exec(|| {
            if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
        .process_group(0)
        .args(&argv[1..])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    for k in env_remove {
        command.env_remove(k);
    }
    for (k, v) in env {
        command.env(k, v);
    }
    Ok(command)
}

/// The argv recorded in a `run_start` event: arguments longer than
/// [`MAX_LOGGED_ARG`] (the prompt) are replaced by `@<prompt file>`, after
/// the flag of a `--flag=<prompt>` argument (Antigravity `--print=`).
pub fn logged_cmd(argv: &[String], prompt_path: &Path) -> Vec<String> {
    let prompt_ref = format!("@{}", prompt_path.display());
    argv.iter()
        .map(|a| {
            if a.chars().count() <= MAX_LOGGED_ARG {
                return a.clone();
            }
            match a.split_once('=') {
                Some((flag, _))
                    if flag.starts_with("--") && !flag.contains(char::is_whitespace) =>
                {
                    format!("{flag}={prompt_ref}")
                }
                _ => prompt_ref.clone(),
            }
        })
        .collect()
}

/// Finds the session id in agent JSONL output: the first line carrying `key`,
/// else the first carrying `session_id`.
pub fn parse_jsonl_session(text: &str, key: &str) -> Option<String> {
    let find = |k: &str| {
        text.lines().find_map(|line| {
            let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
            v.get(k)?
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
    };
    find(key).or_else(|| find("session_id"))
}

/// Substitutes `{name}` placeholders in one pass so values are never re-expanded.
pub fn render(template: &str, vars: &BTreeMap<&str, String>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after
            .find('}')
            .and_then(|end| vars.get(&after[..end]).map(|v| (end, v)))
        {
            Some((end, v)) => {
                out.push_str(v);
                rest = &after[end + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Appends `attrs` to an inherited `OTEL_RESOURCE_ATTRIBUTES` value, percent-encoding
/// characters that would break the `key=value,...` format.
pub fn otel_resource_attributes(inherited: Option<&str>, attrs: &[(&str, &str)]) -> String {
    let encode = |v: &str| {
        let mut out = String::new();
        for c in v.chars() {
            if matches!(c, '%' | ',' | '=' | ';' | '"' | '\\')
                || c.is_whitespace()
                || c.is_control()
            {
                for b in c.to_string().bytes() {
                    out.push_str(&format!("%{b:02X}"));
                }
            } else {
                out.push(c);
            }
        }
        out
    };
    let ours = attrs
        .iter()
        .map(|(k, v)| format!("{k}={}", encode(v)))
        .collect::<Vec<_>>()
        .join(",");
    match inherited.map(str::trim).filter(|s| !s.is_empty()) {
        Some(prev) => format!("{prev},{ours}"),
        None => ours,
    }
}

/// How long a run's process may outlive its session's final result
/// ([`Settle`]) before the node stops it.
pub const SETTLE_GRACE: Duration = Duration::from_secs(30);

/// [`SETTLE_GRACE`]; `$AXE_SETTLE_GRACE_SECONDS` overrides it (tests only).
pub fn settle_grace() -> Duration {
    std::env::var("AXE_SETTLE_GRACE_SECONDS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v: &u64| *v > 0)
        .map_or(SETTLE_GRACE, Duration::from_secs)
}

/// Whether a live run's session is over: its log has ended on the harness's
/// final result ([`crate::log_format::LogFormat::settled`]) and stayed
/// so for a grace period. A process alive past that only waits on children
/// its session left behind (a background poll loop), and keeps its work's
/// lease while it lives. The log is read again only when it changed; any
/// new output starts over.
#[derive(Debug, Default)]
pub struct Settle {
    len: u64,
    since: Option<Instant>,
}

impl Settle {
    /// Whether the log at `path` has ended on its final result for at least
    /// `grace` at `now`.
    pub fn due(
        &mut self,
        log: crate::log_format::LogFormat,
        path: &Path,
        grace: Duration,
        now: Instant,
    ) -> bool {
        let len = std::fs::metadata(path).map_or(0, |m| m.len());
        if len != self.len {
            self.len = len;
            self.since = log.settled(path).then_some(now);
        }
        self.since.is_some_and(|t| now.duration_since(t) >= grace)
    }
}

/// A worker process the node waits for: one it spawned, or one a previous
/// node process spawned and handed over across a self-upgrade re-exec (the
/// same process, so it is still this process's child).
#[derive(Debug)]
pub enum Worker {
    Spawned(Child),
    Adopted {
        pid: u32,
        /// Its exit status, once reaped.
        status: Option<ExitStatus>,
    },
}

/// A process [`kill_tree`] and [`kill_child`] end and reap.
pub trait Proc {
    fn pid(&self) -> u32;
    /// Checks for exit without blocking, retaining the status if reaped.
    #[cfg(target_os = "macos")]
    fn try_reap(&mut self) -> std::io::Result<Option<ExitStatus>>;
    /// Waits for it to exit (reaps it).
    fn reap(&mut self) -> std::io::Result<ExitStatus>;
}

impl Proc for Child {
    fn pid(&self) -> u32 {
        self.id()
    }
    #[cfg(target_os = "macos")]
    fn try_reap(&mut self) -> std::io::Result<Option<ExitStatus>> {
        self.try_wait()
    }
    fn reap(&mut self) -> std::io::Result<ExitStatus> {
        self.wait()
    }
}

/// `waitpid(pid)`, without blocking when `nohang`: `None` while it runs.
/// A pid that is not (or no longer) this process's child is `ECHILD`.
pub fn waitpid(pid: u32, nohang: bool) -> std::io::Result<Option<ExitStatus>> {
    use std::os::unix::process::ExitStatusExt;
    let flags = if nohang { libc::WNOHANG } else { 0 };
    loop {
        let mut status = 0;
        let r = unsafe { libc::waitpid(pid as i32, &mut status, flags) };
        if r == 0 {
            return Ok(None);
        }
        if r > 0 {
            return Ok(Some(ExitStatus::from_raw(status)));
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::Interrupted {
            return Err(e);
        }
    }
}

/// When process `pid` started (`/proc/<pid>/stat` starttime, clock ticks
/// since boot): with its pid, it names one process even after the pid is
/// reused. `None` where there is no `/proc` or no such process.
pub fn start_time(pid: u32) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Fields after `(comm) `: state is field 3, starttime field 22.
    text.rsplit_once(") ")?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

impl Worker {
    /// Its status if it has exited, as [`Child::try_wait`].
    pub fn try_wait(&mut self) -> std::io::Result<Option<ExitStatus>> {
        match self {
            Worker::Spawned(c) => c.try_wait(),
            Worker::Adopted { pid, status } => {
                if status.is_none() {
                    *status = adopted_wait(*pid, true)?;
                }
                Ok(*status)
            }
        }
    }
}

/// `waitpid` for an adopted worker: one reaped elsewhere (`ECHILD`; never
/// expected, adoption checked it was a child) reads as killed, so the node
/// loop goes on instead of failing.
fn adopted_wait(pid: u32, nohang: bool) -> std::io::Result<Option<ExitStatus>> {
    use std::os::unix::process::ExitStatusExt;
    match waitpid(pid, nohang) {
        Err(e) if e.raw_os_error() == Some(libc::ECHILD) => {
            axe_core::warn!("axe node: worker {pid} was reaped elsewhere");
            Ok(Some(ExitStatus::from_raw(libc::SIGKILL)))
        }
        r => r,
    }
}

impl Proc for Worker {
    fn pid(&self) -> u32 {
        match self {
            Worker::Spawned(c) => c.id(),
            Worker::Adopted { pid, .. } => *pid,
        }
    }
    #[cfg(target_os = "macos")]
    fn try_reap(&mut self) -> std::io::Result<Option<ExitStatus>> {
        self.try_wait()
    }
    fn reap(&mut self) -> std::io::Result<ExitStatus> {
        match self {
            Worker::Spawned(c) => c.wait(),
            Worker::Adopted { pid, status } => {
                if status.is_none() {
                    *status = adopted_wait(*pid, false)?;
                }
                Ok(status.expect("a blocking waitpid returns a status"))
            }
        }
    }
}

/// Linux pidfds fence signals against PID reuse. Freeze the tree to prevent
/// further forks before SIGKILL; never acknowledge an incomplete termination.
#[cfg(target_os = "linux")]
pub fn kill_tree(child: &mut impl Proc) -> Result<()> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    struct Process {
        pid: i32,
        fd: OwnedFd,
        owned: bool,
    }
    impl Process {
        fn open(pid: i32) -> Result<Self> {
            let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
            if fd < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(Self {
                pid,
                fd: unsafe { OwnedFd::from_raw_fd(fd as i32) },
                owned: false,
            })
        }
        fn signal(&self, signal: i32) -> Result<()> {
            let rc = unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    self.fd.as_raw_fd(),
                    signal,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                )
            };
            if rc < 0 {
                let e = std::io::Error::last_os_error();
                if e.raw_os_error() != Some(libc::ESRCH) {
                    return Err(e.into());
                }
            }
            Ok(())
        }
        fn exited(&self) -> bool {
            let mut poll = libc::pollfd {
                fd: self.fd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            unsafe { libc::poll(&mut poll, 1, 0) > 0 }
        }
    }
    // On any error, kill what was frozen, but do not confirm termination.
    impl Drop for Process {
        fn drop(&mut self) {
            if self.owned {
                let _ = self.signal(libc::SIGKILL);
            }
        }
    }
    fn stat(pid: i32) -> Result<(char, i32)> {
        let text = std::fs::read_to_string(format!("/proc/{pid}/stat"))?;
        let mut fields = text
            .rsplit_once(") ")
            .context("invalid process stat")?
            .1
            .split_whitespace();
        let state = fields
            .next()
            .context("missing state")?
            .chars()
            .next()
            .unwrap();
        let parent = fields.next().context("missing parent")?.parse()?;
        Ok((state, parent))
    }
    let mut processes = vec![Process::open(child.pid() as i32)?];
    processes[0].owned = true;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        for process in &processes {
            process.signal(libc::SIGSTOP)?;
            while !process.exited() && !matches!(stat(process.pid)?.0, 'T' | 't') {
                anyhow::ensure!(Instant::now() < deadline, "process did not stop");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        anyhow::ensure!(
            !processes[0].exited(),
            "worker exited before tree could be frozen"
        );
        let mut added = false;
        for entry in std::fs::read_dir("/proc")? {
            let entry = entry?;
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else {
                continue;
            };
            let Ok((_, parent)) = stat(pid) else { continue };
            if processes.iter().any(|p| p.pid == parent) && !processes.iter().any(|p| p.pid == pid)
            {
                match Process::open(pid) {
                    Ok(mut process) => {
                        // Revalidate parent after opening the stable process handle.
                        if stat(pid)
                            .is_ok_and(|(_, parent)| processes.iter().any(|p| p.pid == parent))
                        {
                            process.owned = true;
                            processes.push(process);
                            added = true;
                        }
                    }
                    Err(e)
                        if e.downcast_ref::<std::io::Error>()
                            .is_some_and(|e| e.raw_os_error() == Some(libc::ESRCH)) => {}
                    Err(e) => return Err(e),
                }
            }
        }
        if !added {
            break;
        }
        anyhow::ensure!(Instant::now() < deadline, "process tree did not quiesce");
    }
    for process in processes.iter().rev() {
        process.signal(libc::SIGKILL)?;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while processes.iter().any(|p| !p.exited()) {
        anyhow::ensure!(Instant::now() < deadline, "process termination unconfirmed");
        std::thread::sleep(Duration::from_millis(20));
    }
    child.reap()?;
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::kill_tree;

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn kill_tree(_child: &mut impl Proc) -> Result<()> {
    anyhow::bail!("remote abort requires macOS or Linux with pidfd support")
}

pub fn kill_child(child: &mut impl Proc) {
    // Each worker has its own process group, including subprocesses writing logs.
    // The group id is the child PID created above; never signal the node's group.
    unsafe {
        libc::kill(-(child.pid() as i32), libc::SIGKILL);
    }
    let _ = child.reap();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A long prompt is logged as its file, after the flag it is the value
    /// of (`agy --print=<prompt>`).
    #[test]
    fn a_logged_prompt_keeps_its_flag() {
        let long = "x ".repeat(MAX_LOGGED_ARG);
        let argv = [
            "agy".to_string(),
            "--conversation".into(),
            "c-1".into(),
            format!("--print={long}"),
        ];
        let p = Path::new("/l/1.prompt.md");
        assert_eq!(
            logged_cmd(&argv, p),
            ["agy", "--conversation", "c-1", "--print=@/l/1.prompt.md"]
        );
        assert_eq!(
            logged_cmd(&["claude".into(), long.clone()], p),
            ["claude", "@/l/1.prompt.md"]
        );
        assert_eq!(
            logged_cmd(&["x".into(), format!("--a b={long}")], p),
            ["x", "@/l/1.prompt.md"]
        );
    }
}
