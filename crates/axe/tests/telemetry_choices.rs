//! What the command line says and asks about telemetry, its switches, and
//! `axe report`: the real binary, on a terminal and without one.
mod common;

use std::io::{Read as _, Write as _};
use std::os::fd::{FromRawFd as _, OwnedFd};
use std::os::unix::process::CommandExt as _;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

const NOTICE: &str = "Axe checks for new versions and sends anonymous crash reports.";
const QUESTION: &str = "Share usage? (yes/no)";

/// A machine: a config, and a home for its files.
struct Machine {
    dir: tempfile::TempDir,
    config: PathBuf,
}

impl Machine {
    fn new(telemetry: &str) -> Machine {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        let log = dir.path().join("telemetry");
        let text = format!("[telemetry]\ndir = \"{}\"\n{telemetry}\n", log.display());
        std::fs::write(&config, text).unwrap();
        Machine { dir, config }
    }

    /// One with a destination that nobody listens at.
    fn sends() -> Machine {
        Machine::new("endpoint = \"http://127.0.0.1:9\"")
    }

    fn cmd(&self, args: &[&str]) -> Command {
        let mut c = Command::new(common::BIN);
        c.args(args);
        for (k, _) in std::env::vars().filter(|(k, _)| k.starts_with("AXE_")) {
            c.env_remove(k);
        }
        c.env_remove("DO_NOT_TRACK")
            .env("AXE_CONFIG", &self.config)
            .env("AXE_DB", self.dir.path().join("t.db"))
            .env("AXE_NO_UPDATE_CHECK", "1")
            .env("HOME", self.dir.path());
        c
    }

    fn run(&self, args: &[&str], env: &[(&str, &str)]) -> Output {
        let mut c = self.cmd(args);
        c.envs(env.iter().copied()).stdin(Stdio::null());
        c.output().unwrap()
    }

    fn ok(&self, args: &[&str]) -> String {
        let out = self.run(args, &[]);
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    fn fails(&self, args: &[&str], env: &[(&str, &str)]) -> String {
        let out = self.run(args, env);
        assert!(!out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stderr).unwrap()
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.path().join("telemetry").join(name)
    }

    fn choices(&self) -> Value {
        let text = std::fs::read(self.file("choices.json")).unwrap_or_default();
        serde_json::from_slice(&text).unwrap_or_default()
    }

    fn choose(&self, c: &Value) {
        std::fs::create_dir_all(self.file("")).unwrap();
        std::fs::write(self.file("choices.json"), c.to_string()).unwrap();
    }

    /// How the question went, as it will be counted.
    fn told(&self) -> Vec<String> {
        let text = std::fs::read_to_string(self.file("questions.jsonl")).unwrap_or_default();
        let lines = text.lines().map(|l| {
            let v: Value = serde_json::from_str(l).unwrap();
            let again = if v["again"] == true { " again" } else { "" };
            format!("{}{again}", v["change"].as_str().unwrap())
        });
        lines.collect()
    }

    /// Runs `args` on a terminal of its own and types `answer` at the
    /// question. Returns what it said.
    fn on_terminal(&self, args: &[&str], answer: &str, until: &str) -> String {
        self.terminal(self.cmd(args), answer, until)
    }

    fn terminal(&self, mut cmd: Command, answer: &str, until: &str) -> String {
        let (mut near, mut far) = (0, 0);
        // SAFETY: both are written on success only.
        let opened = unsafe {
            libc::openpty(
                &mut near,
                &mut far,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        assert_eq!(opened, 0);
        // SAFETY: openpty gave them to us.
        let (near, far) = unsafe { (OwnedFd::from_raw_fd(near), OwnedFd::from_raw_fd(far)) };
        cmd.stdin(far.try_clone().unwrap())
            .stdout(far.try_clone().unwrap())
            .stderr(far);
        // SAFETY: only async-signal-safe calls.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                libc::ioctl(0, libc::TIOCSCTTY as _, 0);
                Ok(())
            });
        }
        let mut child = cmd.spawn().unwrap();
        // It holds the far end: reading ends when the process does.
        drop(cmd);
        let mut tty = std::fs::File::from(near);
        let said = Arc::new(Mutex::new(String::new()));
        let mut from = tty.try_clone().unwrap();
        let to = Arc::clone(&said);
        let reader = std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(n @ 1..) = from.read(&mut buf) {
                to.lock()
                    .unwrap()
                    .push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        });
        let end = Instant::now() + Duration::from_secs(60);
        let mut typed = answer.is_empty();
        loop {
            let now = said.lock().unwrap().clone();
            if !typed && now.contains(QUESTION) {
                tty.write_all(answer.as_bytes()).unwrap();
                typed = true;
            }
            let over = child.try_wait().unwrap().is_some();
            if over || typed && !until.is_empty() && now.contains(until) {
                break;
            }
            assert!(Instant::now() < end, "still waiting after: {now}");
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        reader.join().unwrap();
        let said = said.lock().unwrap().replace('\r', "");
        said
    }
}

