//! `axe pty --stdio`: a shell on its own terminal over framed stdin and
//! stdout, with no server, no configuration and nothing left behind.

use std::io::Write as _;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use axe_node::pty::{read_frame, write_bytes, write_control, Frame, In, Out, Signal};

const WAIT: Duration = Duration::from_secs(20);

struct Shell {
    helper: Child,
    stdin: Option<ChildStdin>,
    frames: Receiver<Frame>,
    screen: String,
    _home: tempfile::TempDir,
}

fn frames(mut out: ChildStdout) -> Receiver<Frame> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        while let Ok(Some(f)) = read_frame(&mut out) {
            if tx.send(f).is_err() {
                return;
            }
        }
    });
    rx
}

impl Shell {
    fn open(env: &[(&str, &str)]) -> Shell {
        let home = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_axe"));
        // Nothing of axe's own is there, and no server answers.
        cmd.args(["pty", "--stdio", "--cols", "91", "--rows", "17"])
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", home.path())
            .env("SHELL", "/bin/sh")
            .env("AXE_SERVER", "http://127.0.0.1:9")
            .envs(env.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut helper = cmd.spawn().unwrap();
        let frames = frames(helper.stdout.take().unwrap());
        let mut shell = Shell {
            stdin: helper.stdin.take(),
            helper,
            frames,
            screen: String::new(),
            _home: home,
        };
        assert_eq!(shell.next_control(), Out::Ready);
        shell
    }

    fn next(&mut self) -> Option<Frame> {
        match self.frames.recv_timeout(WAIT) {
            Ok(f) => Some(f),
            Err(RecvTimeoutError::Disconnected) => None,
            Err(e) => panic!("{e}; the screen: {}", self.screen),
        }
    }

    /// The next control frame; what the shell wrote before it is on `screen`.
    fn next_control(&mut self) -> Out {
        loop {
            match self.next().expect("a control frame") {
                Frame::Bytes(b) => self.screen += &String::from_utf8_lossy(&b),
                Frame::Control(c) => return serde_json::from_slice(&c).unwrap(),
            }
        }
    }

    fn until(&mut self, text: &str) {
        while !self.screen.contains(text) {
            match self.next().expect("the shell is over") {
                Frame::Bytes(b) => self.screen += &String::from_utf8_lossy(&b),
                Frame::Control(c) => panic!("{}", String::from_utf8_lossy(&c)),
            }
        }
    }

    fn run(&mut self, line: &str) {
        write_bytes(self.stdin.as_mut().unwrap(), format!("{line}\r").as_bytes()).unwrap();
    }

    fn control(&mut self, c: In) {
        write_control(self.stdin.as_mut().unwrap(), &c).unwrap();
    }

    /// `<name>=<number>` as the shell printed it.
    fn number(&mut self, name: &str) -> i32 {
        let name = format!("{name}=");
        loop {
            // The terminal also echoes what was typed, which is no number.
            let shown = self.screen.split(&name).skip(1);
            let number = shown.filter_map(|s| s.split_once(['\r', '\n'])?.0.parse().ok());
            if let Some(n) = number.last() {
                return n;
            }
            match self.next().expect("the shell is over") {
                Frame::Bytes(b) => self.screen += &String::from_utf8_lossy(&b),
                Frame::Control(c) => panic!("{}", String::from_utf8_lossy(&c)),
            }
        }
    }
}

fn gone(pid: i32) -> bool {
    let until = Instant::now() + WAIT;
    while Instant::now() < until {
        // One that has ended may wait for its new parent to notice.
        let ps = Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&ps.stdout);
        if state.trim().is_empty() || state.trim_start().starts_with('Z') {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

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
        for _ in 0..64 {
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
fn a_job_left_behind_does_not_hold_up_the_end() {
    let mut s = Shell::open(&[]);
    s.run("(trap '' HUP; exec sleep 600) & echo job=$! ; exit 0");
    let job = s.number("job");
    assert!(matches!(s.next_control(), Out::Exit { code: Some(0), .. }));
    assert!(gone(job));
}
