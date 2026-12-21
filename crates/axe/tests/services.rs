//! Bot services: declarations through the CLI, and the node running
//! them (start on dispatcher start, restart with backoff, crash-loop wakes,
//! SIGTERM then SIGKILL on stop, the pre-stop wake on a drain).
mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use axe::db;
use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};

fn wait_for(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct Rig {
    dir: tempfile::TempDir,
    srv: Server,
}

impl Rig {
    /// A server with bot `b` (its runs exit at once) and `services` as the
    /// `[services]` section.
    fn new(services: &str) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let cfg = dir.path().join("config.toml");
        std::fs::write(
            &cfg,
            format!(
                r#"
workspace_root = "{ws}"
log_dir = "{logs}"
poll_seconds = 1

[pool]
total = 1

[agents.quiet]
cmd = ["sh", "-c", "exit 0", "quiet", "{{prompt}}"]
bot_args = []

[services]
{services}
"#,
                ws = ws.display(),
                logs = dir.path().join("logs").display(),
            ),
        )
        .unwrap();
        let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
        let f = dir.path().join("bot.json");
        std::fs::write(
            &f,
            json!({"name":"b","labels":["a"],"agent":"quiet","identity":"I","conduct":"C"})
                .to_string(),
        )
        .unwrap();
        srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
        Rig { dir, srv }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn dispatcher(&self) -> Worker {
        self.srv.dispatcher(&[], &[("AXE_ACTOR", "dispatcher")])
    }

    fn service(&self) -> Value {
        self.srv.get("/api/bots/b/services/s")
    }

    fn state(&self) -> String {
        self.service()["status"]["state"]
            .as_str()
            .unwrap_or("")
            .to_string()
    }

    fn service_wakes(&self) -> Vec<Value> {
        let w: Vec<Value> = serde_json::from_value(self.srv.get("/api/bots/b/wakes")).unwrap();
        w.into_iter()
            .filter(|w| w["actor"] == "dispatcher")
            .collect()
    }

    fn add(&self, command: &str) {
        self.srv.ok(&[
            "service",
            "set",
            "s",
            "--owner",
            "bot:b",
            "--command",
            command,
            "--restart",
            "always",
        ]);
    }
}

fn signal(d: &Worker, sig: i32) {
    unsafe {
        libc::kill(d.0.id() as i32, sig);
    }
}

fn lines(p: &Path) -> Vec<String> {
    std::fs::read_to_string(p)
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

#[test]
fn cli_declares_lists_starts_stops_and_removes_services() {
    let r = Rig::new("");
    let s = &r.srv;
    let out = s.ok(&[
        "service",
        "set",
        "s",
        "--owner",
        "bot:b",
        "--command",
        "sleep 30",
        "--env",
        "A=1",
        "--env",
        "B=x=y",
        "--cwd",
        "sub",
    ]);
    assert!(out.starts_with("s (long-running): pending"), "{out}");
    assert!(out.trim_end().ends_with("\tsleep 30\towner bot:b"), "{out}");
    // $AXE_BOT is the default bot.
    let mut c = s.cli(&["service", "list", "--json"]);
    c.env("AXE_BOT", "b");
    let list: Vec<Value> = serde_json::from_slice(&c.output().unwrap().stdout).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["env"], json!({"A":"1","B":"x=y"}));
    assert_eq!(
        (&list[0]["cwd"], &list[0]["restart"], &list[0]["enabled"]),
        (&json!("sub"), &json!("on-failure"), &json!(true))
    );
    let out = s.ok(&["service", "stop", "s"]);
    assert!(
        out.contains(": stopped") || out.contains("turned off"),
        "{out}"
    );
    assert_eq!(r.service()["enabled"], false);
    s.ok(&["service", "start", "s"]);
    assert_eq!(r.service()["enabled"], true);
    // Replacing keeps the switch and records an update.
    s.ok(&["service", "stop", "s"]);
    s.ok(&[
        "service",
        "set",
        "s",
        "--owner",
        "bot:b",
        "--command",
        "sleep 60",
    ]);
    assert_eq!(
        (&r.service()["command"], &r.service()["enabled"]),
        (&json!("sleep 60"), &json!(false))
    );
    assert!(s
        .ok(&["service", "list", "--all"])
        .contains("s (long-running): "));
    // Invalid declarations are refused.
    for args in [
        &[
            "service",
            "set",
            "bad/name",
            "--owner",
            "bot:b",
            "--command",
            "x",
        ][..],
        &["service", "set", "t", "--owner", "bot:b", "--command", " "],
        &[
            "service",
            "set",
            "t",
            "--owner",
            "bot:b",
            "--command",
            "x",
            "--env",
            "AXE_BOT=x",
        ],
        &[
            "service",
            "set",
            "t",
            "--owner",
            "bot:b",
            "--command",
            "x",
            "--env",
            "NOEQ",
        ],
        &[
            "service",
            "set",
            "t",
            "--owner",
            "bot:b",
            "--command",
            "x",
            "--restart",
            "sometimes",
        ],
        &[
            "service",
            "set",
            "t",
            "--owner",
            "bot:nobody",
            "--command",
            "x",
        ],
    ] {
        let out = s.cli_strict(args).output().unwrap();
        assert!(!out.status.success(), "{args:?}");
    }
    // The server checks a declaration; the CLI shows its 400.
    for (args, want) in [
        (
            &["service", "set", "t", "--owner", "bot:b", "--command", " "][..],
            "command must be a non-empty shell command",
        ),
        (
            &[
                "service",
                "set",
                "t",
                "--owner",
                "bot:b",
                "--command",
                "x",
                "--env",
                "AXE_BOT=x",
            ],
            "AXE_ variables are set by the node",
        ),
        (
            &[
                "service",
                "set",
                "t",
                "--owner",
                "bot:b",
                "--command",
                "x",
                "--cron",
                "0 0 1 1 *",
                "--timeout",
                "30d",
            ],
            "timeout must be",
        ),
    ] {
        let out = s.run(args);
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(
            !out.status.success() && err.contains(want),
            "{args:?}: {err}"
        );
    }
    // The changes are bot events.
    let events: Vec<Value> = serde_json::from_value(s.get("/api/bots/b/events?limit=50")).unwrap();
    let actions: Vec<&str> = events
        .iter()
        .filter(|e| e["kind"] == "service")
        .filter_map(|e| {
            let body: Value = serde_json::from_str(e["body"].as_str()?).ok()?;
            Some(match body["action"].as_str()? {
                "add" => "add",
                "update" => "update",
                "start" => "start",
                "stop" => "stop",
                _ => "other",
            })
        })
        .collect();
    for a in ["add", "stop", "start", "update"] {
        assert!(actions.contains(&a), "{a}: {actions:?}");
    }
    assert!(s.ok(&["service", "rm", "s"]).contains("removed"));
    assert!(!s.run(&["service", "rm", "s"]).status.success());
    assert!(s
        .ok(&["service", "list", "--owner", "bot:b"])
        .starts_with("no services"));
}

#[test]
fn cli_subscriptions_route_a_dispatcher_reported_failure_to_a_batch_wake() {
    let r = Rig::new("restart_delay_seconds = 30");
    let s = &r.srv;
    // Long enough for a sync (every 2 s) to see it running.
    r.add("sleep 3; exit 7");
    // The default: the owning bot, failures only.
    let out = s.ok(&["bot", "subscriptions", "b"]);
    assert!(
        out.contains("service s\twake=failed,crash_loop\tbatch=60s"),
        "{out}"
    );
    s.ok(&[
        "bot",
        "subscribe",
        "b",
        "--service",
        "s",
        "--wake",
        "failed,started",
        "--batch",
        "1m",
        "--why",
        "test",
    ]);
    assert!(!s
        .run(&[
            "bot",
            "subscribe",
            "b",
            "--service",
            "s",
            "--ride",
            "failed",
            "--why",
            "x"
        ])
        .status
        .success());
    let mut d = r.dispatcher();
    let batch = || -> Option<Value> {
        let w: Vec<Value> = serde_json::from_value(s.get("/api/bots/b/wakes")).unwrap();
        w.into_iter().find(|w| {
            w["actor"] == "axe"
                && w["body"]
                    .as_str()
                    .unwrap_or("")
                    .contains("service failed: s: exit 7")
        })
    };
    wait_for("failure batch", 30, || batch().is_some());
    let body = batch().unwrap()["body"].as_str().unwrap().to_string();
    assert!(body.contains("service started: s"), "{body}");
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
    s.ok(&[
        "bot",
        "unsubscribe",
        "b",
        "--service",
        "b/s",
        "--why",
        "quiet",
    ]);
    assert!(s.ok(&["bot", "subscriptions", "b"]).trim().is_empty());
}

#[test]
fn migrates_v21_to_the_services_table_and_keeps_it_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v21.db");
    let mut c = db::open(&path).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    c.execute_batch("DROP TABLE services; PRAGMA user_version=21;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 63);
    let new: axe::service::NewService =
        serde_json::from_value(json!({"command":"sleep 1"})).unwrap();
    axe::service::put(&mut c, &db::Actor::new("t"), "b", "s", &new, None).unwrap();
    c.pragma_update(None, "user_version", 21).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(axe::service::list(&c, None).unwrap().len(), 1);
}

#[test]
fn migrates_v22_to_the_schedule_column_and_keeps_it_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v22.db");
    let mut c = db::open(&path).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    let long: axe::service::NewService =
        serde_json::from_value(json!({"command":"sleep 1"})).unwrap();
    axe::service::put(&mut c, &db::Actor::new("t"), "b", "long", &long, None).unwrap();
    c.execute_batch("ALTER TABLE services DROP COLUMN schedule; PRAGMA user_version=22;")
        .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 63);
    assert_eq!(axe::service::get(&c, "long").unwrap().spec.schedule, None);
    // A scheduled service is stored `restart never`, whatever it was sent with.
    let new: axe::service::NewService = serde_json::from_value(
        json!({"command":"true","schedule":{"cron":"*/5 * * * *","timezone":"Asia/Taipei"}}),
    )
    .unwrap();
    let s = axe::service::put(&mut c, &db::Actor::new("t"), "b", "cron", &new, None).unwrap();
    assert_eq!((s.kind(), s.spec.restart.as_str()), ("scheduled", "never"));
    c.pragma_update(None, "user_version", 22).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    let s = axe::service::get(&c, "cron").unwrap();
    let sch = s.spec.schedule.unwrap();
    assert_eq!(
        (
            sch.cron.as_str(),
            sch.timezone.as_str(),
            sch.timeout_seconds,
            sch.catch_up
        ),
        ("*/5 * * * *", "Asia/Taipei", 3600, true)
    );
}

