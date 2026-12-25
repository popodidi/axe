//! A node whose run root moves (`$AXE_RUN_ROOT`, set by Axe Desktop): the
//! bot's folder follows it between runs, task folders stay, and setting
//! `run_root` by hand undoes it. The steps of one move and its failures are
//! tested in `crates/axe-node/src/run_move.rs`.
mod common;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};

/// A bot's session resumes only in the folder it started in, as Claude
/// Code's does.
const BOT: &str = r#"
n="$AXE_BOT_RUN"
env > "$OUT/env-$n"
if [ "$1" = fresh ]; then pwd > "$OUT/session"; fi
printf '%s %s' "$1" "$PWD" > "$OUT/run-$n"
if [ "$AXE_BOT_CONTEXT" = background ]; then while [ -e "$OUT/hold" ]; do sleep 0.05; done; fi
[ "$(cat "$OUT/session")" = "$PWD" ]
"#;

/// A task that is blocked until `go` exists, then is done.
const TASK: &str = r#"
pwd >> "$OUT/task-$AXE_TASK"
if [ -e "$OUT/go" ]; then "$AXE_BIN" task done "$AXE_TASK" --note ok
else "$AXE_BIN" task set "$AXE_TASK" --state blocked --note later; fi
"#;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {out:?}");
    String::from_utf8(out.stdout).unwrap()
}

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(60);
    while !f() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

struct Rig {
    _dir: tempfile::TempDir,
    srv: Server,
    out: PathBuf,
    ws: PathBuf,
    new: PathBuf,
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let ws = base.join("Application Support/node");
        let out = base.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let seed = base.join("seed");
        std::fs::create_dir_all(&seed).unwrap();
        git(&seed, &["init", "-q", "-b", "main"]);
        std::fs::write(seed.join("a.txt"), "a\n").unwrap();
        git(&seed, &["add", "."]);
        git(&seed, &["commit", "-q", "-m", "init"]);
        std::fs::create_dir_all(&ws).unwrap();
        let clone = ws.join("app");
        git(
            &base,
            &[
                "clone",
                "-q",
                seed.to_str().unwrap(),
                clone.to_str().unwrap(),
            ],
        );
        let cfg = base.join("config.toml");
        let q = |s: &str| serde_json::to_string(s).unwrap();
        std::fs::write(
            &cfg,
            format!(
                r#"
workspace_root = {ws}
log_dir = {logs}
poll_seconds = 1

[pool]
total = 2

[agents.fake]
cmd = ["sh", "-c", {bot}, "fake", "fresh", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["sh", "-c", {bot}, "fake", "resume", "{{session_id}}", "{{prompt}}"]
session = "preset"
bot_args = []

[agents.job]
cmd = ["sh", "-c", {task}, "job", "{{session_id}}", "{{prompt}}"]
resume_cmd = ["sh", "-c", {task}, "job", "{{session_id}}", "{{prompt}}"]
session = "preset"
"#,
                ws = q(ws.to_str().unwrap()),
                logs = q(base.join("logs").to_str().unwrap()),
                bot = q(BOT),
                task = q(TASK),
            ),
        )
        .unwrap();
        let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);
        let f = out.join("bot.json");
        let bot = json!({"name":"b","labels":["a"],"agent":"fake","identity":"I","conduct":"C"});
        std::fs::write(&f, bot.to_string()).unwrap();
        srv.ok(&["bot", "add", "--file", f.to_str().unwrap()]);
        srv.ok(&["bot", "set", "b", "--repo", "app", "--why", "test"]);
        Rig {
            new: base.join("home/.axe/runs/edge/p"),
            _dir: dir,
            srv,
            out,
            ws,
        }
    }

    fn old(&self) -> PathBuf {
        self.ws.join(".runs")
    }

    fn node(&self, moved: bool) -> Worker {
        let out = self.out.display().to_string();
        let root = self.new.display().to_string();
        let mut env = vec![("OUT", out.as_str())];
        if moved {
            env.push(("AXE_RUN_ROOT", &root));
        }
        self.srv.dispatcher(&[], &env)
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.out.join(name)).unwrap_or_default()
    }

    /// The bot's runs, oldest first.
    fn runs(&self) -> Vec<Value> {
        let mut v: Vec<Value> =
            serde_json::from_value(self.srv.get("/api/bot-runs?bot=b")).unwrap();
        v.reverse();
        v
    }

    /// Waits until the bot has run successfully since its run `after` (and
    /// has no live run); its last run's mode and folder.
    fn ran(&self, after: usize) -> (usize, String) {
        wait_for("a good bot run", || {
            let r = self.runs();
            r.len() > after && r.last().unwrap()["exit_code"] == 0
        });
        let r = self.runs();
        (
            r.len(),
            self.read(&format!("run-{}", r.last().unwrap()["id"])),
        )
    }

    fn wake(&self) -> (usize, String) {
        let n = self.runs().len();
        self.srv.ok(&["bot", "wake", "b", "--now", "--note", "go"]);
        self.ran(n)
    }

    fn started(&self) -> Vec<Value> {
        let conn = axe::db::open(&self.srv.db).unwrap();
        let mut q = conn
            .prepare("SELECT body FROM bot_events WHERE kind='run_start' ORDER BY id")
            .unwrap();
        let rows = q.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(|b| serde_json::from_str(&b.unwrap()).unwrap())
            .collect()
    }

    fn service(&self, verb: &str, state: &str) {
        self.srv.ok(&["service", verb, "s"]);
        self.service_is(state);
    }

    fn service_is(&self, state: &str) {
        wait_for(state, || {
            self.srv.get("/api/services/s")["status"]["state"] == state
        });
    }

    fn task(&self, title: &str) -> i64 {
        let id = self.srv.ok(&[
            "task", "add", "--title", title, "--owner", "bot:b", "--agent", "job",
        ]);
        id.trim().trim_start_matches('#').parse().unwrap()
    }
}

