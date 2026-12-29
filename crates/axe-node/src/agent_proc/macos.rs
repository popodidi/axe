//! Freeze parents before enumerating their children. A process group misses
//! descendants that created a new session and can include unrelated processes.
use super::Proc;
use anyhow::{ensure, Context, Result};
use std::collections::HashSet;
use std::io;
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Process {
    pid: i32,
    start: (u64, u64),
}

fn inspect(pid: i32) -> Result<Option<libc::proc_bsdinfo>> {
    ensure!(
        pid > 1 && pid != std::process::id() as i32,
        "unsafe pid {pid}"
    );
    // SAFETY: proc_bsdinfo is plain data. Pass its exact size and ask for
    // zombies too (arg = 1), so they can be distinguished from live children.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = size_of_val(&info) as i32;
    let n =
        unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 1, (&raw mut info).cast(), size) };
    if n <= 0 {
        let e = io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        return Err(e).with_context(|| format!("inspect pid {pid}"));
    }
    ensure!(
        n == size && info.pbi_pid == pid as u32,
        "invalid process info for {pid}"
    );
    Ok((info.pbi_status != libc::SZOMB).then_some(info))
}

impl Process {
    fn from_info(info: &libc::proc_bsdinfo) -> Self {
        Self {
            pid: info.pbi_pid as i32,
            start: (info.pbi_start_tvsec, info.pbi_start_tvusec),
        }
    }

    fn status(self) -> Result<Option<u32>> {
        Ok(inspect(self.pid)?
            .filter(|info| Self::from_info(info) == self)
            .map(|info| info.pbi_status))
    }

    // No pidfd: the check and kill aren't atomic. The node doesn't reap
    // the worker until the end, and stopped parents normally retain exited
    // children as zombies. External intervention or automatic reaping
    // (SIGCHLD ignored) can still allow PID reuse in that narrow window.
    fn signal(self, sig: i32) -> Result<bool> {
        let Some(status) = self.status()? else {
            return Ok(false);
        };
        ensure!(
            sig != libc::SIGKILL || status == libc::SSTOP,
            "pid {} resumed before kill",
            self.pid
        );
        if unsafe { libc::kill(self.pid, sig) } == 0 {
            return Ok(true);
        }
        let e = io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::ESRCH) {
            return Ok(false);
        }
        Err(e).with_context(|| format!("signal {} with {sig}", self.pid))
    }

    fn children(self, deadline: Instant) -> Result<Vec<i32>> {
        // Ask only about this parent: an inaccessible child must fail the
        // abort, but inaccessible processes elsewhere are irrelevant.
        let mut pids = vec![0i32; 16];
        loop {
            ensure!(Instant::now() < deadline, "process scan timed out");
            let bytes = size_of_val(pids.as_slice()).try_into()?;
            // libproc also returns zero on error. Clear thread-local errno
            // to distinguish that case from a successful empty list.
            let n = unsafe {
                *libc::__error() = 0;
                libc::proc_listchildpids(self.pid, pids.as_mut_ptr().cast(), bytes)
            };
            if n <= 0 {
                let e = io::Error::last_os_error();
                if n < 0 || e.raw_os_error() != Some(0) {
                    return Err(e).with_context(|| format!("list children of {}", self.pid));
                }
            }
            if (n as usize) < pids.len() {
                pids.truncate(n as usize);
                return Ok(pids);
            }
            pids.resize(pids.len() * 2, 0);
        }
    }
}

#[derive(Default)]
struct Frozen {
    members: Vec<Process>,
    // Leave processes already stopped before the abort alone on failure.
    resume: Vec<Process>,
}

impl Drop for Frozen {
    fn drop(&mut self) {
        // Even a timeout waiting for SIGSTOP can leave a pending stop.
        for p in self.resume.iter().rev() {
            let _ = p.signal(libc::SIGCONT);
        }
    }
}

impl Frozen {
    fn stop(&mut self, p: Process, deadline: Instant) -> Result<()> {
        ensure!(Instant::now() < deadline, "process tree did not quiesce");
        self.members.push(p);
        if p.status()? == Some(libc::SSTOP) {
            return Ok(());
        }
        ensure!(p.signal(libc::SIGSTOP)?, "pid {} exited before stop", p.pid);
        self.resume.push(p);
        loop {
            match p.status()? {
                Some(libc::SSTOP) => return Ok(()),
                None => anyhow::bail!("pid {} exited during stop", p.pid),
                _ => pause(deadline, "process did not stop")?,
            }
        }
    }

    fn freeze(&mut self, root: Process, deadline: Instant) -> Result<()> {
        self.stop(root, deadline)?;
        let mut seen = HashSet::from([root.pid]);
        loop {
            let count = self.members.len();
            for i in 0..count {
                let parent = self.members[i];
                for pid in parent.children(deadline)? {
                    if seen.contains(&pid) {
                        continue;
                    }
                    let Some(info) = inspect(pid)? else { continue };
                    ensure!(
                        info.pbi_ppid == parent.pid as u32,
                        "child {pid} changed parent"
                    );
                    // Don't accept a child of a replacement parent.
                    ensure!(
                        parent.status()? == Some(libc::SSTOP),
                        "parent lost during scan"
                    );
                    self.stop(Process::from_info(&info), deadline)?;
                    seen.insert(pid);
                }
                ensure!(
                    parent.status()? == Some(libc::SSTOP),
                    "process no longer stopped"
                );
            }
            if self.members.len() == count {
                return Ok(());
            }
        }
    }
}

fn pause(deadline: Instant, message: &str) -> Result<()> {
    ensure!(Instant::now() < deadline, "{message}");
    std::thread::sleep(Duration::from_millis(5));
    Ok(())
}