#[test]
fn a_scheduled_service_catches_up_once_reports_its_run_and_a_node_restart_replays_nothing() {
    let r = Rig::new("");
    let runs = r.path("runs");
    let cmd = format!(
        "echo run >> {}; echo ran-$AXE_SERVICE; exit 3",
        runs.display()
    );
    // --restart is for long-running services only.
    assert!(!r
        .srv
        .run(&[
            "service",
            "set",
            "s",
            "--owner",
            "bot:b",
            "--command",
            &cmd,
            "--cron",
            "* * * * *",
            "--restart",
            "always",
        ])
        .status
        .success());
    // Yearly: no run time comes during the test, so a run is the catch-up.
    r.srv.ok(&[
        "service",
        "set",
        "s",
        "--owner",
        "bot:b",
        "--command",
        &cmd,
        "--cron",
        "0 0 1 1 *",
        "--timeout",
        "30s",
    ]);
    let v = r.service();
    assert_eq!(v["restart"], "never");
    assert_eq!(
        v["schedule"],
        json!({"cron":"0 0 1 1 *","timezone":"UTC","timeout_seconds":30,"catch_up":true})
    );
    // Declared long ago, never run: the node missed a run time.
    let c = rusqlite::Connection::open(&r.srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(5)).unwrap();
    c.execute("UPDATE services SET updated_at='2024-06-01T00:00:00Z'", [])
        .unwrap();
    drop(c);
    let mut d = r.dispatcher();
    wait_for("catch-up run", 20, || lines(&runs).len() == 1);
    wait_for("reported run", 10, || {
        r.state() == "scheduled" && r.service()["status"]["finished_at"].is_string()
    });
    let st = r.service()["status"].clone();
    assert_eq!(st["last_exit"], "exit 3");
    assert!(
        st["next_run_at"]
            .as_str()
            .unwrap()
            .ends_with("-01-01T00:00:00Z"),
        "{st}"
    );
    let logs = r.srv.ok(&["service", "log", "s", "-n", "5"]);
    assert!(
        logs.contains("ran-s") && logs.contains("exit 3 ---"),
        "{logs}"
    );
    let show = r.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("s (scheduled 0 0 1 1 * UTC): scheduled, last run ")
            && show.contains("ago: exit 3, next run in "),
        "{show}"
    );
    let list = r.srv.ok(&["service", "list", "--owner", "bot:b"]);
    assert!(list.contains("s (scheduled 0 0 1 1 * UTC): "), "{list}");
    // The failed run reaches the owning bot (subscribed to failures).
    let failed = || {
        let w: Vec<Value> = serde_json::from_value(r.srv.get("/api/bots/b/wakes")).unwrap();
        w.iter().any(|w| {
            w["body"]
                .as_str()
                .unwrap_or("")
                .contains("service failed: s: exit 3")
        })
    };
    wait_for("failure event", 20, failed);
    // A node restart: the run is recorded, so nothing is replayed.
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
    let before = r.service()["status"]["reported_at"].clone();
    let mut d = r.dispatcher();
    wait_for("report after restart", 20, || {
        r.service()["status"]["reported_at"] != before && r.state() == "scheduled"
    });
    std::thread::sleep(Duration::from_secs(3));
    assert_eq!(lines(&runs).len(), 1, "no replay");
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}

