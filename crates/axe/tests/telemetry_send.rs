//! What is sent of the activity log, end to end (`axe-core`
//! `telemetry/send.rs`): a real server and node, and a destination that
//! writes down everything it gets.
mod common;

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axe_telemetry::{Batch, Level, Reply};
use common::{Server, TOKEN};
use serde_json::{json, Value};

/// Turns the log on whatever this machine sets, and shortens its timers.
const ON: [(&str, &str); 2] = [("DO_NOT_TRACK", ""), ("AXE_TEST_TIMER_DIVISOR", "50")];
const MARK: &str = "zq7marker";

const STORE: u8 = 0;
/// Takes the upload and never answers.
const HANG: u8 = 1;

/// The head and body of a request.
type Got = (String, Vec<u8>);

/// The destination.
struct Far {
    url: String,
    does: Arc<AtomicU8>,
    got: Arc<Mutex<Vec<Got>>>,
}

impl Far {
    fn new() -> Far {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let far = Far {
            url: format!("http://{}", listener.local_addr().unwrap()),
            does: Arc::default(),
            got: Arc::default(),
        };
        let (does, got) = (Arc::clone(&far.does), Arc::clone(&far.got));
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                let (does, got) = (Arc::clone(&does), Arc::clone(&got));
                std::thread::spawn(move || {
                    while let Some((head, body)) = request(&mut s) {
                        let id = axe_telemetry::read(&body).map(|b| b.id);
                        got.lock().unwrap().push((head, body));
                        if does.load(Ordering::SeqCst) == HANG {
                            std::thread::sleep(Duration::from_secs(120));
                            return;
                        }
                        let reply = Reply {
                            batch_id: id.unwrap_or_default(),
                            latest: None,
                        }
                        .write();
                        let head =
                            format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", reply.len());
                        let _ = s.write_all(&[head.as_bytes(), &reply].concat());
                    }
                });
            }
        });
        far
    }

    fn requests(&self) -> usize {
        self.got.lock().unwrap().len()
    }

    fn batches(&self) -> Vec<Batch> {
        let got = self.got.lock().unwrap();
        got.iter()
            .map(|(_, b)| axe_telemetry::read(b).unwrap())
            .collect()
    }

    fn has(&self, app: &str, basic: bool) -> bool {
        self.batches()
            .iter()
            .any(|b| b.sender.app == app && is_basic(b) == basic)
    }
}

fn request(s: &mut std::net::TcpStream) -> Option<(String, Vec<u8>)> {
    let (mut head, mut byte) = (vec![], [0]);
    while !head.ends_with(b"\r\n\r\n") {
        s.read_exact(&mut byte).ok()?;
        head.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
    let len = head.split("content-length: ").nth(1)?.split('\r').next()?;
    let mut body = vec![0; len.parse().ok()?];
    s.read_exact(&mut body).ok()?;
    Some((head, body))
}

fn is_basic(b: &Batch) -> bool {
    matches!(b.level, Level::Basic { .. })
}

fn now() -> u64 {
    chrono::Utc::now().timestamp() as u64
}

struct Rig {
    dir: tempfile::TempDir,
    config: PathBuf,
}

impl Rig {
    fn new(more: &str) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        let at = |n: &str| dir.path().join(n).display().to_string();
        let text = format!(
            r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[telemetry]
dir = "{log}"
{more}

[agents.quiet]
cmd = ["sh", "-c", "exit 3", "quiet", "{{prompt}}"]
bot_args = []
"#,
            ws = at("ws"),
            logs = at("logs"),
            log = at("telemetry"),
        );
        std::fs::write(&config, text).unwrap();
        std::fs::create_dir_all(dir.path().join("ws")).unwrap();
        std::fs::create_dir_all(dir.path().join("telemetry")).unwrap();
        Rig { dir, config }
    }

    fn to(far: &Far) -> Rig {
        Rig::new(&format!("endpoint = \"{}\"", far.url))
    }

    fn log(&self) -> PathBuf {
        self.dir.path().join("telemetry")
    }

    /// The notice was shown and Usage answered three hours ago.
    fn choose(&self, usage: bool) {
        let at = now() - 3 * 3600;
        let c = json!({"notice_at": at, "usage": usage, "usage_at": at});
        std::fs::write(self.log().join("choices.json"), c.to_string()).unwrap();
    }

    /// What `process` did in the hour before this one, which is returned.
    fn did(&self, process: &str, lines: &[Value]) -> u64 {
        let at = now() / 3600 * 3600 - 3600;
        let day = chrono::DateTime::from_timestamp(at as i64, 0).unwrap();
        let path = self
            .log()
            .join(format!("{process}-1-{}-1.jsonl", day.format("%Y%m%d")));
        let text: String = lines
            .iter()
            .map(|l| {
                let mut l = l.clone();
                l["at"] = json!(at);
                l["run"] = json!(at);
                format!("{l}\n")
            })
            .collect();
        std::fs::write(path, text).unwrap();
        at
    }

    fn server(&self, env: &[(&str, &str)]) -> Server {
        Server::start_with(self.dir.path(), &self.config, Some(TOKEN), &[], env)
    }

    fn inspect(&self, args: &[&str]) -> String {
        let out = std::process::Command::new(common::BIN)
            .args(["telemetry", "inspect"])
            .args(args)
            .env("AXE_CONFIG", &self.config)
            .envs(ON)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    }
}