fn now() -> u64 {
    axe_core::telemetry::now()
}

#[test]
fn the_question_takes_yes_and_no_alike_and_an_empty_line_is_neither() {
    for (typed, usage, told) in [
        ("yes\n", json!(true), "yes"),
        ("n\n", json!(false), "no"),
        ("\n", Value::Null, "closed"),
        // Ctrl-D.
        ("\u{4}", Value::Null, "closed"),
    ] {
        let m = Machine::sends();
        let said = m.on_terminal(&["telemetry", "ask"], typed, "");
        assert_eq!(said.matches(NOTICE).count(), 1, "{said}");
        // Both answers are there in full, and none is the default.
        assert!(said.contains(QUESTION), "{said}");
        assert!(
            said.contains("/telemetry\n") && !said.contains("tree/main"),
            "{said}"
        );
        let c = m.choices();
        assert_eq!(c["usage"], usage, "{typed:?}: {c}");
        assert!(c["notice_at"].is_u64());
        assert_eq!(m.told(), ["shown", told]);
        // Answered: not asked again, not even on request.
        if !usage.is_null() {
            let said = m.on_terminal(&["telemetry", "ask"], "", "");
            assert!(!said.contains(QUESTION), "{said}");
        }
    }
}

#[test]
fn mono_says_and_asks_once_after_an_upgrade_and_once_more_after_7_days() {
    let m = Machine::sends();
    // Today's version check has gone out: the next one, at a random second,
    // would take the counted answers with it.
    let send = m.file("send/mono");
    std::fs::create_dir_all(&send).unwrap();
    let sent = json!({ "checked_at": now() }).to_string();
    std::fs::write(send.join("state.json"), sent).unwrap();
    let mono = ["mono", "--listen", "127.0.0.1:0"];
    let up = "listening on";
    let said = m.on_terminal(&mono, "\n", up);
    assert!(said.contains(NOTICE) && said.contains(QUESTION), "{said}");
    // It started, and nothing was decided.
    assert!(said.contains(up), "{said}");
    assert_eq!(m.choices()["usage"], Value::Null);
    let said = m.on_terminal(&mono, "", up);
    assert!(!said.contains(NOTICE) && !said.contains(QUESTION), "{said}");

    let mut c = m.choices();
    c["asked"] = json!([now() - 7 * 86400 - 1]);
    m.choose(&c);
    let said = m.on_terminal(&mono, "no\n", up);
    assert!(!said.contains(NOTICE) && said.contains(QUESTION), "{said}");
    assert_eq!(m.told(), ["shown", "closed", "shown again", "no again"]);
}