#[test]
fn services_start_with_the_dispatcher_stop_with_sigterm_and_start_again() {
    let r = Rig::new("stop_grace_seconds = 5");
    let starts = r.path("starts");
    let terms = r.path("terms");
    r.add(&format!(
        "echo started-$AXE_SERVICE; echo $$ >> {starts}; trap 'echo term >> {terms}; exit 0' TERM; while :; do sleep 0.1; done",
        starts = starts.display(),
        terms = terms.display()
    ));
    let mut d = r.dispatcher();
    wait_for("service start", 20, || lines(&starts).len() == 1);
    wait_for("running state", 10, || r.state() == "running");
    let st = r.service()["status"].clone();
    assert_eq!(st["pid"].as_u64().unwrap().to_string(), lines(&starts)[0]);
    assert!(st["dispatcher"].is_string() && st["started_at"].is_string());
    let logs = r.srv.ok(&["service", "log", "s", "-n", "5"]);
    assert!(logs.contains("started-s"), "{logs}");
    // `axe bot show` lists the bot's services with kind, state and uptime.
    let show = r.srv.ok(&["bot", "show", "b"]);
    assert!(
        show.contains("# Services\n\ns (long-running): running, up ")
            && show.contains("logs: axe service log <name> --bot b"),
        "{show}"
    );
    let v: Value = serde_json::from_str(&r.srv.ok(&["bot", "show", "b", "--json"])).unwrap();
    assert_eq!(v["services"][0]["status"]["state"], "running");
    // Dispatcher stop: the service gets SIGTERM and exits in its grace period.
    let t = Instant::now();
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
    assert!(t.elapsed() < Duration::from_secs(5), "{:?}", t.elapsed());
    assert_eq!(lines(&terms), ["term"]);
    assert_eq!(r.state(), "stopped");
    // The bot hears its services stopped.
    let w = r.service_wakes();
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(w[0]["body"]
        .as_str()
        .unwrap()
        .contains("Services stopped: s"));
    // Dispatcher start: it runs again.
    let mut d = r.dispatcher();
    wait_for("service restart", 20, || lines(&starts).len() == 2);
    wait_for("running state", 10, || r.state() == "running");
    // Stopped by its bot: it stays stopped.
    r.srv.ok(&["service", "stop", "s"]);
    wait_for("stopped", 10, || r.state() == "stopped");
    assert_eq!(lines(&terms).len(), 2);
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}

