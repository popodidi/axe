//! `axe pty --stdio`: a shell on its own terminal over framed stdin and
//! stdout, with no server, no configuration and nothing left behind.

mod common;

use std::io::Write as _;
use std::time::Duration;

use axe_node::pty::{write_bytes, In, Out, Signal};
use common::terminal::{gone, Shell};

#[test]
fn a_round_trip_ends_with_the_exit_code_after_all_output() {
    let mut s = Shell::open(&[]);
    // The answer differs from what is typed, which the terminal echoes.
    s.run("echo \"sum $((40 + 2))\"");
    s.until("sum 42");
    s.run("i=0; while [ $i -lt 20000 ]; do echo line-$i; i=$((i+1)); done; exit 7");
    let exit = s.next_control();
    assert_eq!(
        exit,
        Out::Exit {
            code: Some(7),
            signal: None
        }
    );
    assert!(s.screen.contains("line-19999\r\n"), "the end is missing");
    assert!(s.next().is_none(), "nothing comes after the exit");
    assert!(s.helper.wait().unwrap().success());
}

#[test]
fn the_terminal_has_the_size_it_is_given() {
    let mut s = Shell::open(&[]);
    s.run("stty size");
    s.until("17 91");
    s.control(In::Resize {
        cols: 132,
        rows: 40,
    });
    s.run("stty size");
    s.until("40 132");
}

#[test]
fn keys_and_signals_reach_what_runs_in_the_foreground() {
    let mut s = Shell::open(&[]);
    for (i, stop) in [None, Some(Signal::Int), Some(Signal::Term)]
        .into_iter()
        .enumerate()
    {
        s.run(&format!("echo now$((i+{i})); sleep 600"));
        s.until(&format!("now{i}"));
        // The shell gives the terminal to `sleep` right after.
        std::thread::sleep(Duration::from_millis(300));
        match stop {
            None => write_bytes(s.stdin.as_mut().unwrap(), &[3]).unwrap(),
            Some(signal) => s.control(In::Signal { signal }),
        }
        s.run(&format!("echo back$((i+{i}))"));
        s.until(&format!("back{i}"));
    }
}

#[test]
fn the_shell_has_no_axe_token_and_speaks_utf8() {
    let mut s = Shell::open(&[
        ("AXE_TOKEN", "t-one"),
        ("AXE_TOKEN_FILE", "t-two"),
        ("AXE_OPS_TOKEN", "t-three"),
        ("KEPT", "yes"),
    ]);
    s.run("env; echo done$((1+1))");
    s.until("done2");
    assert!(s.screen.contains("KEPT=yes"));
    assert!(s.screen.contains("TERM=xterm-256color"));
    assert!(s.screen.contains("UTF-8"));
    assert!(!s.screen.contains("t-one") && !s.screen.contains("t-two"));
    assert!(!s.screen.contains("t-three"));

    // The owner's, for this shell alone.
    let owner = [("AXE_TOKEN", "t-one"), ("AXE_TOKEN_FILE", "t-two")];
    let mut o = Shell::open_with(&["--owner"], &owner);
    o.run("env; echo done$((1+1))");
    o.until("done2");
    assert!(o.screen.contains("AXE_TOKEN=t-one") && !o.screen.contains("t-two"));
    s.run("echo 你好 | tr -d x");
    s.until("你好\r\n");
}

/// The window closed, the app quit or it crashed: its end of the pipe is gone.
#[test]
fn nothing_outlives_whoever_opened_it() {
    for crash in [false, true] {
        let mut s = Shell::open(&[]);
        s.run("echo shell=$$");
        let shell = s.number("shell");
        // One that ignores the hangup, and one that never reads its input.
        s.run("(trap '' HUP; exec sleep 600) & echo job=$!");
        let job = s.number("job");
        s.run("sleep 600");
        std::thread::sleep(Duration::from_millis(300));
        let stdin = s.stdin.as_mut().unwrap();
        // As much as is held for it, and then some.
        for _ in 0..33 {
            write_bytes(stdin, &[b'x'; 16 * 1024]).unwrap();
        }
        stdin.flush().unwrap();
        if crash {
            s.helper.kill().unwrap();
            s.helper.wait().unwrap();
            assert!(gone(shell), "the shell is still there");
            // SAFETY: the job this test started.
            unsafe { libc::kill(job, libc::SIGKILL) };
        } else {
            drop(s.stdin.take());
            s.helper.wait().unwrap();
            assert!(gone(shell) && gone(job), "a process is still there");
        }
    }
}

#[test]
fn a_process_that_left_the_session_does_not_hold_up_the_end() {
    for leave in [false, true] {
        let mut s = Shell::open(&[]);
        s.run("setsid sh -c 'echo job=$$; while sleep 0.05; do echo on; done' &");
        let job = s.number("job");
        let start = std::time::Instant::now();
        if leave {
            drop(s.stdin.take());
            s.helper.wait().unwrap();
        } else {
            s.run("exit 3");
            assert!(matches!(s.next_control(), Out::Exit { code: Some(3), .. }));
        }
        let took = start.elapsed();
        // SAFETY: the job this test started.
        unsafe { libc::kill(job, libc::SIGKILL) };
        assert!(took < Duration::from_secs(8), "{took:?}");
    }
}

#[test]
fn a_job_left_behind_does_not_hold_up_the_end() {
    let mut s = Shell::open(&[]);
    s.run("(trap '' HUP; exec sleep 600) & echo job=$! ; exit 0");
    let job = s.number("job");
    assert!(matches!(s.next_control(), Out::Exit { code: Some(0), .. }));
    assert!(gone(job));
}