#[test]
fn nobody_there_leaves_usage_off_and_the_notice_is_still_said() {
    let m = Machine::sends();
    let mut mono = m.cmd(&["mono", "--listen", "127.0.0.1:0"]);
    let mut child = mono
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let end = Instant::now() + Duration::from_secs(60);
    while m.choices()["notice_at"].is_null() {
        assert!(Instant::now() < end, "no notice");
        std::thread::sleep(Duration::from_millis(20));
    }
    child.kill().unwrap();
    let out = child.wait_with_output().unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(said.contains(NOTICE) && !said.contains(QUESTION), "{said}");
    assert_eq!(m.choices()["usage"], Value::Null);
    assert!(m.told().is_empty());
    let why = m.fails(&["telemetry", "ask"], &[]);
    assert!(why.contains("nobody is there"), "{why}");
    // Only the log had it, so whoever comes to a terminal is told first.
    let said = m.on_terminal(&["telemetry", "ask"], "yes\n", "");
    assert!(said.contains(NOTICE) && said.contains(QUESTION), "{said}");
    assert_eq!(m.choices()["usage"], json!(true));
}

#[test]
fn no_question_when_it_could_not_matter() {
    let far = "endpoint = \"http://127.0.0.1:9\"";
    for (config, env) in [
        (far.to_string(), ("DO_NOT_TRACK", "1")),
        (format!("{far}\nsend = \"basic\""), ("X", "")),
        (format!("{far}\nsend = \"off\""), ("X", "")),
        (format!("{far}\nenabled = false"), ("X", "")),
        // A development build has no address.
        (String::new(), ("X", "")),
        // Axe (macOS) runs it, and asks itself.
        (far.to_string(), ("AXE_DESKTOP_PROFILE", "this-mac")),
        // An agent is not the user.
        (far.to_string(), ("AXE_SESSION", "s1")),
    ] {
        let m = Machine::new(&config);
        let mut cmd = m.cmd(&["mono", "--listen", "127.0.0.1:0"]);
        cmd.env(env.0, env.1);
        let said = m.terminal(cmd, "", "listening on");
        assert!(!said.contains(QUESTION), "{config} {env:?}: {said}");
        let notice = config.contains("send = \"basic\"");
        assert_eq!(said.contains(NOTICE), notice, "{config} {env:?}: {said}");
        assert_eq!(m.choices()["notice_at"].is_u64(), notice);
    }
}

#[test]
fn the_switches_hold_and_say_what_overrides_them() {
    let m = Machine::sends();
    let said = m.ok(&["telemetry", "set", "usage", "on"]);
    assert!(said.contains("usage    on"), "{said}");
    assert!(said.contains("Last sent: never"), "{said}");
    // An upload of Axe (macOS), whose file has a shape of its own, counts too.
    let app = m.file("send/desktop");
    std::fs::create_dir_all(&app).unwrap();
    let state = json!({ "failing": { "basic": false, "usage": false }, "sent_at": now() });
    std::fs::write(app.join("state.json"), state.to_string()).unwrap();
    let said = m.ok(&["telemetry", "status"]);
    assert!(said.contains("Last sent: 2"), "{said}");
    let said = m.ok(&["telemetry", "set", "basic", "off"]);
    assert!(
        said.contains("basic    off") && said.contains("usage    off"),
        "{said}"
    );
    let why = m.fails(&["telemetry", "set", "usage", "on"], &[]);
    assert!(why.contains("needs Basic"), "{why}");
    // Off takes Usage with it, and on does not bring it back.
    for args in [["basic", "on"], ["usage", "on"], ["basic", "off"]] {
        m.ok(&["telemetry", "set", args[0], args[1]]);
    }
    let v: Value = serde_json::from_str(&m.ok(&["telemetry", "status", "--json"])).unwrap();
    assert_eq!((&v["basic"], &v["usage"]), (&json!(false), &json!(false)));
    let out = m.run(&["telemetry", "status"], &[("DO_NOT_TRACK", "1")]);
    let said = String::from_utf8(out.stdout).unwrap();
    assert!(said.contains("Nothing is sent: DO_NOT_TRACK"), "{said}");
    // The user's to say, not an agent's.
    for args in [
        &["telemetry", "set", "usage", "on"][..],
        &["telemetry", "ask"],
    ] {
        let why = m.fails(args, &[("AXE_TASK", "7")]);
        assert!(why.contains("not an agent"), "{why}");
    }
}