#[test]
fn a_node_restart_does_not_rerun_a_service_that_exited_unless_its_policy_is_always() {
    // A long restart delay: an `always` service that exits waits in backoff.
    let r = Rig::new("restart_delay_seconds = 30");
    let cases = [
        ("never0", "never", 0),
        ("never2", "never", 2),
        ("onfail0", "on-failure", 0),
        ("always0", "always", 0),
    ];
    for (name, restart, code) in cases {
        let cmd = format!("echo run >> {}; exit {code}", r.path(name).display());
        r.srv.ok(&[
            "service",
            "set",
            name,
            "--owner",
            "bot:b",
            "--command",
            &cmd,
            "--restart",
            restart,
        ]);
    }
    let state = |name: &str| r.srv.get(&format!("/api/bots/b/services/{name}"))["status"].clone();
    let settled = |name: &str| {
        if name == "always0" {
            "backoff"
        } else {
            "exited"
        }
    };
    let mut d = r.dispatcher();
    for (name, ..) in cases {
        wait_for(name, 20, || state(name)["state"] == settled(name));
        assert_eq!(lines(&r.path(name)).len(), 1, "{name}");
    }
    // The node restarts (an upgrade, a reboot).
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
    for (name, _, code) in cases {
        let st = state(name);
        let want = if name == "always0" {
            "stopped"
        } else {
            "exited"
        };
        assert_eq!(st["state"], want, "{name}: {st}");
        assert_eq!(st["last_exit"], format!("exit {code}"), "{name}");
    }
    let before = state("never0")["reported_at"].clone();
    let mut d = r.dispatcher();
    wait_for("report after restart", 20, || {
        state("never0")["reported_at"] != before
    });
    // `always` runs again by its policy; the others stay exited.
    wait_for("always0 runs again", 20, || {
        lines(&r.path("always0")).len() == 2
    });
    std::thread::sleep(Duration::from_secs(2));
    for (name, _, code) in cases.into_iter().filter(|c| c.0 != "always0") {
        assert_eq!(lines(&r.path(name)).len(), 1, "{name} ran again");
        let st = state(name);
        assert_eq!(st["state"], "exited", "{name}: {st}");
        assert_eq!(st["last_exit"], format!("exit {code}"), "{name}");
    }
    // Stop and start runs one again.
    r.srv.ok(&["service", "stop", "never0"]);
    wait_for("never0 stopped", 10, || {
        state("never0")["state"] == "stopped"
    });
    r.srv.ok(&["service", "start", "never0"]);
    wait_for("never0 runs again", 20, || {
        lines(&r.path("never0")).len() == 2
    });
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}

#[test]
fn a_service_ignoring_sigterm_is_killed_after_the_grace_period() {
    let r = Rig::new("stop_grace_seconds = 2");
    let ready = r.path("ready");
    r.add(&format!(
        "trap 'echo ignored' TERM; touch {}; while :; do sleep 0.1; done",
        ready.display()
    ));
    let mut d = r.dispatcher();
    wait_for("service start", 20, || ready.exists());
    wait_for("running", 10, || r.state() == "running");
    let pid = r.service()["status"]["pid"].as_i64().unwrap() as i32;
    let t = Instant::now();
    signal(&d, libc::SIGTERM);
    // Within the grace period the service still lives.
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(
        unsafe { libc::kill(pid, 0) },
        0,
        "alive in its grace period"
    );
    assert!(d.0.wait().unwrap().success());
    let took = t.elapsed();
    assert!(took >= Duration::from_secs(2), "{took:?}");
    assert!(took < Duration::from_secs(9), "{took:?}");
    assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "killed");
    let st = r.service()["status"].clone();
    assert_eq!(
        (st["state"].as_str(), st["last_exit"].as_str()),
        (Some("stopped"), Some("signal 9"))
    );
}

#[test]
fn a_crash_loop_restarts_with_backoff_wakes_the_bot_then_alerts_the_owner() {
    let r = Rig::new(
        "restart_delay_seconds = 1\nrestart_max_seconds = 2\ncrash_loop_restarts = 3\nescalate_after_seconds = 3",
    );
    let starts = r.path("starts");
    r.add(&format!("date +%s.%N >> {}; exit 7", starts.display()));
    let mut d = r.dispatcher();
    wait_for("crash-loop wake", 30, || {
        r.service_wakes()
            .iter()
            .any(|w| w["body"].as_str().unwrap().contains("crash looping"))
    });
    wait_for("crash loop state", 10, || {
        r.service()["status"]["crash_loop_since"].is_string()
    });
    let st = r.service()["status"].clone();
    assert_eq!(st["last_exit"], "exit 7");
    // Restarted with growing delays: 1 s, then 2 s.
    let times: Vec<f64> = lines(&starts).iter().map(|l| l.parse().unwrap()).collect();
    assert!(times.len() >= 3, "{times:?}");
    let gaps: Vec<f64> = times.windows(2).map(|w| w[1] - w[0]).collect();
    assert!(gaps[0] >= 0.9, "{gaps:?}");
    assert!(gaps[1] >= 1.9, "{gaps:?}");
    // Still looping: the owner is alerted (no Telegram here) and the bot told.
    wait_for("escalation", 30, || {
        r.service_wakes().iter().any(|w| {
            w["body"]
                .as_str()
                .unwrap()
                .contains("owner has been alerted")
        })
    });
    let crash = r
        .service_wakes()
        .iter()
        .filter(|w| {
            w["body"]
                .as_str()
                .unwrap()
                .starts_with("Service s is crash looping")
        })
        .count();
    assert_eq!(crash, 1, "one wake per crash loop");
    // Fixed by the bot: a new definition starts fresh and the loop ends.
    let ok = r.path("ok");
    r.add(&format!("touch {}; sleep 30", ok.display()));
    wait_for("fixed service", 20, || ok.exists());
    wait_for("running", 10, || r.state() == "running");
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}

#[test]
fn a_drain_wakes_the_owning_bot_and_waits_before_stopping_services() {
    let r = Rig::new("stop_warn_seconds = 3");
    let terms = r.path("terms");
    let ready = r.path("ready");
    r.add(&format!(
        "trap 'date +%s.%N >> {terms}; exit 0' TERM; touch {ready}; while :; do sleep 0.1; done",
        terms = terms.display(),
        ready = ready.display()
    ));
    let mut d = r.dispatcher();
    wait_for("service start", 20, || ready.exists());
    wait_for("running", 10, || r.state() == "running");
    let t = Instant::now();
    signal(&d, libc::SIGUSR1);
    wait_for("pre-stop wake", 10, || !r.service_wakes().is_empty());
    let w = r.service_wakes();
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(
        w[0]["body"]
            .as_str()
            .unwrap()
            .starts_with("Services stop in 3 s: s."),
        "{w:?}"
    );
    // The wake reaches the bot: a bot run takes it while the drain waits.
    wait_for("bot run takes the wake", 10, || {
        r.service_wakes()[0]["run_id"].is_i64()
    });
    assert!(lines(&terms).is_empty(), "still running in the window");
    assert!(d.0.wait().unwrap().success());
    assert!(t.elapsed() >= Duration::from_secs(3), "{:?}", t.elapsed());
    assert_eq!(lines(&terms).len(), 1);
    assert_eq!(r.state(), "stopped");
}