#[test]
fn a_bot_folder_follows_the_run_root_between_runs_and_back() {
    let r = Rig::new();
    let (old, new) = (r.old().join("bot-b"), r.new.join("bot-b"));

    // Before: everything in the old root.
    let node = r.node(false);
    let (_, run) = r.ran(0);
    assert_eq!(run, format!("fresh {}", old.display()));
    std::fs::write(old.join("repos/app/a.txt"), "changed\n").unwrap();
    std::fs::write(old.join("repos/app/new.txt"), "untracked\n").unwrap();
    let first = r.task("unfinished");
    let task = |id: i64| r.read(&format!("task-{id}"));
    wait_for("the task's first run", || {
        r.srv.get(&format!("/api/tasks/{first}"))["state"] == "blocked"
    });
    r.srv.ok(&[
        "service",
        "set",
        "s",
        "--owner",
        "bot:b",
        "--command",
        "echo \"$PWD ${AXE_RUN_ROOT:-unset} $AXE_SECRETS_DIR\" > \"$OUT/service\"; exec sleep 300",
    ]);
    r.service_is("running");
    let before = r.runs().len();
    node.stop();
    std::fs::remove_file(r.out.join("service")).unwrap();

    // The new root, with a service in the folder: the bot runs where it is.
    let node = r.node(true);
    wait_for("the service", || !r.read("service").is_empty());
    let service = |at: &Path| format!("{0} unset {0}/.secrets\n", at.display());
    assert_eq!(r.read("service"), service(&old));
    // The stop told the bot about its service, and that run comes at any
    // time now: wait for it, or it may be the one that is held.
    r.ran(before);
    std::fs::write(r.out.join("hold"), "").unwrap();
    let live = r.runs().len() + 1;
    r.srv.ok(&["bot", "wake", "b", "--now", "--note", "go"]);
    wait_for("the held run", || {
        !r.read(&format!("run-{live}")).is_empty()
    });
    let run = r.read(&format!("run-{live}"));
    assert_eq!(run, format!("resume {}", old.display()));
    assert!(!r.read(&format!("env-{live}")).contains("AXE_RUN_ROOT"));
    let event = r.started().pop().unwrap();
    let note = event["folder_note"].as_str().unwrap();
    assert!(note.contains("service s uses it"), "{note}");

    // The service is gone, but that run is live: a run of another context
    // does not move the folder under it.
    r.service("stop", "stopped");
    r.srv.ok(&[
        "bot",
        "wake",
        "b",
        "--now",
        "--note",
        "go",
        "--context",
        "telegram:42",
    ]);
    let (n, run) = r.ran(live);
    assert_eq!(run, format!("fresh {}", old.display()));
    assert_eq!(r.runs()[live - 1]["ended_at"], Value::Null);
    assert!(!new.exists());
    std::fs::remove_file(r.out.join("hold")).unwrap();
    wait_for("the held run's end", || {
        r.runs()[live - 1]["exit_code"] == 0
    });

    // Nobody in it: it moves. The session does not resume there, so the
    // bot starts a fresh one after two failed runs.
    let (after, run) = r.wake();
    assert_eq!(run, format!("fresh {}", new.display()));
    assert_eq!(after, n + 3);
    let moved: Vec<Value> = r.started()[n..]
        .iter()
        .map(|e| e["moved_from"].clone())
        .collect();
    assert_eq!(moved, [json!(old), Value::Null, Value::Null]);
    assert!(!old.exists());
    let wt = new.join("repos/app");
    let status = git(&wt, &["status", "--porcelain"]);
    assert_eq!(status, " M a.txt\n?? new.txt\n");
    // Its services and secrets are there too.
    r.service("start", "running");
    wait_for("the service", || r.read("service") == service(&new));

    // An unfinished task goes on where it started, a new one does not.
    std::fs::write(r.out.join("go"), "").unwrap();
    r.srv.ok(&[
        "task",
        "set",
        &first.to_string(),
        "--state",
        "pending",
        "--note",
        "go on",
    ]);
    let second = r.task("new");
    for id in [first, second] {
        let log = || r.srv.ok(&["task", "log", &id.to_string(), "--full"]);
        let end = Instant::now() + Duration::from_secs(60);
        while r.srv.get(&format!("/api/tasks/{id}"))["state"] != "done" {
            assert!(Instant::now() < end, "task {id} is not done: {}", log());
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let at = |root: &Path, id: i64| format!("{}/task-{id}\n", root.display());
    assert_eq!(task(first), at(&r.old(), first).repeat(2));
    assert_eq!(task(second), at(&r.new, second));

    // Undo: `run_root` names the old place, and the node starts again.
    r.service("stop", "stopped");
    node.stop();
    let text = std::fs::read_to_string(&r.srv.config).unwrap();
    std::fs::write(
        &r.srv.config,
        format!("{text}\n[worktrees]\nrun_root = {:?}\n", r.old()),
    )
    .unwrap();
    let node = r.node(true);
    let (_, run) = r.wake();
    assert_eq!(run, format!("fresh {}", old.display()));
    assert!(!new.exists());
    assert_eq!(
        git(&old.join("repos/app"), &["status", "--porcelain"]),
        " M a.txt\n?? new.txt\n"
    );
    node.stop();
}
