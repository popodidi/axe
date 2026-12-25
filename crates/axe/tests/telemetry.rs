//! The local activity log end to end (`axe-core` `telemetry.rs`): a real
//! server and node record what they do, nothing a user wrote gets in, a
//! crash keeps it, and the two switches turn it off.
mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

/// Turns it on whatever this machine sets (`.cargo/config.toml` turns it off
/// for tests), and shortens its timers.
const ON: [(&str, &str); 2] = [("DO_NOT_TRACK", ""), ("AXE_TEST_TIMER_DIVISOR", "50")];

struct Rig {
    dir: tempfile::TempDir,
    config: PathBuf,
}

impl Rig {
    fn new(more: &str) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config.toml");
        let at = |n: &str| dir.path().join(n).display().to_string();
        std::fs::write(
            &config,
            format!(
                r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[telemetry]
dir = "{log}"
{more}

[node_metrics]
sample_seconds = 1

[agents.quiet]
cmd = ["sh", "-c", "exit 3", "quiet", "{{prompt}}"]
bot_args = []
"#,
                ws = at("ws"),
                logs = at("logs"),
                log = at("telemetry"),
            ),
        )
        .unwrap();
        std::fs::create_dir_all(dir.path().join("ws")).unwrap();
        Rig { dir, config }
    }

    fn server(&self, env: &[(&str, &str)]) -> Server {
        Server::start_with(self.dir.path(), &self.config, Some(TOKEN), &[], env)
    }

    fn log(&self) -> PathBuf {
        self.dir.path().join("telemetry")
    }

    fn inspect(&self, args: &[&str], env: &[(&str, &str)]) -> String {
        let out = std::process::Command::new(common::BIN)
            .args(["telemetry", "inspect"])
            .args(args)
            .env("AXE_CONFIG", &self.config)
            .envs(env.iter().copied())
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    fn rows(&self) -> Vec<Value> {
        self.inspect(&["--json"], &ON)
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(60);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn has(rows: &[Value], want: Value) -> bool {
    rows.iter().any(|r| {
        want.as_object()
            .unwrap()
            .iter()
            .all(|(k, v)| r[k.as_str()] == *v)
    })
}

/// The text of every file under `dir`, whatever its name.
fn all_text(dir: &Path) -> String {
    std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name + "\n" + &String::from_utf8_lossy(&std::fs::read(e.path()).unwrap())
        })
        .collect()
}