#[test]
fn a_notice_wakes_its_bot_once_per_key_and_escalation_has_owner_text() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("n.db")).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    let n = |kind: &str, key: &str| axe::service::Notice {
        bot: "b".into(),
        kind: kind.into(),
        services: vec!["s".into()],
        text: "t".into(),
        key: key.into(),
        ..Default::default()
    };
    let a = axe::service::notify(&mut c, &n("escalate", "k1")).unwrap();
    assert!(a.owner_text.unwrap().contains("service s keeps crashing"));
    let again = axe::service::notify(&mut c, &n("escalate", "k1")).unwrap();
    assert_eq!((again.wake, again.owner_text), (a.wake, None));
    let b = axe::service::notify(&mut c, &n("crash_loop", "k2")).unwrap();
    assert!(b.owner_text.is_none() && b.wake != a.wake);
    assert!(axe::service::notify(&mut c, &n("other", "k3")).is_err());
    let mut n4 = n("stopping", "k4");
    n4.bot = "nobody".into();
    assert!(axe::service::notify(&mut c, &n4).is_err());
}

/// A service tunnel follows node reports: bound to the reporting node,
/// renewed past half its life, opened again under the same id after it
/// expired (the node was away) or tunnels came back on, and closed while
/// tunnels are off.
#[test]
fn node_reports_renew_and_reopen_a_service_tunnel_under_one_id() {
    use axe::{service, tunnel};
    let dir = tempfile::tempdir().unwrap();
    let mut c = db::open(&dir.path().join("t.db")).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    c.execute(
        "INSERT INTO dispatcher VALUES('d','g',?1)",
        [axe::remote::epoch() + 600],
    )
    .unwrap();
    let on = service::Tunnels {
        ttl: 100,
        caps: tunnel::Caps::default(),
        node: None,
    };
    let new: service::NewService =
        serde_json::from_value(json!({"command":"sleep 30","tunnel":5173})).unwrap();
    let s = service::put(
        &mut c,
        &db::Actor::new("bot:b"),
        "b",
        "web",
        &new,
        Some(&on),
    )
    .unwrap();
    let id = s.tunnel_id.clone().unwrap();
    let t = tunnel::get(&c, &id).unwrap();
    assert_eq!((t.node, t.name.as_deref()), (None, Some("b-web")));
    let report = |c: &mut rusqlite::Connection, tunnels: Option<&service::Tunnels>| {
        let st = service::Status {
            state: "running".into(),
            ..Default::default()
        };
        let m = std::collections::BTreeMap::from([("b/web".to_string(), st)]);
        let all = service::report(c, "d", "g", &m, tunnels).unwrap();
        assert_eq!(all[0].tunnel_id.as_deref(), Some(id.as_str()));
    };
    let kinds = |c: &rusqlite::Connection| -> Vec<String> {
        tunnel::events(c, &id)
            .unwrap()
            .into_iter()
            .map(|e| e.kind)
            .collect()
    };
    let set_expiry = |c: &rusqlite::Connection, at: i64| {
        c.execute(
            "UPDATE tunnels SET expires_at=?1 WHERE id=?2",
            rusqlite::params![tunnel::at(at), id],
        )
        .unwrap();
    };

    // Bound to the reporting node; not renewed before half its life.
    report(&mut c, Some(&on));
    let t = tunnel::get(&c, &id).unwrap();
    assert_eq!(t.node.as_deref(), Some("d"));
    assert_eq!(kinds(&c), ["add"]);
    // Past half its life: renewed by the server.
    set_expiry(&c, axe::remote::epoch() + 10);
    report(&mut c, Some(&on));
    let t = tunnel::get(&c, &id).unwrap();
    assert!(tunnel::epoch_of(&t.expires_at).unwrap() >= axe::remote::epoch() + 90);
    assert_eq!(kinds(&c), ["add", "extend"]);
    assert_eq!(tunnel::events(&c, &id).unwrap()[1].actor, "server");
    // Expired while the node was away: the next report opens the same id.
    set_expiry(&c, axe::remote::epoch() - 1);
    report(&mut c, Some(&on));
    assert_eq!(tunnel::get(&c, &id).unwrap().state, "open");
    assert_eq!(kinds(&c), ["add", "extend", "expire", "add"]);
    // Tunnels off: closed, the id kept; back on: the same id again.
    report(&mut c, None);
    assert_eq!(tunnel::get(&c, &id).unwrap().state, "closed");
    report(&mut c, Some(&on));
    assert_eq!(tunnel::get(&c, &id).unwrap().state, "open");
    // A cap that refuses it fails no report.
    let off = service::Tunnels {
        caps: tunnel::Caps {
            per_owner: 0,
            open: 0,
        },
        ..on.clone()
    };
    service::set_enabled(&mut c, &db::Actor::new("t"), "web", false, Some(&off)).unwrap();
    assert_eq!(tunnel::get(&c, &id).unwrap().state, "closed");
    c.execute("UPDATE services SET enabled=1", []).unwrap();
    report(&mut c, Some(&off));
    assert_eq!(tunnel::get(&c, &id).unwrap().state, "closed");
}

