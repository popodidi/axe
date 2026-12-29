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
    /// Waits for it to exit (reaps it).
    fn reap(&mut self) -> std::io::Result<ExitStatus>;
}

impl Proc for Child {
    fn pid(&self) -> u32 {
        self.id()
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
///
/// `folder`: the run folder the node gave the worker, where no other run or
/// service works (a task's; none for a bot's). Only macOS needs it.
#[cfg(target_os = "linux")]
pub fn kill_tree(child: &mut impl Proc, _folder: Option<&Path>) -> Result<()> {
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

/// macOS has neither pidfds nor a subreaper, but every process has a unique
/// id, never reused, and names the process that started it by that id
/// ([`mac::Info`]). So a child stays in the tree whatever group or session it
/// moved to. As on Linux, freeze the tree before SIGKILL and never
/// acknowledge an incomplete termination.
#[cfg(target_os = "macos")]
pub fn kill_tree(child: &mut impl Proc, folder: Option<&Path>) -> Result<()> {
    use mac::{Info, Tree};
    let root = Info::of(child.pid() as i32)?
        .ok_or_else(|| anyhow::anyhow!("worker exited before tree could be frozen"))?;
    // The run can write there: a link to somewhere else is not its folder.
    let folder = folder.and_then(|f| {
        let real = axe_core::run_roots::real(f);
        (real.file_name() == f.file_name()).then_some(real)
    });
    let mut tree = Tree(Vec::new());
    let deadline = Instant::now() + Duration::from_secs(10);
    tree.freeze(root, deadline)?;
    loop {
        while tree.grow(&root, folder.as_deref(), deadline)? {}
        tree.kill()?;
        for p in &tree.0 {
            while p.now()?.is_some() {
                anyhow::ensure!(Instant::now() < deadline, "process termination unconfirmed");
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        // A fork under way when its process was stopped may show up only now.
        if !tree.grow(&root, folder.as_deref(), deadline)? {
            break;
        }
    }
    child.reap()?;
    Ok(())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::path::PathBuf;

    /// A process, by the kernel's unique ids.
    #[derive(Clone, Copy)]
    pub struct Info {
        pid: i32,
        id: u64,
        /// Who started it, also once that process exited. An exec after that
        /// makes it launchd, as for what launchd started itself.
        parent_id: u64,
        ppid: u32,
        group: u32,
        uid: u32,
        stopped: bool,
    }

    /// `struct proc_uniqidentifierinfo`, which the `libc` crate lacks.
    #[repr(C)]
    struct UniqueIds {
        uuid: [u8; 16],
        id: u64,
        parent_id: u64,
        versions: [i32; 2],
        reserved: [u64; 2],
    }
    const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;

    /// `None` when there is no such process, or only its exit status.
    ///
    /// # Safety
    /// `T` is the plain C struct that `flavor` fills.
    unsafe fn pidinfo<T>(pid: i32, flavor: libc::c_int) -> std::io::Result<Option<T>> {
        let mut out = std::mem::MaybeUninit::<T>::zeroed();
        let size = std::mem::size_of::<T>() as libc::c_int;
        let n = libc::proc_pidinfo(pid, flavor, 0, out.as_mut_ptr().cast(), size);
        if n == size {
            return Ok(Some(out.assume_init()));
        }
        match std::io::Error::last_os_error() {
            e if n > 0 => Err(std::io::Error::other(format!("{n} of {size} bytes: {e}"))),
            e if e.raw_os_error() == Some(libc::ESRCH) => Ok(None),
            e => Err(e),
        }
    }

    impl Info {
        /// `None` once it exited, reaped or not.
        pub fn of(pid: i32) -> Result<Option<Info>> {
            // SAFETY: each flavor with its struct.
            let (ids, short) = unsafe {
                (
                    pidinfo::<UniqueIds>(pid, PROC_PIDUNIQIDENTIFIERINFO),
                    pidinfo::<libc::proc_bsdshortinfo>(pid, libc::PROC_PIDT_SHORTBSDINFO),
                )
            };
            let failed = |e| anyhow::anyhow!("read process {pid}: {e}");
            let (Some(ids), Some(short)) = (ids.map_err(failed)?, short.map_err(failed)?) else {
                return Ok(None);
            };
            Ok(Some(Info {
                pid,
                id: ids.id,
                parent_id: ids.parent_id,
                ppid: short.pbsi_ppid,
                group: short.pbsi_pgid,
                uid: short.pbsi_uid,
                stopped: short.pbsi_status == libc::SSTOP,
            }))
        }

        /// This process as it is now, not another one with its pid.
        pub fn now(&self) -> Result<Option<Info>> {
            Ok(Info::of(self.pid)?.filter(|i| i.id == self.id))
        }

        fn signal(&self, signal: i32) -> Result<()> {
            // SAFETY: a plain syscall on a single, positive pid.
            if self.now()?.is_some() && unsafe { libc::kill(self.pid, signal) } != 0 {
                let e = std::io::Error::last_os_error();
                anyhow::ensure!(
                    e.raw_os_error() == Some(libc::ESRCH),
                    "signal process {}: {e}",
                    self.pid
                );
            }
            Ok(())
        }
    }

    /// The processes of a run, stopped. On any error, dropping it kills what
    /// was frozen, but does not confirm termination.
    pub struct Tree(pub Vec<Info>);

    impl Drop for Tree {
        fn drop(&mut self) {
            for p in &self.0 {
                let _ = p.signal(libc::SIGKILL);
            }
        }
    }

    impl Tree {
        /// Freezes what it finds of the run beyond the tree; whether it found
        /// anything.
        pub fn grow(
            &mut self,
            root: &Info,
            folder: Option<&Path>,
            deadline: Instant,
        ) -> Result<bool> {
            let pids = crate::pty::all_pids();
            let me = std::process::id() as i32;
            anyhow::ensure!(pids.contains(&me), "could not list the processes");
            let before = self.0.len();
            for pid in pids {
                if pid <= 1 || pid == me {
                    continue;
                }
                let Some(p) = Info::of(pid)? else { continue };
                if !self.has(p.id) && self.owns(&p, root, folder)? {
                    self.freeze(p, deadline)?;
                }
            }
            anyhow::ensure!(Instant::now() < deadline, "process tree did not quiesce");
            Ok(self.0.len() > before)
        }

        fn has(&self, id: u64) -> bool {
            self.0.iter().any(|p| p.id == id)
        }

        /// Whether `p` is of the run of `root`. For an orphan whose parent
        /// exited before this looked, only the run's own folder tells.
        fn owns(&self, p: &Info, root: &Info, folder: Option<&Path>) -> Result<bool> {
            if self.has(p.parent_id) || p.group == root.pid as u32 {
                return Ok(true);
            }
            // Another user's process cannot be read.
            let candidate = p.ppid == 1 && p.id > root.id && p.uid == root.uid;
            let Some(folder) = folder.filter(|_| candidate) else {
                return Ok(false);
            };
            // One that is just starting is readable a moment later.
            for _ in 0..20 {
                if let Some(ours) = started_in(p.pid, folder) {
                    return Ok(ours);
                }
                if p.now()?.is_none() {
                    return Ok(false);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            // Most likely somebody else's: it must not block the abort.
            axe_core::warn!(
                "axe node: process {} cannot be read; not taken for the run's",
                p.pid
            );
            Ok(false)
        }

        pub fn freeze(&mut self, p: Info, deadline: Instant) -> Result<()> {
            p.signal(libc::SIGSTOP)?;
            // One that exits meanwhile stays listed: its children name it.
            self.0.push(p);
            while p.now()?.is_some_and(|i| !i.stopped) {
                anyhow::ensure!(Instant::now() < deadline, "process did not stop");
                std::thread::sleep(Duration::from_millis(5));
            }
            Ok(())
        }

        pub fn kill(&self) -> Result<()> {
            self.0.iter().try_for_each(|p| p.signal(libc::SIGKILL))
        }
    }

    /// Whether the orphan `pid` was started by the run that works in
    /// `folder`: by the `AXE_WORKTREE` it inherited. An app the run opened
    /// has that too, but launchd gave it a service name of its own. macOS
    /// hides the environment of its own programs (`sh`, `sleep`): one of
    /// those counts if it works in the folder. `None` if it cannot be read.
    fn started_in(pid: i32, folder: &Path) -> Option<bool> {
        let env = env(pid)?;
        if env.is_empty() {
            return Some(cwd(pid)?.starts_with(folder));
        }
        let var = |name: &str| {
            env.iter()
                .find_map(|e| e.strip_prefix(name)?.strip_prefix('='))
        };
        let worktree = var("AXE_WORKTREE").map(|d| axe_core::run_roots::real(Path::new(d)));
        Some(
            worktree.is_some_and(|d| d == folder)
                && var("XPC_SERVICE_NAME") == std::env::var("XPC_SERVICE_NAME").ok().as_deref(),
        )
    }

    /// The working directory of a process of this user.
    fn cwd(pid: i32) -> Option<PathBuf> {
        use std::os::unix::ffi::OsStrExt;
        // SAFETY: the flavor with its struct.
        let info: libc::proc_vnodepathinfo =
            unsafe { pidinfo(pid, libc::PROC_PIDVNODEPATHINFO).ok()?? };
        let path = info.pvi_cdir.vip_path.as_flattened();
        let path: Vec<u8> = path
            .iter()
            .take_while(|c| **c != 0)
            .map(|c| *c as u8)
            .collect();
        Some(std::ffi::OsStr::from_bytes(&path).into())
    }

    /// The environment a process of this user was started with, empty when
    /// macOS hides it.
    fn env(pid: i32) -> Option<Vec<String>> {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        let mut args = vec![0u8; 1 << 20];
        let mut len = args.len();
        // SAFETY: the buffer is `len` long.
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as u32,
                args.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        let args = args.get(..len).filter(|_| rc == 0)?;
        // The number of arguments, the program, padding, arguments, then this.
        let (count, rest) = args.split_first_chunk::<4>()?;
        let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
        let program = rest.iter().position(|b| *b == 0)?;
        // Nothing after the program: no argument, and an environment hidden.
        let after = rest[program..].iter().position(|b| *b != 0);
        let start = after.map_or(rest.len(), |n| program + n);
        let env = rest[start..].split(|b| *b == 0).skip(count);
        Some(
            env.take_while(|e| !e.is_empty())
                .map(|e| String::from_utf8_lossy(e).into_owned())
                .collect(),
        )
    }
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
    use axe_core::telemetry::{child::Start, names::Program};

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

    fn alive(pid: i32) -> bool {
        if cfg!(target_os = "linux") {
            // A zombie waits for whoever adopted it: it runs no more.
            return std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .is_ok_and(|s| !s.rsplit_once(") ").unwrap().1.starts_with('Z'));
        }
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Kills what a failed test leaves behind.
    struct Cleanup(Vec<i32>);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            for pid in &self.0 {
                unsafe { libc::kill(*pid, libc::SIGKILL) };
            }
        }
    }

    /// A worker's tree goes as a whole, also after the worker changed its
    /// directory: a child in a session of its own, a daemon whose parent has
    /// exited, and one that became another program after that. Orphans of
    /// somebody else in the same folder stay, older or younger.
    #[test]
    fn kill_tree_ends_the_whole_tree_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"import os, subprocess, sys, time
nap = [sys.executable, '-c', 'import time; time.sleep(300)']
child = subprocess.Popen(['sleep', '300'], start_new_session=True)
daemon = subprocess.check_output([sys.executable, '-c', "import subprocess; p=subprocess.Popen(['sleep','300'],start_new_session=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL); print(p.pid)"]).decode().strip()
r, w = os.pipe()
middle = os.fork()
if middle == 0:
    me = os.getpid()
    if os.fork() == 0:
        os.setsid()
        while os.getppid() == me:
            time.sleep(0.01)
        os.write(w, str(os.getpid()).encode())
        os.execv(nap[0], nap)
    os._exit(0)
os.waitpid(middle, 0)
late = os.read(r, 20).decode()
time.sleep(0.5)
with open('pids.tmp', 'w') as f:
    f.write(f'{os.getpid()} {child.pid} {daemon} {late}')
os.rename('pids.tmp', 'pids')
os.chdir('/')
time.sleep(300)
"#;
        // Not the worker's: orphans, as its daemons are, in the same folder.
        let orphan = |program: &str| -> i32 {
            let out = Command::new("sh")
                .args(["-c", &format!("{program} >/dev/null 2>&1 & echo $!")])
                .current_dir(dir.path())
                .env_remove("AXE_WORKTREE")
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().parse().unwrap()
        };
        let older = orphan("sleep 300");
        let mut cleanup = Cleanup(vec![older]);
        let argv = ["python3".to_string(), "-c".into(), script.into()];
        let log = File::create(dir.path().join("log")).unwrap();
        let env = [("AXE_WORKTREE", dir.path().display().to_string())];
        let mut worker = command(&argv, dir.path(), &[], &env, log)
            .unwrap()
            .spawn_as(Program::TaskRun)
            .unwrap();
        cleanup.0.push(worker.id() as i32);

        let deadline = Instant::now() + Duration::from_secs(30);
        let pids = loop {
            if let Ok(text) = std::fs::read_to_string(dir.path().join("pids")) {
                break text;
            }
            assert!(Instant::now() < deadline, "the worker wrote no pids");
            std::thread::sleep(Duration::from_millis(20));
        };
        let tree: Vec<i32> = pids.split(' ').map(|p| p.parse().unwrap()).collect();
        cleanup.0.extend(&tree);
        let younger = orphan("exec python3 -c 'import time; time.sleep(300)'");
        cleanup.0.push(younger);
        // Nor does one that shows neither arguments nor environment block it.
        let blank = orphan("cd / && exec bash -c \"exec -a '' yes\"");
        cleanup.0.push(blank);
        std::thread::sleep(Duration::from_millis(300));
        assert!(tree.iter().all(|p| alive(*p)), "{tree:?}");
        for (name, pid) in [("older", older), ("younger", younger), ("blank", blank)] {
            assert!(alive(pid), "the {name} orphan did not start");
        }

        kill_tree(&mut worker, Some(dir.path())).unwrap();
        // One killed is there until its new parent has read its status.
        let deadline = Instant::now() + Duration::from_secs(5);
        while tree.iter().any(|p| alive(*p)) {
            assert!(Instant::now() < deadline, "of {tree:?} some still run");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(alive(blank), "killed a process that shows nothing");
        assert!(
            alive(older),
            "killed an older process that is not the worker's"
        );
        assert!(
            alive(younger),
            "killed a younger process that is not the worker's"
        );
    }
}