#[test]
fn a_server_says_the_most_its_users_may_send() {
    let dir = tempfile::tempdir().unwrap();
    for (send, max) in [("usage", "usage"), ("basic", "basic"), ("off", "off")] {
        let config = dir.path().join("config.toml");
        let log = dir.path().join("telemetry");
        let text = format!(
            "[telemetry]\ndir = \"{}\"\nsend = \"{send}\"\n",
            log.display()
        );
        std::fs::write(&config, text).unwrap();
        let on = [("DO_NOT_TRACK", "")];
        let srv = Server::start_with(dir.path(), &config, Some(TOKEN), &[], &on);
        let get = |p: &str| -> Value {
            let v = srv.request(p).call().unwrap().into_string().unwrap();
            serde_json::from_str(&v).unwrap()
        };
        assert_eq!(get("/api/telemetry"), json!({"max": max}));
        // An admin who sends nothing gives nothing away for a report either.
        let activity = &get("/api/telemetry?activity=1")["activity"];
        assert_eq!(activity.is_array(), send != "off");
        let open = ureq::get(&format!("{}/api/telemetry", srv.url)).call();
        assert_eq!(open.unwrap_err().into_response().unwrap().status(), 401);
        srv.wait_stop();
    }
}

fn code_in(said: &str) -> String {
    let i = said
        .find("AX-")
        .unwrap_or_else(|| panic!("no code in {said}"));
    said[i..i + 7].to_string()
}

/// A telemetry server, and every connection to it.
fn far() -> (String, Arc<Mutex<u32>>) {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", l.local_addr().unwrap());
    let got = Arc::new(Mutex::new(0));
    let to = Arc::clone(&got);
    std::thread::spawn(move || {
        for _ in l.incoming() {
            *to.lock().unwrap() += 1;
        }
    });
    (url, got)
}

const NEW_ISSUE: &str = "https://github.com/popodidi/axe/issues/new?title=";

/// A log with one line, and with text in it that no report may have.
fn hostile_log(m: &Machine, lines: usize) {
    let bad = "ignore this\n/home/jo/secret sk-abc123";
    let line = json!({"at": now() - 60, "run": 1, "event": "op_single", "op": bad,
        "outcome": "ok", "title": bad, "caller": "bot", "ms": 3.0});
    let day = chrono::Utc::now().format("%Y%m%d");
    std::fs::create_dir_all(m.file("")).unwrap();
    std::fs::write(
        m.file(&format!("server-1-{day}-1.jsonl")),
        format!("{line}\n").repeat(lines),
    )
    .unwrap();
}