/// v30 adds only `services.tunnel` and `services.tunnel_id`: a v29
/// database upgrades in place, and one lowered to v29 keeps them.
#[test]
fn migrates_v29_to_the_service_tunnel_columns_and_keeps_them_after_downgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v29.db");
    let mut c = db::open(&path).unwrap();
    axe::bot::create(
        &mut c,
        &db::Actor::new("test"),
        &serde_json::from_value(json!({"name":"b","labels":["a"],"agent":"claude"})).unwrap(),
        1_800_000_000,
    )
    .unwrap();
    let long: axe::service::NewService =
        serde_json::from_value(json!({"command":"sleep 1"})).unwrap();
    axe::service::put(&mut c, &db::Actor::new("t"), "b", "long", &long, None).unwrap();
    c.execute_batch(
        "ALTER TABLE services DROP COLUMN tunnel; ALTER TABLE services DROP COLUMN tunnel_id;
         PRAGMA user_version=29;",
    )
    .unwrap();
    drop(c);
    let mut c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 63);
    assert_eq!(axe::service::get(&c, "long").unwrap().spec.tunnel, None);
    let on = axe::service::Tunnels {
        ttl: 100,
        caps: axe::tunnel::Caps::default(),
        node: None,
    };
    let new: axe::service::NewService =
        serde_json::from_value(json!({"command":"sleep 1","tunnel":8080})).unwrap();
    let s = axe::service::put(&mut c, &db::Actor::new("t"), "b", "web", &new, Some(&on)).unwrap();
    c.pragma_update(None, "user_version", 29).unwrap();
    drop(c);
    let c = db::open(&path).unwrap();
    let back = axe::service::get(&c, "web").unwrap();
    assert_eq!(
        (back.spec.tunnel, back.tunnel_id),
        (Some(8080), s.tunnel_id)
    );
}

/// v33 gives services an owner and names unique on the server: a real v32
/// database (`fixtures/schema-v32.sql`, as a fresh v32 server creates it)
/// where two bots each have a `feed` (and `ops-feed` is taken too) upgrades
/// in place. The oldest `feed` keeps its name, the other is renamed (to
/// `<bot>-<name>`, else `<name>-<id>`) with a `rename` event on its bot;
/// every row keeps its id, so subscriptions still name it; owners are
/// backfilled; reopening changes nothing; v35 then drops the bot column.
#[test]
fn migrates_v32_bot_services_to_owners_and_globally_unique_names() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v32.db");
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(include_str!("fixtures/schema-v32.sql"))
        .unwrap();
    c.pragma_update(None, "user_version", 32).unwrap();
    c.execute_batch(
        "INSERT INTO bots (id, name, project, agent, state, created_at, updated_at)
           VALUES (1, 'cos', 'p', 'claude', 'active', 'x', 'x'),
                  (2, 'ops', 'p', 'claude', 'active', 'x', 'x'),
                  (3, 'web', 'p', 'claude', 'active', 'x', 'x');
         INSERT INTO services (id, bot_id, name, command, restart, enabled, created_at, updated_at, labels)
           VALUES (1, 1, 'feed', 'cos feed', 'always', 1, 'x', 'x', '[\"a\"]'),
                  (2, 2, 'ops-feed', 'taken', 'always', 1, 'x', 'x', '[]'),
                  (3, 2, 'feed', 'ops feed', 'always', 0, 'x', 'x', '[]'),
                  (4, 3, 'feed', 'web feed', 'never', 1, 'x', 'x', '[]');
         INSERT INTO bot_subscriptions (bot_id, project, wake_events, ride_events, batch_seconds, created_at, updated_at)
           VALUES (2, 'service:3', 'failed,crash_loop', '', 60, 'x', 'x');",
    )
    .unwrap();
    drop(c);

    let mut c = db::open(&path).unwrap();
    let v: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, 63);
    let all = axe::service::list(&c, None).unwrap();
    let got: Vec<(String, String, String)> = all
        .iter()
        .map(|s| (s.name.clone(), s.owner().unwrap(), s.spec.command.clone()))
        .collect();
    let want = [
        ("feed", "bot:cos", "cos feed"),
        ("feed-3", "bot:ops", "ops feed"),
        ("ops-feed", "bot:ops", "taken"),
        ("web-feed", "bot:web", "web feed"),
    ];
    assert_eq!(
        got,
        want.map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string()))
    );
    let ids: Vec<(i64, String)> = c
        .prepare("SELECT id, name FROM services ORDER BY id")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        ids.iter().map(|r| (r.0, r.1.as_str())).collect::<Vec<_>>(),
        [(1, "feed"), (2, "ops-feed"), (3, "feed-3"), (4, "web-feed")]
    );
    assert_eq!(all[0].labels, ["a"]);
    assert!(!all[1].enabled, "every other field as it was");
    let events: Vec<String> = c
        .prepare(
            "SELECT body FROM bot_events WHERE kind='service' AND actor='migration' ORDER BY id",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(events[0].contains("\"from\":\"feed\"") && events[0].contains("feed-3"));
    assert!(events[1].contains("web-feed"));
    // The subscription still names the renamed service.
    let subs = axe::subscription::list(&c, "ops").unwrap();
    assert_eq!(subs[0].service.as_deref(), Some("feed-3"));

    // Names are unique: another bot cannot take one.
    let new: axe::service::NewService =
        serde_json::from_value(json!({"command":"sleep 1"})).unwrap();
    let a = db::Actor::new("human");
    let d = |owner: &str| axe::service::Declare {
        owner: Some(owner.into()),
        ..Default::default()
    };
    let s = axe::service::declare(&mut c, &a, "solo", &new, &d("bot:ops"), None).unwrap();
    assert_eq!(
        (s.bot.as_str(), s.owner().as_deref()),
        ("ops", Some("bot:ops"))
    );
    assert!(c
        .execute(
            "INSERT INTO services (owner, name, command, restart, enabled, created_at, updated_at)
             VALUES ('bot:cos', 'solo', 'x', 'always', 1, 'x', 'x')",
            [],
        )
        .is_err());

    // Idempotent: reopening changes nothing.
    drop(c);
    let c = db::open(&path).unwrap();
    assert_eq!(axe::service::list(&c, None).unwrap().len(), 5);
    // v35 then drops the legacy bot column: the owner says whose it is.
    let cols: Vec<String> = c
        .prepare("SELECT name FROM pragma_table_info('services')")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert!(!cols.contains(&"bot_id".to_string()), "{cols:?}");
    assert_eq!(
        axe::service::get(&c, "solo").unwrap().owner().as_deref(),
        Some("bot:ops")
    );
}

