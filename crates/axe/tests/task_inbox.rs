//! A note or spec edit made by someone else while a task runs reaches the
//! running Claude Code session through the PostToolUse hook the node installs.
mod common;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axe::task_inbox::{read_cursor, write_cursor};
use common::{Server, TOKEN};
use serde_json::Value;

/// Fake Claude Code agent: notes once itself, copies the run folder's
/// settings, then runs the PostToolUse hook command twice, each after a
/// hold file is removed.
const AGENT: &str = r#"
out="$INBOXTEST_OUT"
hold() { while [ -e "$out/$1" ]; do sleep 0.05; done; }
"$AXE_BIN" task note "$AXE_TASK" "my own progress"
cp .claude/settings.json "$out/settings"
cp .claude/axe-task-inbox "$out/cursor"
touch "$out/ready"
hold hold1
"$AXE_BIN" task inbox --hook post-tool > "$out/post1" < /dev/null
hold hold2
echo '{"tool_name":"Bash"}' | "$AXE_BIN" task inbox --hook post-tool > "$out/post2"
"$AXE_BIN" task set "$AXE_TASK" --state done
"#;

fn write_config(dir: &Path) -> std::path::PathBuf {
    let ws = dir.join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let cfg = format!(
        r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[worktrees]

[agents.claude]
cmd = ["sh", "-c", {agent}, "fake", "{{prompt}}"]
session = "preset"
harness = "claude-code"

"#,
        ws = ws.display(),
        logs = dir.join("logs").display(),
        agent = serde_json::to_string(AGENT).unwrap(),
    );
    let path = dir.join("config.toml");
    std::fs::write(&path, cfg).unwrap();
    path
}

fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_note_added_mid_run_reaches_the_running_session() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = write_config(dir.path());
    let out = dir.path().join("out");
    std::fs::create_dir_all(&out).unwrap();
    for h in ["hold1", "hold2"] {
        std::fs::write(out.join(h), "").unwrap();
    }
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "a",
        "--title",
        "t",
        "--detail",
        "old scope",
    ]);
    // A note before the run is history the session reads itself.
    srv.ok(&["task", "note", "1", "before the run"]);
    let outs = out.display().to_string();
    let _d = srv.dispatcher(&[], &[("INBOXTEST_OUT", &outs)]);
    wait_for("run start", 30, || out.join("ready").exists());

    let settings: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("settings")).unwrap()).unwrap();
    let hook = &settings["hooks"]["PostToolUse"][0];
    assert_eq!(hook["matcher"], "*");
    let cmd = hook["hooks"][0]["command"].as_str().unwrap();
    assert!(cmd.ends_with(" task inbox --hook post-tool"), "{cmd}");

    // The node starts the cursor after the history, before the run.
    let first: i64 = std::fs::read_to_string(out.join("cursor"))
        .unwrap()
        .parse()
        .unwrap();
    let events = srv.get("/api/tasks/1/events");
    let id_of = |kind: &str| {
        let mut of_kind = events.as_array().unwrap().iter();
        let e = of_kind.find(|e| e["kind"] == kind).unwrap();
        e["id"].as_i64().unwrap()
    };
    assert!(
        id_of("note") < first && first < id_of("run_start"),
        "{first} in {events}"
    );

    // Someone else notes and edits the spec while the session runs.
    srv.ok(&[
        "task",
        "note",
        "1",
        "form already sent; do not send another",
    ]);
    srv.ok(&["task", "set", "1", "--detail", "new scope"]);
    std::fs::remove_file(out.join("hold1")).unwrap();
    wait_for("first hook", 20, || {
        std::fs::metadata(out.join("post1")).is_ok_and(|m| m.len() > 0)
    });
    let post: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("post1")).unwrap()).unwrap();
    assert_eq!(post["hookSpecificOutput"]["hookEventName"], "PostToolUse");
    let ctx = post["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap();
    assert!(
        ctx.starts_with("axe task 1: changed by someone else"),
        "{ctx}"
    );
    assert!(
        ctx.contains("note: form already sent; do not send another"),
        "{ctx}"
    );
    assert!(
        ctx.contains("-old scope") && ctx.contains("+new scope"),
        "{ctx}"
    );
    assert!(!ctx.contains("before the run"), "{ctx}");
    assert!(!ctx.contains("my own progress"), "{ctx}");

    // Delivered once: the next tool call hears nothing new.
    std::fs::remove_file(out.join("hold2")).unwrap();
    wait_for("task done", 20, || {
        srv.ok(&["task", "show", "1"]).contains("state: done")
    });
    assert_eq!(std::fs::read_to_string(out.join("post2")).unwrap(), "");
}

/// Forwards GETs to `srv`, recording each target and the size of its answer.
/// With `old`, drops the query first, as a server from before `?after=`
/// ignores it.
struct Proxy {
    url: String,
    seen: Arc<Mutex<Vec<(String, usize)>>>,
}