pub fn kill_tree(child: &mut impl Proc) -> Result<()> {
    let pid = i32::try_from(child.pid())?;
    let info = inspect(pid)?.context("worker exited before tree could be frozen")?;
    ensure!(
        info.pbi_ppid == std::process::id() && child.try_reap()?.is_none(),
        "not a live worker"
    );
    let mut tree = Frozen::default();
    tree.freeze(Process::from_info(&info), Instant::now() + TIMEOUT)?;

    // Signal children first while their parents still hold their PIDs.
    let deadline = Instant::now() + TIMEOUT;
    for p in tree.members.iter().rev() {
        ensure!(Instant::now() < deadline, "process termination timed out");
        p.signal(libc::SIGKILL)?;
    }
    for p in tree.members.iter().skip(1) {
        while p.status()?.is_some() {
            pause(deadline, "descendant termination unconfirmed")?;
        }
    }
    while child.try_reap()?.is_none() {
        pause(deadline, "worker termination unconfirmed")?;
    }
    tree.resume.clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axe_core::telemetry::child::{Child, Start};
    use axe_core::telemetry::names::Program;
    use std::process::{Command, Stdio};

    struct Worker(Child);

    impl Worker {
        fn spawn(script: &str) -> Self {
            Self(
                Command::new("python3")
                    .args(["-c", script])
                    .stdin(Stdio::piped())
                    .spawn_as(Program::TaskRun)
                    .unwrap(),
            )
        }

        fn process(&self) -> Process {
            process(self.0.id() as i32)
        }
    }

    impl Drop for Worker {
        fn drop(&mut self) {
            // Descendants watching stdin also exit on a failed assertion.
            self.0.stdin.take();
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn process(pid: i32) -> Process {
        Process::from_info(&inspect(pid).unwrap().unwrap())
    }

    fn wait(mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + TIMEOUT;
        while !ready() {
            pause(deadline, "fixture timed out").unwrap();
        }
    }

    #[test]
    fn kills_and_reaps_only_the_selected_worker() {
        let mut worker = Worker::spawn("import time; time.sleep(20)");
        let sibling = Worker::spawn("import time; time.sleep(20)");
        let other = sibling.process();
        kill_tree(&mut worker.0).unwrap();
        assert!(worker.0.try_wait().unwrap().is_some());
        assert!(other.status().unwrap().is_some_and(|s| s != libc::SSTOP));
    }

    #[test]
    fn rejects_reused_and_unsafe_pids() {
        let worker = Worker::spawn("import time; time.sleep(20)");
        let p = worker.process();
        let mut wrong = p;
        wrong.start.1 += 1;
        assert!(!wrong.signal(libc::SIGKILL).unwrap());
        assert!(p.status().unwrap().is_some());
        for pid in [-1, 0, 1, std::process::id() as i32] {
            assert!(inspect(pid).is_err());
        }
    }

    #[test]
    fn exited_worker_cannot_confirm_a_tree() {
        let mut worker = Worker::spawn("import sys; sys.stdin.read()");
        let p = worker.process();
        worker.0.stdin.take();
        wait(|| p.status().unwrap().is_none());
        assert!(kill_tree(&mut worker.0).is_err());
        worker.0.wait().unwrap();
        assert!(kill_tree(&mut worker.0).is_err());
    }

    #[test]
    fn failed_freeze_resumes_the_worker() {
        let worker = Worker::spawn("import time; time.sleep(20)");
        let p = worker.process();
        let stopped = Worker::spawn("import time; time.sleep(20)");
        let other = stopped.process();
        assert!(other.signal(libc::SIGSTOP).unwrap());
        wait(|| other.status().unwrap() == Some(libc::SSTOP));
        let mut frozen = Frozen::default();
        frozen.stop(p, Instant::now() + TIMEOUT).unwrap();
        frozen.stop(other, Instant::now() + TIMEOUT).unwrap();
        assert!(frozen.stop(p, Instant::now()).is_err());
        drop(frozen);
        wait(|| p.status().unwrap().is_some_and(|s| s != libc::SSTOP));
        assert_eq!(other.status().unwrap(), Some(libc::SSTOP));
    }

    #[test]
    fn rescans_a_forking_child_in_its_own_session() {
        // The session leader ignores TERM, leaves a zombie and keeps adding
        // grandchildren past the initial list capacity. All inherit a pipe
        // whose writer the test holds until cleanup, plus a lifetime limit.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pids");
        let mut worker = Worker::spawn(&format!(
            r#"
import os, select, signal, time
def sleep():
    select.select([0], [], [], 20)
    os._exit(0)
if os.fork():
    sleep()
os.setsid()
signal.signal(signal.SIGTERM, signal.SIG_IGN)
if not os.fork():
    os._exit(0)
with open({file:?}, 'w') as f:
    print(os.getpid(), file=f, flush=True)
    for i in range(40):
        pid = os.fork()
        if not pid:
            sleep()
        print(pid, file=f, flush=True)
        time.sleep(0.01)
sleep()
"#
        ));
        let pids = || std::fs::read_to_string(&file).unwrap_or_default();
        wait(|| pids().lines().count() >= 19);
        let known: Vec<_> = pids()
            .lines()
            .map(|s| process(s.parse().unwrap()))
            .collect();
        assert_eq!(unsafe { libc::getsid(known[0].pid) }, known[0].pid);
        kill_tree(&mut worker.0).unwrap();
        for p in known {
            assert_eq!(p.status().unwrap(), None, "survivor: {p:?}");
        }
        for pid in pids().lines() {
            assert!(inspect(pid.parse().unwrap()).unwrap().is_none());
        }
    }
}