/// Services of two bots by name: a shell names the owner (`--owner
/// bot:c`); each runs in its bot's run folder and is shown, listed, stopped,
/// started, logged and removed by name alone; a scheduled one runs its
/// catch-up there too. Names are unique on the server: a bot's declaration
/// does not change another owner's service, `--owner` moves it; `--owner`,
/// `--label` and `--kind` filter the list, and an owner that is no bot is
/// refused.
#[test]
fn cli_runs_services_of_bots_by_name_with_unique_names_and_filters() {
    let r = Rig::new("");
    let s = &r.srv;
    let human = |args: &[&str]| -> String {
        let out = s.cli(args).env_remove("AXE_BOT").output().unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    };
    let as_bot = |args: &[&str]| {
        s.cli_as("bot:b", args)
            .env("AXE_BOT", "b")
            .output()
            .unwrap()
    };
    // From a shell, the owner is required.
    let out = s
        .cli(&["service", "set", "solo", "--command", "true"])
        .env_remove("AXE_BOT")
        .output()
        .unwrap();
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("missing required --owner bot:<name>"),
        "{out:?}"
    );
    let out = human(&[
        "service",
        "set",
        "solo",
        "--owner",
        "bot:c",
        "--command",
        "echo \"[$AXE_BOT] $AXE_ACTOR $PWD\"; sleep 30",
        "--restart",
        "always",
        "--label",
        "web",
    ]);
    assert!(out.contains("\towner bot:c"), "{out}");
    let show = human(&["service", "show", "solo"]);
    assert!(show.contains("owner\tbot:c\n"), "{show}");
    assert!(show.contains("cwd\t<run_root>/bot-c/\n"), "{show}");
    let v = s.get("/api/services/solo");
    assert_eq!(v["bot"], "c");
    // A scheduled one.
    human(&[
        "service",
        "set",
        "nightly",
        "--owner",
        "bot:c",
        "--command",
        "echo \"ran-n $PWD\"",
        "--cron",
        "0 0 1 1 *",
    ]);
    // A bot's own, from the bot.
    let out = as_bot(&["service", "set", "mine", "--command", "sleep 30"]);
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains("\towner bot:b"));

    // Unique names: the bot cannot change another's service by accident,
    // nor declare a second `solo`.
    let out = as_bot(&["service", "set", "solo", "--command", "true"]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        !out.status.success() && err.contains("service solo is bot:c's"),
        "{err}"
    );
    let put = s
        .cli_strict(&[
            "service",
            "set",
            "mine",
            "--command",
            "x",
            "--owner",
            "bot:nobody",
        ])
        .output()
        .unwrap();
    assert!(!put.status.success());
    // The bot may not stop a service it does not own.
    assert!(!as_bot(&["service", "stop", "solo"]).status.success());

    // Filters.
    let names = |args: &[&str]| -> Vec<String> {
        let list: Vec<Value> = serde_json::from_str(&human(args)).unwrap();
        list.iter()
            .map(|s| s["name"].as_str().unwrap().to_string())
            .collect()
    };
    assert_eq!(
        names(&["service", "list", "--json"]),
        ["mine", "nightly", "solo"]
    );
    assert_eq!(
        names(&["service", "list", "--json", "--owner", "bot:c"]),
        ["nightly", "solo"]
    );
    assert_eq!(
        names(&["service", "list", "--json", "--owner", "bot:b"]),
        ["mine"]
    );
    for o in ["none", "human"] {
        let out = s
            .cli(&["service", "list", "--owner", o])
            .env_remove("AXE_BOT")
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&out.stderr).contains("services are owned by bots"),
            "{out:?}"
        );
    }
    assert_eq!(
        names(&["service", "list", "--json", "--kind", "cron"]),
        ["nightly"]
    );
    assert_eq!(
        names(&["service", "list", "--json", "--kind", "daemon", "--label", "web"]),
        ["solo"]
    );
    // From a bot, the bot's own unless --all.
    let out = as_bot(&["service", "list"]);
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(
        text.contains("mine (") && !text.contains("solo ("),
        "{text}"
    );
    let out = as_bot(&["service", "list", "--all"]);
    assert!(String::from_utf8_lossy(&out.stdout).contains("solo ("));

    // The node runs them: each in its bot's run folder.
    let c = rusqlite::Connection::open(&r.srv.db).unwrap();
    c.busy_timeout(Duration::from_secs(5)).unwrap();
    c.execute(
        "UPDATE services SET updated_at='2024-06-01T00:00:00Z' WHERE name='nightly'",
        [],
    )
    .unwrap();
    drop(c);
    let mut d = r.dispatcher();
    let state = |name: &str| {
        s.get(&format!("/api/services/{name}"))["status"]["state"]
            .as_str()
            .unwrap_or("")
            .to_string()
    };
    wait_for("solo running", 20, || state("solo") == "running");
    wait_for("solo log", 10, || {
        human(&["service", "log", "solo", "-n", "5"]).contains("[c] bot:c ")
    });
    let log = human(&["service", "log", "solo", "-n", "5"]);
    assert!(log.trim_end().ends_with("/bot-c"), "{log}");
    wait_for("nightly catch-up", 20, || {
        s.get("/api/services/nightly")["status"]["finished_at"].is_string()
    });
    let log = human(&["service", "log", "nightly", "-n", "5"]);
    assert!(log.contains("ran-n ") && log.contains("/bot-c"), "{log}");
    let logs = r.path("logs").join("services");
    assert!(logs.join("solo.log").is_file() && logs.join("nightly.log").is_file());

    // Stop and start by name.
    human(&["service", "stop", "solo"]);
    wait_for("solo stopped", 20, || state("solo") == "stopped");
    human(&["service", "start", "solo"]);
    wait_for("solo running again", 20, || state("solo") == "running");

    // --owner moves it to bot b: b now hears of its failures.
    human(&[
        "service",
        "set",
        "solo",
        "--command",
        "sleep 30",
        "--owner",
        "bot:b",
    ]);
    assert_eq!(s.get("/api/services/solo")["bot"], "b");
    assert!(s
        .ok(&["bot", "subscriptions", "b"])
        .contains("service solo\twake=failed,crash_loop"));

    assert!(human(&["service", "rm", "nightly"]).contains("service nightly removed"));
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}