#[test]
fn a_marker_in_everything_a_user_writes_never_reaches_the_log() {
    const MARK: &str = "zq7marker";
    let rig = Rig::new("");
    let srv = rig.server(&ON);
    let node = srv.dispatcher(&[], &[&ON[..], &[("AXE_ACTOR", "dispatcher")]].concat());

    // Bot names, prompts, labels, paths, docs, commands and environment.
    let bot = format!("{MARK}-bot");
    let file = |name: &str, v: String| {
        let p = rig.dir.path().join(name);
        std::fs::write(&p, v).unwrap();
        p.display().to_string()
    };
    let spec = json!({"name": bot, "labels": [MARK], "agent": "quiet",
        "identity": MARK, "conduct": MARK});
    srv.ok(&["bot", "add", "--file", &file("bot.json", spec.to_string())]);
    let owner = format!("bot:{bot}");
    let detail = file(&format!("{MARK}.md"), format!("## Outcome\n{MARK}\n"));
    srv.ok(&[
        "task",
        "add",
        "--title",
        MARK,
        "--detail-file",
        &detail,
        "--owner",
        &owner,
        "--label",
        MARK,
    ]);
    srv.ok(&["doc", "set", &format!("{MARK}/a.md"), &detail, "-m", MARK]);
    srv.ok(&["bot", "wake", &bot, "--now", "--note", MARK]);
    // A command that fails, and a folder that is not there: a warning with
    // both in its text.
    for (name, more) in [
        ("fails", &["--command", "echo zq7marker; exit 7"][..]),
        ("lost", &["--command", "true", "--cwd", "/zq7marker/none"]),
    ] {
        let name = format!("{MARK}-{name}");
        let env = format!("SECRET={MARK}");
        let args = [
            &["service", "set", &name][..],
            more,
            &["--restart", "never", "--env", &env, "--owner", &owner],
        ]
        .concat();
        srv.ok(&args);
    }
    // Paths, queries, headers, methods and bodies of requests that fail.
    for path in [
        format!("/{MARK}"),
        format!("/api/{MARK}?q={MARK}"),
        format!("/api/bots/{MARK}"),
        format!("/api/tasks/{MARK}"),
        format!("/b/{MARK}"),
    ] {
        let _ = srv.request(&path).set("X-Mark", MARK).call();
    }
    let post = |path: &str, body: &str| {
        let _ = ureq::request(MARK, &format!("{}{path}", srv.url)).call();
        let _ = ureq::post(&format!("{}{path}", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .set("Content-Type", "application/json")
            .send_string(body);
    };
    post("/api/tasks", &format!("{{\"{MARK}\": "));
    post(
        "/api/dispatcher/operation",
        &json!({"op": MARK}).to_string(),
    );

    // The node ran the work and logged about it.
    wait_for("the node's work", || {
        let rows = rig.rows();
        let ended = |program: &str| {
            rows.iter()
                .any(|r| r["event"] == "child_exit" && r["program"] == program)
        };
        ended("service") && ended("bot_run") && has(&rows, json!({"event": "machine"}))
    });
    let node_out = node.stop();
    let server_err = srv.wait_stop();
    let printed = format!("{}{server_err}", String::from_utf8_lossy(&node_out.stderr));
    assert!(
        printed.contains(MARK),
        "no process log line had the marker, so its error text was not tried: {printed}"
    );

    let text = all_text(&rig.log());
    assert!(!text.to_lowercase().contains(MARK), "{text}");
    for shown in [rig.inspect(&[], &ON), rig.inspect(&["--json"], &ON)] {
        assert!(!shown
            .replace(&rig.dir.path().display().to_string(), "")
            .contains(MARK));
    }
    // Everything above was recorded, under fixed names.
    let rows = rig.rows();
    for want in [
        json!({"process": "server", "event": "op", "op": "task.add", "caller": "owner", "outcome": "ok"}),
        json!({"event": "op", "op": "bot.add"}),
        json!({"event": "op", "op": "doc.set"}),
        json!({"event": "op", "op": "task.show", "outcome": "refused"}),
        json!({"event": "http", "method": "GET", "route": "other"}),
        json!({"event": "http", "method": "POST", "route": "/api/tasks"}),
        json!({"event": "db_wait", "connection": "write"}),
        json!({"event": "job", "job": "housekeeping"}),
        json!({"event": "job", "job": "scheduler"}),
        json!({"event": "stream", "stream": "node_link"}),
        json!({"process": "node", "event": "stream", "stream": "server_link"}),
        json!({"process": "node", "event": "call", "route": "/api/dispatcher/operation", "node_op": "bot_claim"}),
        json!({"event": "child_start", "program": "service"}),
        json!({"event": "child_exit", "program": "service", "outcome": "failed"}),
        json!({"event": "child_exit_single", "program": "service", "exit": 7}),
        json!({"event": "child_exit", "program": "bot_run", "outcome": "failed"}),
        json!({"process": "node", "event": "log", "level": "warn"}),
        json!({"process": "node", "event": "process", "after_crash": false}),
    ] {
        assert!(has(&rows, want.clone()), "not recorded: {want}\n{text}");
    }
    // Every line holds only listed fields, and text only from the lists.
    let known: Value = axe_core::telemetry::events::json();
    for r in &rows {
        let def = &known["events"][r["event"].as_str().unwrap()]["fields"];
        for (k, v) in r.as_object().unwrap() {
            if ["at", "run", "event", "process"].contains(&k.as_str()) {
                continue;
            }
            let kind = def[k].as_str().unwrap_or_else(|| panic!("{k}: {r}"));
            if let Some(s) = v.as_str() {
                let list = kind.strip_prefix("name:").map(|l| &known["names"][l]);
                let listed = list.is_some_and(|l| l.as_array().unwrap().iter().any(|n| n == s));
                let code = kind == "code" && s.starts_with("axe") && s.ends_with(".rs");
                assert!(
                    listed || code || s == "other" || s == "none",
                    "{k}={s}: {r}"
                );
            }
        }
    }
}

#[test]
fn a_killed_server_loses_nothing_it_had_kept() {
    let rig = Rig::new("");
    let mut srv = rig.server(&ON);
    srv.get("/api/version");
    let version = json!({"event": "op", "op": "meta.version"});
    wait_for("the hour so far", || has(&rig.rows(), version.clone()));
    srv.child.kill().unwrap();
    srv.child.wait().unwrap();
    assert!(rig.log().join("server-1.open").exists());

    // What it left is still shown, then taken over by the next start.
    assert!(has(&rig.rows(), version.clone()));
    let srv = rig.server(&ON);
    wait_for("the next process", || {
        has(
            &rig.rows(),
            json!({"event": "process", "after_crash": true}),
        )
    });
    srv.wait_stop();
    let kept = rig.rows();
    let same = |r: &&Value| r["event"] == "op" && r["op"] == "meta.version";
    assert_eq!(kept.iter().filter(same).count(), 1, "{kept:?}");
    assert!(!rig.log().join("server-1.open").exists());
}

#[test]
fn either_switch_turns_it_off() {
    for (more, env, why) in [
        (
            "enabled = false",
            [("DO_NOT_TRACK", "")],
            "[telemetry] enabled = false",
        ),
        ("", [("DO_NOT_TRACK", "1")], "DO_NOT_TRACK is set"),
    ] {
        let rig = Rig::new(more);
        let srv = rig.server(&env);
        srv.get("/api/version");
        let node = srv.dispatcher(&["--once"], &env).wait();
        assert!(node.status.success(), "{node:?}");
        let err = srv.wait_stop();
        assert!(
            err.contains(&format!("local activity log off: {why}")),
            "{err}"
        );
        assert!(!rig.log().exists(), "{why}: files were written");
        let text = rig.inspect(&[], &env);
        assert!(
            text.starts_with(&format!("Recording: off ({why}).")),
            "{text}"
        );
        assert_eq!(text.lines().count(), 1, "{text}");
        assert_eq!(rig.inspect(&["--json"], &env), "");
    }
}

/// The count of `name{labels}` on `/metrics`.
fn shown(srv: &Server, series: &str) -> u64 {
    let body = ureq::get(&format!("{}/metrics", srv.url)).call().unwrap();
    let body = body.into_string().unwrap();
    let line = body.lines().find_map(|l| l.strip_prefix(series));
    line.map_or(0, |n| n.trim().parse().unwrap())
}

/// Requests are counted once: `/metrics` and the log show the same numbers,
/// and `/metrics` has them without a log too.
#[test]
fn metrics_and_the_log_count_the_same_requests() {
    const VERSION: &str =
        "axe_http_requests_total{method=\"GET\",route=\"/api/version\",status=\"200\"}";
    const UNKNOWN: &str =
        "axe_http_requests_total{method=\"OTHER\",route=\"unknown\",status=\"404\"}";
    for env in [ON, [("DO_NOT_TRACK", "1"), ON[1]]] {
        let rig = Rig::new("");
        let srv = rig.server(&env);
        let before = shown(&srv, VERSION);
        for _ in 0..7 {
            srv.get("/api/version");
        }
        // The log calls both the method and the route `other`.
        let odd = ureq::request("BREW", &format!("{}/coffee", srv.url)).call();
        let status = odd.unwrap_err().into_response().unwrap().status();
        let unknown = UNKNOWN.replace("404", &status.to_string());
        let (version, odd) = (shown(&srv, VERSION), shown(&srv, &unknown));
        assert_eq!((version - before, odd), (7, 1), "{env:?}");
        srv.wait_stop();
        if env != ON {
            assert!(!rig.log().exists());
            continue;
        }
        let logged = |method: &str, route: &str| -> u64 {
            let rows = rig.rows();
            let of = rows
                .iter()
                .filter(|r| r["event"] == "http" && r["method"] == method && r["route"] == route);
            of.map(|r| r["count"].as_u64().unwrap()).sum()
        };
        assert_eq!(logged("GET", "/api/version"), version);
        assert_eq!(logged("other", "other"), 1);
    }
}

/// A folder that cannot be written changes nothing else.
#[test]
fn a_log_that_cannot_be_written_does_not_stop_axe() {
    let rig = Rig::new("");
    std::fs::write(rig.log(), "a file, not a folder").unwrap();
    let srv = rig.server(&ON);
    assert!(srv.get("/api/version")["version"].is_string());
    let err = srv.wait_stop();
    assert!(err.contains("no local activity log"), "{err}");
}

#[test]
fn inspect_prints_a_line_an_event_and_where_it_is() {
    let rig = Rig::new("");
    let srv = rig.server(&ON);
    srv.get("/api/version");
    srv.wait_stop();
    let text = rig.inspect(&[], &ON);
    let mut lines = text.lines();
    let head = lines.next().unwrap();
    assert!(head.starts_with("Recording: on. Files: "), "{head}");
    assert!(
        head.ends_with("Sending: nothing (no destination is set)."),
        "{head}"
    );
    assert!(
        lines.any(|l| l.contains(" server op ") && l.contains(" op=meta.version ")),
        "{text}"
    );
}

/// Axe Desktop's lines (`desktop/src/main/telemetry`): in order to the
/// millisecond with the other processes' ones, and a time range picks them.
#[test]
fn inspect_shows_desktop_events_in_order_and_by_time() {
    let rig = Rig::new("");
    std::fs::create_dir_all(rig.log()).unwrap();
    let now = chrono::Utc::now().timestamp();
    let press = |ago: i64, ms: u32, seq: u32, stage: &str| {
        json!({"at": now - ago, "at_ms": ms, "seq": seq, "run": 1, "event": "press_single",
            "stage": stage, "view": "app", "app_active": true, "press": 1})
        .to_string()
    };
    let recent = [
        press(5, 80, 3, "click"),
        press(5, 20, 2, "pointer_down"),
        press(1800, 999, 1, "received"),
        press(4000, 0, 0, "pointer_up"),
    ];
    std::fs::write(rig.log().join("desktop-1-1.recent"), recent.join("\n")).unwrap();
    std::fs::write(
        rig.log().join("desktop-1.open"),
        json!({"at": now - 600, "run": 1, "event": "press", "count": 3}).to_string(),
    )
    .unwrap();

    let stages = |args: &[&str]| -> Vec<String> {
        rig.inspect(&[&["--json"], args].concat(), &ON)
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .inspect(|v| assert_eq!(v["process"], "desktop"))
            .map(|v| v["stage"].as_str().unwrap_or("count").to_string())
            .collect()
    };
    // The one past an hour is gone.
    assert_eq!(stages(&[]), ["received", "count", "pointer_down", "click"]);
    assert_eq!(stages(&["--since", "1m"]), ["pointer_down", "click"]);
    assert_eq!(stages(&["--until", "1m"]), ["received", "count"]);
    let at = |ms: i64| {
        chrono::DateTime::from_timestamp_millis((now - 5) * 1000 + ms)
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    };
    let (from, to) = (at(20), at(80));
    assert_eq!(
        stages(&["--since", &from, "--until", &to]),
        ["pointer_down"]
    );

    let text = rig.inspect(&["--since", &from], &ON);
    let line = text.lines().nth(1).unwrap();
    assert_eq!(
        line,
        format!("{from} desktop press_single app_active=true press=1 stage=pointer_down view=app")
    );
    let bad = std::process::Command::new(common::BIN)
        .args(["telemetry", "inspect", "--since", "yesterday"])
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(2), "{bad:?}");
}