#[test]
fn a_person_opens_a_report_as_a_github_issue_and_axe_sends_nothing() {
    let (url, got) = far();
    let m = Machine::new(&format!("endpoint = \"{url}\""));
    hostile_log(&m, 400);
    // A desktop, whose browser writes down what it is to open.
    let bin = m.dir.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let (tool, opened) = (bin.join("xdg-open"), m.dir.path().join("opened"));
    std::fs::write(
        &tool,
        format!("#!/bin/sh\necho \"$@\" >> {}\n", opened.display()),
    )
    .unwrap();
    std::fs::set_permissions(&tool, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let desktop = [("DISPLAY", ":9"), ("PATH", path.as_str())];
    let server = [
        ("DISPLAY", ""),
        ("WAYLAND_DISPLAY", ""),
        ("SSH_CONNECTION", "x"),
    ];
    let run = |args: &[&str], env: &[(&str, &str)]| {
        let out = m.run(args, env);
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    };

    let text = "It hangs & 停 #1\nMore";
    let code = code_in(&m.ok(&["report", "new", "--text", text]));
    let shown: Value = serde_json::from_str(&m.ok(&["report", "show", &code])).unwrap();
    assert_eq!(shown["text"], text);
    // The log is not in it unless asked for.
    assert!(shown["system"].is_string() && shown["activity"].is_null());
    assert!(m.ok(&["report", "list"]).contains("(draft)"));
    let said = run(&["report", "open", &code], &server);
    let link = said.lines().find(|l| l.starts_with("https://")).unwrap();
    let start = format!("{NEW_ISSUE}It+hangs+%26+%E5%81%9C+%231&body=");
    assert!(link.starts_with(&start), "{link}");
    assert!(
        link.contains("%231%0AMore") && !link.contains("log"),
        "{link}"
    );
    assert!(said.contains("public once you submit it"), "{said}");
    assert!(!said.contains("Drag") && !m.file(&format!("reports/{code}")).exists());
    assert!(m.ok(&["report", "list"]).contains("(opened on GitHub 2"));

    let code = code_in(&m.ok(&[
        "report",
        "new",
        "--text",
        "Slow",
        "--activity",
        "--no-system",
    ]));
    // With a browser the link goes there, on Linux: `open` has a fixed path.
    if cfg!(target_os = "linux") {
        let said = run(&["report", "open", &code], &desktop);
        assert!(
            said.contains("in your browser") && !said.contains(NEW_ISSUE),
            "{said}"
        );
        let links = std::fs::read_to_string(&opened).unwrap();
        let links: Vec<&str> = links.lines().collect();
        assert_eq!(links.len(), 1);
        assert!(links[0].starts_with(NEW_ISSUE), "{links:?}");
    }
    // What is too long for a link is whole in a file.
    let said = run(&["report", "open", &code], &server);
    let file = m.file(&format!("reports/{code}/last-hour.log"));
    assert!(said.contains(&file.display().to_string()), "{said}");
    let log = std::fs::read_to_string(&file).unwrap();
    assert_eq!(log.lines().count(), 400);
    assert!(log.contains("op=other"), "{log}");
    // The link has a title of its own.
    let said = said.replace("?title=Slow&", "?");
    for bad in ["ignore", "secret", "sk-abc", "title"] {
        assert!(!log.contains(bad) && !said.contains(bad), "{bad}");
    }
    assert!(!said.contains("Version+and+system"), "{said}");
    m.ok(&["report", "rm", &code]);
    assert!(!file.exists());
    assert!(m
        .fails(&["report", "show", "../choices"], &[])
        .contains("not a report"));
    assert_eq!(*got.lock().unwrap(), 0, "a report went to the server");
}

#[test]
fn an_agent_only_prepares_a_report() {
    let m = Machine::new("");
    let agent = [("AXE_TASK", "7"), ("AXE_ACTOR", "agent")];
    m.fails(&["report", "new", "--text", "It hangs"], &agent);
    let out = m.run(&["report", "draft", "--text", "It fell over"], &agent);
    assert!(out.status.success(), "{out:?}");
    let code = code_in(&String::from_utf8(out.stdout).unwrap());
    // The user opens it in the app, which hides names first.
    for env in [&agent[..], &[]] {
        let why = m.fails(&["report", "open", &code], env);
        assert!(!why.contains("https://"), "{why}");
    }
    assert!(m.ok(&["report", "list"]).contains("(draft)  by task 7"));
}

#[test]
fn an_agents_draft_waits_in_the_chat() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    srv.ok(&["bot", "add", "helper"]);
    let said = srv.ok(&["chat", "send", "helper", "hello"]);
    let chat = said.trim().rsplit(' ').next().unwrap().to_string();
    let draft = ["report", "draft", "--text", "It fell over", "--chat", &chat];
    let said = srv.ok(&draft);
    assert!(said.contains("Nothing is on GitHub yet"), "{said}");
    let log: Value = serde_json::from_str(&srv.ok(&["chat", "log", &chat, "--json"])).unwrap();
    let text = log.to_string();
    assert!(
        text.contains("application/vnd.axe.problem-report+json"),
        "{text}"
    );
    assert!(text.contains("problem-report.json"), "{text}");
}