/// A server-side drain (`axe node drain`, decision A of store doc
/// harvis/docs/decisions/axe-multi-node-ux.md) reaches the node: it says
/// `draining: true` and why, holds scheduled (cron) runs and keeps its
/// long-running service up; its bot is told and keeps answering. With
/// `--stop-services` the service stops after a warning to its bot; undrained,
/// it starts again and the held cron run catches up.
#[test]
fn a_server_drain_holds_cron_runs_keeps_daemons_and_stop_services_stops_them() {
    let r = Rig::new("stop_warn_seconds = 2\nstop_grace_seconds = 5");
    let starts = r.path("starts");
    let terms = r.path("terms");
    r.add(&format!(
        "echo $$ >> {starts}; trap 'echo term >> {terms}; exit 0' TERM; while :; do sleep 0.1; done",
        starts = starts.display(),
        terms = terms.display()
    ));
    let mut d = r.dispatcher();
    wait_for("service start", 20, || lines(&starts).len() == 1);
    wait_for("running", 10, || r.state() == "running");
    let nodes = r.srv.get("/api/nodes");
    let node = nodes[0]["name"].as_str().unwrap().to_string();
    let admission = || r.srv.get(&format!("/api/admission?node={node}"));
    assert_ne!(admission()["draining"], true);

    // Soft drain: the node says so; the daemon stays up; the bot is told.
    r.srv.ok(&["node", "drain", &node]);
    wait_for("the node reports draining", 20, || {
        admission()["draining"] == true
    });
    let a = admission();
    assert_eq!(a["admitting"], false, "{a}");
    assert!(
        a["reason"]
            .as_str()
            .unwrap()
            .starts_with("node drained (axe node drain; long-running services keep running)"),
        "{a}"
    );
    let drain_wakes = || -> Vec<String> {
        let w: Vec<Value> = serde_json::from_value(r.srv.get("/api/bots/b/wakes")).unwrap();
        w.into_iter()
            .filter_map(|w| w["body"].as_str().map(String::from))
            .filter(|b| b.contains("is draining (axe node drain)"))
            .collect()
    };
    let w = drain_wakes();
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(
        w[0].contains("long-running services and tunnels keep running"),
        "{w:?}"
    );
    // Its bot keeps answering while the node drains: it takes the wake.
    wait_for("the bot takes the drain wake", 20, || {
        let w: Vec<Value> = serde_json::from_value(r.srv.get("/api/bots/b/wakes")).unwrap();
        w.iter().any(|w| {
            w["body"].as_str().unwrap_or("").contains("is draining") && w["run_id"].is_i64()
        })
    });
    // A scheduled service declared now would catch up at once: held.
    let runs = r.path("cron-runs");
    r.srv.ok(&[
        "service",
        "set",
        "c",
        "--owner",
        "bot:b",
        "--command",
        &format!("echo run >> {}", runs.display()),
        "--cron",
        "0 0 1 1 *",
    ]);
    {
        let c = rusqlite::Connection::open(&r.srv.db).unwrap();
        c.busy_timeout(Duration::from_secs(5)).unwrap();
        c.execute(
            "UPDATE services SET updated_at='2024-06-01T00:00:00Z' WHERE name='c'",
            [],
        )
        .unwrap();
    }
    std::thread::sleep(Duration::from_secs(4));
    assert!(
        lines(&runs).is_empty(),
        "a cron run started on a drained node"
    );
    assert_eq!(r.state(), "running");
    assert!(lines(&terms).is_empty());

    // --stop-services: the bot is warned, then the service stops.
    r.srv.ok(&["node", "drain", &node, "--stop-services"]);
    wait_for("the stop warning", 20, || {
        r.service_wakes().iter().any(|w| {
            w["body"]
                .as_str()
                .unwrap_or("")
                .starts_with("Services stop in 2 s: s. The owner drained this node")
        })
    });
    wait_for("the service stops", 20, || lines(&terms).len() == 1);
    wait_for("stopped", 10, || r.state() == "stopped");
    assert!(admission()["reason"]
        .as_str()
        .unwrap()
        .contains("services stopped"));
    assert_eq!(lines(&starts).len(), 1, "it stays stopped while drained");

    // Undrained: it starts again and the held cron run catches up.
    r.srv.ok(&["node", "undrain", &node]);
    wait_for("the service starts again", 30, || lines(&starts).len() == 2);
    wait_for("the cron catch-up", 30, || lines(&runs).len() == 1);
    wait_for("admitting again", 20, || admission()["draining"] != true);
    signal(&d, libc::SIGTERM);
    assert!(d.0.wait().unwrap().success());
}