fn op(count: u64) -> Value {
    json!({"event": "op", "op": "task.list", "caller": "bot", "outcome": "ok", "count": count})
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    // Usage may wait for the second minute of an hour.
    let end = Instant::now() + Duration::from_secs(120);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Off, `DO_NOT_TRACK=1`, no notice (Axe (macOS) runs it, and shows its own)
/// or a build as it is: not one connection.
#[test]
fn nothing_leaves_without_a_clear_yes() {
    let cases: [(&str, bool, bool, &str); 6] = [
        ("", true, true, "0"),
        ("endpoint", false, true, "0"),
        ("endpoint", true, true, "1"),
        ("endpoint, enabled = false", true, true, "0"),
        ("endpoint, send = \"off\"", true, true, "0"),
        // The control: the same with everything allowed.
        ("endpoint", true, false, "0"),
    ];
    std::thread::scope(|s| {
        for (config, told, silent, dnt) in cases {
            s.spawn(move || {
                let far = Far::new();
                let lines = config.replace("endpoint", &format!("endpoint = \"{}\"", far.url));
                let rig = Rig::new(&lines.replace(", ", "\n"));
                if told {
                    rig.choose(true);
                }
                rig.did("server", &[op(1)]);
                rig.did("node", &[op(1)]);
                let desktop = if told { "" } else { "this-mac" };
                let env = [
                    ("DO_NOT_TRACK", dnt),
                    ("AXE_DESKTOP_PROFILE", desktop),
                    ON[1],
                ];
                let srv = rig.server(&env);
                let node = srv.dispatcher(&[], &env);
                if !silent {
                    wait_for("the first batch", || far.requests() > 0);
                    return;
                }
                // Several looks of the sender, about one a second here.
                std::thread::sleep(Duration::from_secs(6));
                node.stop();
                srv.wait_stop();
                assert_eq!(far.requests(), 0, "{config} told={told} DO_NOT_TRACK={dnt}");
                assert!(!rig.log().join("send").exists(), "{config}");
            });
        }
    });
}

/// A second node with the log off (a test, another config) leaves what the
/// running one keeps alone. Once that one is gone, it is turned off.
#[test]
fn off_in_a_second_process_does_not_turn_off_the_first() {
    use fs2::FileExt as _;
    for (more, dnt) in [("", "1"), ("\nenabled = false", "0")] {
        let far = Far::new();
        let rig = Rig::new(&format!("endpoint = \"{}\"{more}", far.url));
        rig.choose(true);
        let send = rig.log().join("send/node");
        std::fs::create_dir_all(&send).unwrap();
        let state = send.join("state.json");
        let since = now() - 3 * 3600;
        std::fs::write(&state, json!({"since": [since, since]}).to_string()).unwrap();
        let batch = send.join(format!("{}.1-usage-5-{}.batch", now(), "c".repeat(32)));
        std::fs::write(&batch, "x").unwrap();
        let running = std::fs::File::create(rig.log().join("node-1.lock")).unwrap();
        running.try_lock_exclusive().unwrap();

        let env = [("DO_NOT_TRACK", dnt), ON[1]];
        let srv = rig.server(&env);
        let on = || {
            let node = srv.dispatcher(&["--once"], &env).wait();
            assert!(node.status.success(), "{node:?}");
            let s: Value = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
            (batch.exists(), s["since"][1].is_u64())
        };
        assert_eq!(on(), (true, true), "{more} {dnt}: another one runs");
        drop(running);
        assert_eq!(on(), (false, false), "{more} {dnt}: none runs");
        srv.wait_stop();
        assert_eq!(far.requests(), 0);
    }
}

/// How long a bot took to answer is Usage: with Basic alone it stays here.
#[test]
fn agent_runs_are_sent_only_with_usage() {
    for usage in [false, true] {
        let far = Far::new();
        let rig = Rig::to(&far);
        rig.choose(usage);
        let run = json!({"event": "agent_run", "harness": "codex", "model": "gpt-6.2-sol",
            "trigger": "chat", "session_kind": "fresh", "outcome": "ok", "count": 1,
            "last_reply_under_45s": 1});
        rig.did("server", &[run]);
        let srv = rig.server(&ON);
        wait_for("a batch", || far.has("server", !usage));
        if !usage {
            // Several looks of the sender, about one a second here.
            std::thread::sleep(Duration::from_secs(5));
        }
        srv.wait_stop();
        let batches = far.batches();
        let events = batches.iter().flat_map(|b| &b.events);
        let sent: Vec<_> = events.filter(|e| e.name == "agent_run").collect();
        assert_eq!(sent.len(), usize::from(usage), "{batches:?}");
        for e in sent {
            let n = e.get("last_reply_under_45s");
            assert_eq!(n, Some(axe_telemetry::Value::Count(1)), "{e:?}");
            assert_eq!(
                e.get("model"),
                Some(axe_telemetry::Value::Name("gpt-6.2-sol"))
            );
        }
    }
}

/// How much there is goes out with Usage only. Nothing that was not read is
/// sent, and 0 is.
#[test]
fn the_daily_count_is_sent_only_with_usage() {
    for usage in [false, true] {
        let far = Far::new();
        let rig = Rig::to(&far);
        rig.choose(usage);
        let line = |item: &str, total: &str, active: &str| json!({"event": "scale", "item": item, "total": total, "active": active, "count": 1});
        rig.did(
            "server",
            &[line("routine", "3_to_5", "0"), line("node", "1", "none")],
        );
        let srv = rig.server(&ON);
        wait_for("a batch", || far.has("server", !usage));
        if !usage {
            // Several looks of the sender, about one a second here.
            std::thread::sleep(Duration::from_secs(5));
        }
        srv.wait_stop();
        let batches = far.batches();
        let events = batches.iter().flat_map(|b| &b.events);
        let sent: Vec<_> = events.filter(|e| e.name == "scale").collect();
        assert_eq!(sent.len(), 2 * usize::from(usage), "{batches:?}");
        if let [a, b] = sent[..] {
            let name = |e: &axe_telemetry::Event, f: &str| match e.get(f) {
                Some(axe_telemetry::Value::Name(n)) => Some(n),
                None => None,
                v => panic!("{f} is {v:?}"),
            };
            let of = |item| [a, b].into_iter().find(|e| name(e, "item") == Some(item));
            let (routine, node) = (of("routine").unwrap(), of("node").unwrap());
            assert_eq!(name(routine, "total"), Some("3_to_5"));
            assert_eq!(name(routine, "active"), Some("0"));
            assert_eq!(name(node, "total"), Some("1"));
            assert_eq!(name(node, "active"), None);
        }
    }
}

/// A server counts once a day, however often it starts, whether it stopped
/// by itself or was killed.
#[test]
fn a_restart_does_not_count_again() {
    let rig = Rig::new("");
    let scale = || -> Vec<Value> {
        let all = rig.inspect(&["--json"]);
        let lines = all.lines().filter_map(|l| serde_json::from_str(l).ok());
        lines.filter(|v: &Value| v["event"] == "scale").collect()
    };
    let day = || now() / 86_400;
    let started = day();
    for _ in 0..3 {
        // Dropped at the end: killed.
        let srv = rig.server(&ON);
        wait_for("the day's count", || !scale().is_empty());
        // Time for a second one, and for the writer.
        std::thread::sleep(Duration::from_secs(3));
        drop(srv);
    }
    rig.server(&ON).wait_stop();
    let all = scale();
    if day() == started {
        assert_eq!(all.len(), 5, "{all:?}");
    }
    for l in &all {
        assert_eq!(l["count"], 1, "{l}");
        // No node ran here, so there is none of anything.
        assert_eq!(l["total"], "0", "{l}");
    }
}

/// Basic comes from each process itself, Usage of the node through the
/// server, and each batch holds only what its level's list has.
#[test]
fn each_level_sends_only_its_own_and_never_what_a_user_wrote() {
    let far = Far::new();
    let rig = Rig::to(&far);
    rig.choose(false);
    // Text where a name belongs, a field that is not listed and an event
    // that is not either: none of it can be sent.
    let mut odd = op(7);
    odd["op"] = json!(MARK);
    odd["title"] = json!(MARK);
    odd["ms"] = json!(MARK);
    let not_listed = json!({"event": MARK, "count": 1});
    rig.did("server", &[op(3), odd.clone(), not_listed.clone()]);
    rig.did("node", &[op(4), odd, not_listed]);

    let srv = rig.server(&ON);
    let node = srv.dispatcher(&[], &[&ON[..], &[("AXE_ACTOR", "dispatcher")]].concat());
    wait_for("Basic", || far.has("server", true) && far.has("node", true));
    // Real work with the marker everywhere a user writes.
    let detail = rig.dir.path().join(format!("{MARK}.md"));
    std::fs::write(&detail, format!("## Outcome\n{MARK}\n")).unwrap();
    let detail = detail.display().to_string();
    let bot = format!("{MARK}-bot");
    let spec = rig.dir.path().join("bot.json");
    let identity = json!({"name": bot, "labels": [MARK], "agent": "quiet",
        "identity": MARK, "conduct": MARK});
    std::fs::write(&spec, identity.to_string()).unwrap();
    srv.ok(&["bot", "add", "--file", &spec.display().to_string()]);
    let owner = format!("bot:{bot}");
    srv.ok(&[
        "task",
        "add",
        "--title",
        MARK,
        "--detail-file",
        &detail,
        "--owner",
        &owner,
    ]);
    srv.ok(&["doc", "set", &format!("{MARK}/a.md"), &detail, "-m", MARK]);
    srv.ok(&["bot", "wake", &bot, "--now", "--note", MARK]);
    for path in [format!("/{MARK}"), format!("/api/tasks/{MARK}?q={MARK}")] {
        let _ = srv.request(&path).set("X-Mark", MARK).call();
    }
    std::thread::sleep(Duration::from_secs(3));
    assert!(far.batches().iter().all(is_basic), "no yes to Usage yet");
    node.stop();
    srv.wait_stop();

    // What was just recorded, as if it were an hour ago.
    for f in std::fs::read_dir(rig.log()).unwrap().flatten() {
        if f.path().extension().is_some_and(|e| e == "jsonl") {
            let text = std::fs::read_to_string(f.path()).unwrap();
            let this_hour = now() / 3600 * 3600;
            let moved: String = text
                .lines()
                .map(|l| {
                    let mut l: Value = serde_json::from_str(l).unwrap();
                    let at = l["at"].as_u64().unwrap();
                    if at >= this_hour {
                        l["at"] = json!(at - 3600);
                    }
                    format!("{l}\n")
                })
                .collect();
            std::fs::write(f.path(), moved).unwrap();
        }
    }
    // And the yes from before that, not one that came just now.
    std::fs::remove_dir_all(rig.log().join("send")).unwrap();
    rig.choose(true);
    let srv = rig.server(&ON);
    let node = srv.dispatcher(&[], &[&ON[..], &[("AXE_ACTOR", "dispatcher")]].concat());
    wait_for("Usage", || {
        far.has("server", false) && far.has("node", false)
    });
    node.stop();
    srv.wait_stop();

    let batches = far.batches();
    let ops = |app: &str| -> u64 {
        let of = batches.iter().filter(|b| b.sender.app == app);
        let events = of.flat_map(|b| &b.events).filter(|e| e.name == "op");
        let counts = events.filter_map(|e| match e.get("count") {
            Some(axe_telemetry::Value::Count(n)) if e.at < now() / 3600 * 3600 => Some(n),
            _ => None,
        });
        counts.sum()
    };
    assert_eq!(ops("node"), 11, "each count once");
    assert!(ops("server") > 10, "the seeded and the real ones");
    for b in &batches {
        let known: &[&str] = match is_basic(b) {
            true => &["version_check", "crash", "critical_error"],
            false => &[],
        };
        assert!(!is_basic(b) || b.events.iter().all(|e| known.contains(&e.name)));
        assert_eq!(b.not_known, 0);
    }
    let got = far.got.lock().unwrap();
    for (head, body) in got.iter() {
        assert!(head.starts_with("post /v1/batches "), "{head}");
        let plain = axe_telemetry::plain(&axe_telemetry::read(body).unwrap()).unwrap();
        for bytes in [head.as_bytes(), body, &plain] {
            let text = String::from_utf8_lossy(bytes).to_lowercase();
            assert!(!text.contains(MARK), "{text}");
        }
    }
    // The node's Usage went through the server.
    let rows = rig.inspect(&["--json"]);
    let relayed = |l: &str| l.contains("\"/api/telemetry\"") && l.contains("\"status\":200");
    assert!(rows.lines().any(relayed), "{rows}");
}

/// The destination takes an upload and says nothing: axe answers as always
/// and stops at once; killed there, the batch comes again with its id.
#[test]
fn a_destination_that_hangs_delays_nothing_and_a_kill_loses_nothing() {
    let far = Far::new();
    far.does.store(HANG, Ordering::SeqCst);
    let rig = Rig::to(&far);
    rig.choose(true);
    let hour = rig.did("server", &[op(5)]);
    let mut srv = rig.server(&ON);
    wait_for("an upload", || far.requests() > 0);
    let slowest = (0..50)
        .map(|_| {
            let t = Instant::now();
            srv.get("/api/version");
            t.elapsed()
        })
        .max()
        .unwrap();
    assert!(slowest < Duration::from_secs(2), "{slowest:?}");
    let waiting = rig.inspect(&["--outgoing", "--json"]);
    assert!(waiting.contains("\"process\":\"server\""), "{waiting}");
    srv.child.kill().unwrap();
    srv.child.wait().unwrap();

    let srv = rig.server(&ON);
    wait_for("the next upload", || far.requests() > 1);
    let t = Instant::now();
    srv.wait_stop();
    assert!(t.elapsed() < Duration::from_secs(8), "{:?}", t.elapsed());

    far.does.store(STORE, Ordering::SeqCst);
    let srv = rig.server(&ON);
    let first = far.batches()[0].id;
    let usage = || far.has("server", false);
    wait_for("everything", || usage() && far.requests() > 3);
    srv.wait_stop();
    let batches = far.batches();
    assert!(batches.iter().filter(|b| b.id == first).count() >= 3);
    let mut by_id = std::collections::BTreeMap::new();
    for b in &batches {
        by_id.insert(b.id, b.clone());
    }
    let counted: u64 = by_id
        .values()
        .flat_map(|b| &b.events)
        // Not what the server itself did, if a new hour began since.
        .filter(|e| e.at == hour)
        .filter_map(|e| match (e.name, e.get("count")) {
            ("op", Some(axe_telemetry::Value::Count(n))) => Some(n),
            _ => None,
        })
        .sum();
    assert_eq!(counted, 5);
}
