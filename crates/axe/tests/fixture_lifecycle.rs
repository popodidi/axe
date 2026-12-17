//! Test-server fixture lifecycle: children are terminated and reaped on normal
//! drop, unwinding test failure, and (on Linux) abrupt parent termination
//! (`SIGTERM` / `SIGKILL`, where Rust `Drop` does not run).
mod common;

use std::time::{Duration, Instant};

use common::Server;

fn pid_reaped(pid: i32) -> bool {
    let rc = unsafe { libc::kill(pid, 0) };
    rc == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "linux")]
fn pid_dead(pid: i32) -> bool {
    if pid_reaped(pid) {
        return true;
    }
    // Under a subreaper (e.g. an agent harness), a killed grandchild can sit
    // briefly in state 'Z' (zombie) after terminating. Treat Z/X as dead.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Err(_) => true,
        Ok(stat) => stat
            .rsplit_once(')')
            .and_then(|(_, rest)| rest.split_whitespace().next())
            .is_some_and(|state| matches!(state, "Z" | "X")),
    }
}

#[cfg(target_os = "linux")]
fn wait_pid_dead(pid: i32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if pid_dead(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    pid_dead(pid)
}

#[test]
fn server_fixture_reaps_child_on_drop_and_panic() {
    // 1. Normal drop.
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let pid = srv.child.id() as i32;
    assert!(!pid_reaped(pid), "server pid {pid} should be alive");
    drop(srv);
    assert!(
        pid_reaped(pid),
        "server pid {pid} should be reaped immediately after drop"
    );

    // 2. Unwinding test failure (panic).
    let dir2 = tempfile::tempdir().unwrap();
    let leaked_pid = std::sync::Arc::new(std::sync::atomic::AtomicI32::new(0));
    let slot = leaked_pid.clone();
    let res = std::panic::catch_unwind(move || {
        let srv = Server::start(dir2.path());
        slot.store(srv.child.id() as i32, std::sync::atomic::Ordering::SeqCst);
        panic!("simulated test failure");
    });
    assert!(res.is_err());
    let pid2 = leaked_pid.load(std::sync::atomic::Ordering::SeqCst);
    assert!(pid2 > 0);
    assert!(
        pid_reaped(pid2),
        "server pid {pid2} should be reaped on panic unwind"
    );
}

#[test]
#[ignore]
fn fixture_child_sleeps_with_server() {
    if std::env::var_os("AXE_FIXTURE_LIFECYCLE_HELPER").is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    println!("SERVER_PID={}", srv.child.id());
    std::io::Write::flush(&mut std::io::stdout()).unwrap();
    std::thread::sleep(Duration::from_secs(60));
    drop(srv);
}

#[cfg(target_os = "linux")]
#[test]
fn server_fixture_dies_when_test_process_is_killed() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let exe = std::env::current_exe().unwrap();
    for (name, sig) in [("SIGTERM", libc::SIGTERM), ("SIGKILL", libc::SIGKILL)] {
        let mut helper = Command::new(&exe)
            .args([
                "--exact",
                "fixture_child_sleeps_with_server",
                "--ignored",
                "--nocapture",
            ])
            .env("AXE_FIXTURE_LIFECYCLE_HELPER", "1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut reader = BufReader::new(helper.stdout.take().unwrap());
        let mut server_pid = None;
        let mut line = String::new();
        while reader.read_line(&mut line).unwrap() > 0 {
            if let Some(rest) = line.trim().strip_prefix("SERVER_PID=") {
                server_pid = Some(rest.parse::<i32>().unwrap());
                break;
            }
            line.clear();
        }
        let server_pid = server_pid.expect("helper did not print SERVER_PID");
        assert!(
            !pid_dead(server_pid),
            "server pid {server_pid} died prematurely ({name})"
        );

        // Abruptly kill the helper test process so Rust Drop cannot run.
        unsafe {
            libc::kill(helper.id() as i32, sig);
        }
        let _ = helper.wait();

        let dead = wait_pid_dead(server_pid, Duration::from_secs(5));
        if !dead {
            unsafe {
                libc::kill(server_pid, libc::SIGKILL);
            }
        }
        assert!(
            dead,
            "server pid {server_pid} survived parent {name} as an orphan"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn cargo_shared_script_enforces_shared_target_and_locking() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let script = root.join("scripts/test_cargo_shared.sh");
    let out = std::process::Command::new("sh")
        .arg(&script)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "test_cargo_shared.sh failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
}
