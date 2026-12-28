//! A shell on a terminal of its own (`axe pty --stdio`), typed into and read
//! by a test.
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use axe_node::pty::{read_frame, write_bytes, write_control, Frame, In, Out};

const WAIT: Duration = Duration::from_secs(20);

pub struct Shell {
    pub helper: Child,
    pub stdin: Option<ChildStdin>,
    frames: Receiver<Frame>,
    pub screen: String,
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
    pub fn open(env: &[(&str, &str)]) -> Shell {
        Shell::open_with(&[], env)
    }

    pub fn open_with(args: &[&str], env: &[(&str, &str)]) -> Shell {
        let home = tempfile::tempdir().unwrap();
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_axe"));
        // Nothing of axe's own is there, and no server answers.
        cmd.args(["pty", "--stdio", "--cols", "91", "--rows", "17"])
            .args(args)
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

    pub fn next(&mut self) -> Option<Frame> {
        match self.frames.recv_timeout(WAIT) {
            Ok(f) => Some(f),
            Err(RecvTimeoutError::Disconnected) => None,
            Err(e) => panic!("{e}; the screen: {}", self.screen),
        }
    }

    /// The next control frame; what the shell wrote before it is on `screen`.
    pub fn next_control(&mut self) -> Out {
        loop {
            match self.next().expect("a control frame") {
                Frame::Bytes(b) => self.screen += &String::from_utf8_lossy(&b),
                Frame::Control(c) => return serde_json::from_slice(&c).unwrap(),
            }
        }
    }

    pub fn until(&mut self, text: &str) {
        while !self.screen.contains(text) {
            match self.next().expect("the shell is over") {
                Frame::Bytes(b) => self.screen += &String::from_utf8_lossy(&b),
                Frame::Control(c) => panic!("{}", String::from_utf8_lossy(&c)),
            }
        }
    }

    pub fn run(&mut self, line: &str) {
        write_bytes(self.stdin.as_mut().unwrap(), format!("{line}\r").as_bytes()).unwrap();
    }

    pub fn control(&mut self, c: In) {
        write_control(self.stdin.as_mut().unwrap(), &c).unwrap();
    }

    /// `<name>=<number>` as the shell printed it.
    pub fn number(&mut self, name: &str) -> i32 {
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

pub fn gone(pid: i32) -> bool {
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