impl Proxy {
    fn start(srv: &Server, old: bool) -> Proxy {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (log, to) = (Arc::clone(&seen), srv.url.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut head = Vec::new();
                let mut byte = [0];
                while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap() == 1 {
                    head.push(byte[0]);
                }
                let head = String::from_utf8(head).unwrap();
                let target = head.split_whitespace().nth(1).unwrap().to_string();
                let sent = match old {
                    true => target.split('?').next().unwrap(),
                    false => &target,
                };
                let body = ureq::get(&format!("{to}{sent}"))
                    .set("Authorization", &format!("Bearer {TOKEN}"))
                    .call()
                    .unwrap()
                    .into_string()
                    .unwrap();
                log.lock().unwrap().push((target, body.len()));
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        Proxy { url, seen }
    }

    /// The last request's target and answer size.
    fn last(&self) -> (String, usize) {
        self.seen.lock().unwrap().last().unwrap().clone()
    }
}

/// One tool call's hook in run folder `dir`: the text it adds, if any.
fn hook(srv: &Server, proxy: &Proxy, dir: &Path) -> Option<String> {
    let out = srv
        .cli(&["task", "inbox", "--hook", "post-tool"])
        .env("AXE_SERVER", &proxy.url)
        .env("AXE_TASK", "1")
        .env("AXE_SESSION", "me")
        .env("AXE_WORKTREE", dir)
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert!(out.status.success() && out.stderr.is_empty(), "{out:?}");
    if out.stdout.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    let text = v["hookSpecificOutput"]["additionalContext"].as_str();
    Some(text.unwrap().to_string())
}

fn hook_asks_only_for_later_events(old: bool) {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let proxy = Proxy::start(&srv, old);
    let run = dir.path().join("run");
    std::fs::create_dir_all(run.join(".claude")).unwrap();
    let hook = || hook(&srv, &proxy, &run);
    let run_starts = || {
        let c = axe::db::open(&srv.db).unwrap();
        c.execute(
            "INSERT INTO events (task_id, at, actor, kind, body)
             VALUES (1, '2026-01-01T00:00:00Z', 'dispatcher', 'run_start', '{}')",
            [],
        )
        .unwrap();
        c.last_insert_rowid()
    };
    srv.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--title",
        "t",
        "--detail",
        "old scope",
    ]);
    let long = "x".repeat(50_000);
    srv.ok(&["task", "note", "1", &format!("history {long}")]);
    run_starts();
    srv.ok(&["task", "note", "1", "early news"]);

    // No cursor (a node that wrote none): the whole log, once.
    let first = hook().unwrap();
    assert!(first.contains("early news"), "{first}");
    assert!(!first.contains("history"), "{first}");
    assert_eq!(proxy.last().0, "/api/tasks/1/events");
    assert!(proxy.last().1 > 50_000);

    // From here on, only what follows the cursor.
    let quiet = || {
        let before = read_cursor(&run).unwrap();
        assert_eq!(hook(), None);
        assert_eq!(read_cursor(&run), Some(before));
        let (target, bytes) = proxy.last();
        assert_eq!(target, format!("/api/tasks/1/events?after={before}"));
        match old {
            true => assert!(bytes > 50_000, "{bytes}"),
            false => assert_eq!(bytes, "[]".len()),
        }
    };
    quiet();
    let changes: [(&[&str], &str); 4] = [
        (&["task", "note", "1", "mid-run note"], "mid-run note"),
        (&["task", "set", "1", "--detail", "new scope"], "+new scope"),
        // Only a held task takes an approval.
        (&["task", "set", "1", "--state", "blocked"], "blocked"),
        (
            &["task", "approve", "1", "--sha", "abc1234", "--scope", "web"],
            "abc1234",
        ),
    ];
    for (change, text) in changes {
        srv.ok(change);
        let news = hook().unwrap();
        assert!(news.contains(text), "{news}");
        assert!(!news.contains("early news"), "{news}");
        assert!(old || proxy.last().1 < 2_000, "{:?}", proxy.last());
        quiet();
    }

    // Resumed in the same folder: what came between the runs is the log the
    // session reads at its start, what came since is news.
    let old_cursor = read_cursor(&run).unwrap();
    srv.ok(&["task", "note", "1", "between runs"]);
    let start = run_starts();
    srv.ok(&["task", "note", "1", "after the resume"]);
    let news = hook().unwrap();
    assert!(news.contains("after the resume"), "{news}");
    assert!(!news.contains("between runs"), "{news}");
    assert!(old_cursor < start && start < read_cursor(&run).unwrap());
    quiet();

    // The cursor a node writes before a run misses nothing after its start.
    write_cursor(&run, start - 1).unwrap();
    let news = hook().unwrap();
    assert!(news.contains("after the resume"), "{news}");
    assert!(!news.contains("between runs"), "{news}");
    quiet();

    // `axe task log --after` prints the same with either server.
    let log = srv
        .cli(&["task", "log", "1", "--after", &start.to_string()])
        .env("AXE_SERVER", &proxy.url)
        .output()
        .unwrap();
    let log = String::from_utf8(log.stdout).unwrap();
    assert_eq!(log.lines().count(), 1, "{log}");
    assert!(log.contains("after the resume"), "{log}");
}

#[test]
fn the_hook_downloads_only_events_after_its_cursor() {
    hook_asks_only_for_later_events(false);
}

#[test]
fn the_hook_works_with_a_server_that_ignores_the_cursor() {
    hook_asks_only_for_later_events(true);
}
