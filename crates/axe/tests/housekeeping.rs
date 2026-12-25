//! Housekeeping against real `git worktree` fixtures and a fake server on
//! 127.0.0.1 that serves task rows and events and records bot wakes.

mod common;

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use axe::client::Client;
use axe::config::Config;
use axe::housekeeping::{Keeper, Rules};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, Duration, OffsetDateTime};

const OLD: &str = "2020-01-01T00:00:00Z";
/// Normal retention in these tests: 48h.
const RETENTION: &str = "retention 172800s";

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

fn repo(path: &Path) {
    fs::create_dir_all(path).unwrap();
    git(path, &["init", "-q"]);
    fs::write(path.join("tracked.txt"), "x").unwrap();
    git(path, &["add", "tracked.txt"]);
    git(path, &["commit", "-q", "-m", "init"]);
    // Everything so far counts as pushed; ignored paths are build output.
    git(path, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    let exclude = git(path, &["rev-parse", "--git-path", "info/exclude"]);
    let exclude = path.join(exclude.trim());
    fs::create_dir_all(exclude.parent().unwrap()).unwrap();
    fs::write(exclude, "_repo/\nnode_modules/\nnested/\ninner-wt/\n").unwrap();
}

fn add_worktree(owner: &Path, path: &Path, branch: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    git(
        owner,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            branch,
            path.to_str().unwrap(),
        ],
    );
}

type Routes = HashMap<String, Value>;

/// Fake server: GET path -> JSON body, anything else a 404. Every POST is
/// recorded as `(path, body)` and answered with `post_status`. The batch read
/// is answered from the single reads' routes; below [`OLDER`] the server
/// answers it as one from before it existed.
struct Fake {
    url: String,
    posts: Arc<Mutex<Vec<(String, Value)>>>,
    /// Every GET: its path with the query, and the bytes of its answer.
    gets: Arc<Mutex<Vec<(String, usize)>>>,
    /// Replaces routes once a GET whose path starts with the prefix is answered.
    then: Arc<Mutex<Option<(String, Routes)>>>,
}

/// The base path at which a [`Fake`] is a server without the batch read.
const OLDER: &str = "/older";

/// What the server answers to `/api/tasks/states?ids=`, from the single reads.
fn states(routes: &Routes, ids: &str) -> Value {
    let (mut tasks, mut missing) = (Vec::new(), Vec::new());
    for id in ids.replace("%2C", ",").split(',') {
        let n: i64 = id.parse().unwrap();
        let Some(t) = routes.get(&format!("/api/tasks/{id}")) else {
            missing.push(n);
            continue;
        };
        let events = routes[&format!("/api/tasks/{id}/events")]
            .as_array()
            .unwrap();
        let last = |f: &dyn Fn(&Value) -> bool| events.iter().rev().find(|e| f(e));
        let done = last(&|e| e["kind"] == "state" && e["to_value"] == "done");
        let run = last(&|e| e["kind"] == "run_start" || e["kind"] == "run_end");
        tasks.push(json!({
            "id": n,
            "state": t["state"],
            "status": t.get("status").unwrap_or(&t["state"]),
            "updated_at": t["updated_at"].as_str().unwrap_or_default(),
            "done_at": done.map(|e| &e["at"]),
            "run_live": run.is_some_and(|e| e["kind"] == "run_start"),
            "last_run_at": run.map(|e| &e["at"]),
        }));
    }
    json!({"tasks": tasks, "missing": missing})
}

fn serve(mut routes: HashMap<String, Value>, post_status: u16) -> Fake {
    routes
        .entry("/api/sessions".into())
        .or_insert_with(|| json!({"resumable": [], "known": []}));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let posts = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&posts);
    let gets = Arc::new(Mutex::new(Vec::new()));
    let then: Arc<Mutex<Option<(String, Routes)>>> = Arc::default();
    let (read, change) = (Arc::clone(&gets), Arc::clone(&then));
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut req = Vec::new();
            let mut buf = [0; 4096];
            let head_end = loop {
                if let Some(i) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                    break i + 4;
                }
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break req.len();
                }
                req.extend_from_slice(&buf[..n]);
            };
            let head = String::from_utf8_lossy(&req[..head_end]).to_string();
            let len: usize = head
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse().ok())?
                })
                .unwrap_or(0);
            while req.len() < head_end + len {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
            }
            let mut words = head.split_whitespace();
            let method = words.next().unwrap_or("").to_string();
            let path = words.next().unwrap_or("").to_string();
            let (status, body) = if method == "POST" {
                let body = serde_json::from_slice(&req[head_end..]).unwrap_or(Value::Null);
                recorded.lock().unwrap().push((path, body));
                let reply = json!({"wake": 1, "due_at": OLD}).to_string();
                (post_status, reply)
            } else {
                let older = path.strip_prefix(OLDER);
                let path = older.unwrap_or(&path).to_string();
                let (status, body) = match path.strip_prefix("/api/tasks/states?ids=") {
                    Some(_) if older.is_some() => {
                        (400, r#"{"error":"invalid task id \"states\""}"#.to_string())
                    }
                    Some(ids) => (200, states(&routes, ids).to_string()),
                    None => match routes.get(&path) {
                        Some(v) => (200, v.to_string()),
                        None => (404, r#"{"error":"not found"}"#.to_string()),
                    },
                };
                let mut change = change.lock().unwrap();
                if change.as_ref().is_some_and(|(p, _)| path.starts_with(p)) {
                    routes.extend(change.take().unwrap().1);
                }
                read.lock().unwrap().push((path, body.len()));
                (status, body)
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    Fake {
        url,
        posts,
        gets,
        then,
    }
}

fn task(routes: &mut HashMap<String, Value>, id: u64, state: &str, done_at: &str) {
    routes.insert(
        format!("/api/tasks/{id}"),
        json!({"id": id, "state": state}),
    );
    routes.insert(
        format!("/api/tasks/{id}/events"),
        json!([
            {"id": 1, "task_id": id, "at": OLD, "kind": "created", "to_value": null},
            {"id": 2, "task_id": id, "at": done_at, "kind": "state", "from_value": "in_progress", "to_value": state},
        ]),
    );
}

fn ago(d: Duration) -> String {
    (OffsetDateTime::now_utc() - d).format(&Rfc3339).unwrap()
}

/// A config for `workspace` with 48h retention and extra TOML (`[housekeeping.*]` tables).
/// Its log dir (`<workspace>-logs`) and runtime registry (`<workspace>-runtimes`, empty
/// unless a test adds one) sit beside the workspace, so log retention never
/// reaches the real `~/.local/state/axe/logs` or `~/.claude`.
fn config(workspace: &Path, extra: &str) -> Config {
    let logs = workspace.with_file_name("axe-logs");
    let runtimes = workspace.with_file_name("axe-runtimes");
    fs::create_dir_all(&runtimes).unwrap();
    Config::parse(&format!(
        "workspace_root = {:?}\nlog_dir = {:?}\n[runtimes]\ndir = {:?}\n\
         [housekeeping]\nretention = \"48h\"\n{extra}",
        workspace.to_str().unwrap(),
        logs.to_str().unwrap(),
        runtimes.to_str().unwrap()
    ))
    .unwrap()
}

/// A block that is always under pressure, with the short retention.
fn always_pressure(path: &Path) -> String {
    format!(
        "[housekeeping.pressure]\npath = {:?}\nfree_below_gib = 1000000000\nretention = \"1h\"\n",
        path.to_str().unwrap()
    )
}

fn calm(path: &Path) -> String {
    format!(
        "[housekeeping.pressure]\npath = {:?}\nfree_below_gib = 0\nretention = \"1h\"\n",
        path.to_str().unwrap()
    )
}

/// A keeper on the server at `url`, after a check that a dry run there and
/// one against a server without the batch read decide the same: every test
/// below also covers the older server.
fn keeper(cfg: &Config, url: &str, apply: bool, dir: &Path) -> Keeper {
    let older = format!("{url}{OLDER}");
    assert_eq!(decisions(cfg, url, dir), decisions(cfg, &older, dir));
    plain_keeper(cfg, url, apply, dir)
}

/// What a dry run on the server at `url` decides, in a form two runs share:
/// seconds pass between them, and only the messages of a failed lookup and
/// of a server that cannot be reached differ.
fn decisions(cfg: &Config, url: &str, dir: &Path) -> Vec<String> {
    let mut tick = plain_keeper(cfg, url, false, dir).tick(None, &AtomicBool::new(false));
    for line in &mut tick.lines {
        for why in line["skipped"].as_array_mut().into_iter().flatten() {
            // What follows is the system's error, which may be "reset" once
            // and "refused" the next time.
            let text = why.as_str().unwrap();
            if let Some((what, _)) = text.split_once(UNREACHABLE) {
                *why = json!(format!("{what}{UNREACHABLE}"));
            }
        }
    }
    let lines = tick.lines.iter().filter(|l| l["event"] != "pressure");
    lines
        .map(|l| match l["reason"].as_str() {
            Some(r) if r.starts_with("task lookup failed") => {
                format!("{} {} no task", l["path"], l["decision"])
            }
            _ => l
                .to_string()
                .replace(OLDER, "")
                .replace(|c: char| c.is_ascii_digit(), ""),
        })
        .collect()
}

/// How the client's error starts when the server does not answer.
const UNREACHABLE: &str = "cannot reach axe server at ";

/// A closed port may reset one connection and refuse the next: both are the
/// same outage, and the decisions are the same.
#[test]
fn a_reset_and_a_refused_connection_decide_the_same() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    fs::create_dir_all(workspace.join(".runs/task-7")).unwrap();
    let cfg = config(&workspace, "");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let resets = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            // Closing with the rest of the request unread resets it.
            let _ = stream.unwrap().read(&mut [0]);
        }
    });
    let closed = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let reset = decisions(&cfg, &resets, &tmp);
    assert_eq!(reset, decisions(&cfg, &format!("http://{closed}"), &tmp));
    let skipped = format!("sessions: {UNREACHABLE}");
    assert!(reset.iter().any(|l| l.contains(&skipped)), "{reset:?}");
}

fn plain_keeper(cfg: &Config, url: &str, apply: bool, dir: &Path) -> Keeper {
    let client = Client::at(url.to_string(), "housekeeper".into()).with_token("t");
    Keeper::new(Rules::new(cfg).unwrap(), client, apply).with_episode(dir.join("disk-pause"))
}

/// Run folder decisions: path -> (decision, reason).
fn folder_lines(lines: &[Value]) -> HashMap<PathBuf, (String, String)> {
    kind_lines(lines, "run_folder")
        .into_iter()
        .map(|(path, (_, decision, reason))| (path, (decision, reason)))
        .collect()
}

/// One tick of a fresh keeper: `(ok, run folder decisions)`.
fn run(
    tmp: &Path,
    cfg: &Config,
    url: &str,
    apply: bool,
) -> (bool, HashMap<PathBuf, (String, String)>) {
    let tick = keeper(cfg, url, apply, tmp).tick(None, &AtomicBool::new(false));
    (tick.ok, folder_lines(&tick.lines))
}

#[test]
fn removes_only_old_done_task_run_folders() {
    removes_only_old_done(|_| String::new(), RETENTION);
}

#[test]
fn removes_only_old_done_task_run_folders_under_pressure() {
    removes_only_old_done(always_pressure, "retention 3600s");
}

fn removes_only_old_done(pressure: fn(&Path) -> String, retention_reason: &str) {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    let dep = workspace.join("dep");
    let root = workspace.join(".runs");
    repo(&main);
    repo(&dep);

    // task-7: clean worktree with ignored nested repos, worktrees and build output.
    let folder7 = root.join("task-7");
    run_folder(&folder7, &[(&main, "proj")]);
    let wt7 = folder7.join("repos/proj");
    repo(&wt7.join("nested"));
    git(
        &wt7.join("nested"),
        &["worktree", "add", "-q", "-b", "inner", "../inner-wt"],
    );
    // A dependency worktree nested at <repo worktree>/_repo/<name>.
    add_worktree(&dep, &wt7.join("_repo/dep"), "task-7");
    fs::create_dir_all(wt7.join("node_modules/pkg")).unwrap();
    fs::write(wt7.join("node_modules/pkg/index.js"), "x").unwrap();
    // Retained: not done, too recent, not a git worktree, unknown task,
    // symlink, other name.
    for name in ["task-9", "task-10", "task-11", "task-13", "other"] {
        fs::create_dir_all(root.join(name).join("repos/proj")).unwrap();
    }
    std::os::unix::fs::symlink(&main, root.join("task-12")).unwrap();

    let mut routes = HashMap::new();
    task(&mut routes, 7, "done", OLD);
    task(&mut routes, 9, "pending", OLD);
    task(&mut routes, 10, "done", &ago(Duration::minutes(5)));
    task(&mut routes, 11, "done", OLD);
    task(&mut routes, 12, "done", OLD);
    let url = serve(routes, 200).url;

    let retained = |lines: &HashMap<PathBuf, (String, String)>| {
        for (name, reason) in [
            ("task-9", "task state is \"pending\""),
            ("task-10", retention_reason),
            ("task-11", "not a registered git worktree"),
            ("task-12", "not a real directory"),
            ("task-13", "lookup failed"),
        ] {
            let (decision, why) = &lines[&root.join(name)];
            assert_eq!(decision, "retain", "{name}");
            assert!(why.contains(reason), "{name}: {why}");
        }
        assert!(!lines.contains_key(&root.join("other")));
        assert_eq!(lines.len(), 6);
    };

    let cfg = config(&workspace, &pressure(&tmp));
    // Outage retains everything.
    let dead = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let (ok, lines) = run(&tmp, &cfg, &format!("http://{dead}"), true);
    assert!(ok);
    assert!(lines.values().all(|(d, _)| d == "retain"));
    assert!(lines[&folder7].1.contains("lookup failed"));
    assert!(wt7.exists());

    let (ok, lines) = run(&tmp, &cfg, &url, false);
    assert!(ok);
    assert_eq!(lines[&folder7].0, "would_delete");
    retained(&lines);
    assert!(wt7.join("nested/.git").exists());

    let (ok, lines) = run(&tmp, &cfg, &url, true);
    assert!(ok);
    assert_eq!(lines[&folder7].0, "deleted", "{:?}", lines[&folder7]);
    retained(&lines);
    assert!(!folder7.exists());
    assert!(!git(&main, &["worktree", "list"]).contains("task-7"));
    assert!(!git(&dep, &["worktree", "list"]).contains("task-7"));
    // Branches are never deleted.
    assert!(git(&main, &["branch", "--list", "task-7--work"]).contains("task-7"));
    assert!(git(&dep, &["branch", "--list", "task-7"]).contains("task-7"));
    for name in ["task-9", "task-10", "task-11", "task-13", "other"] {
        assert!(root.join(name).is_dir(), "{name}");
    }
    assert!(fs::symlink_metadata(root.join("task-12"))
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(main.join(".git").is_dir());
}

#[test]
fn each_safety_condition_blocks_removal() {
    safety_conditions_block(|_| String::new());
}

#[test]
fn each_safety_condition_blocks_removal_under_pressure() {
    safety_conditions_block(always_pressure);
}

fn safety_conditions_block(pressure: fn(&Path) -> String) {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    let dep = workspace.join("dep");
    let root = workspace.join(".runs");
    repo(&main);
    repo(&dep);
    let mut routes = HashMap::new();
    let mut worktree = |id: u64| {
        let folder = root.join(format!("task-{id}"));
        run_folder(&folder, &[(&main, "proj")]);
        task(&mut routes, id, "done", OLD);
        folder.join("repos/proj")
    };

    let clean = worktree(1);
    fs::create_dir_all(clean.join("node_modules/pkg")).unwrap();
    fs::write(clean.join("node_modules/pkg/index.js"), "x").unwrap();
    let clean_dep = worktree(2);
    add_worktree(&dep, &clean_dep.join("_repo/dep"), "task-2");

    let dirty = worktree(3);
    fs::write(dirty.join("tracked.txt"), "changed").unwrap();
    let untracked = worktree(4);
    fs::write(untracked.join("notes.txt"), "x").unwrap();
    let unpushed = worktree(5);
    git(&unpushed, &["commit", "-q", "--allow-empty", "-m", "local"]);
    let nested_dirty = worktree(6);
    add_worktree(&dep, &nested_dirty.join("_repo/dep"), "task-6");
    fs::write(nested_dirty.join("_repo/dep/notes.txt"), "x").unwrap();
    let nested_unpushed = worktree(7);
    add_worktree(&dep, &nested_unpushed.join("_repo/dep"), "task-7");
    git(
        &nested_unpushed.join("_repo/dep"),
        &["commit", "-q", "--allow-empty", "-m", "local"],
    );
    let live_run = worktree(8);
    let live_process = worktree(9);
    let locked = worktree(10);
    git(&main, &["worktree", "lock", locked.to_str().unwrap()]);
    let pushed = worktree(11);
    git(&pushed, &["commit", "-q", "--allow-empty", "-m", "pushed"]);
    git(
        &pushed,
        &["update-ref", "refs/remotes/origin/task-11", "HEAD"],
    );
    let not_git = root.join("task-12/repos/proj");
    fs::create_dir_all(&not_git).unwrap();
    task(&mut routes, 12, "done", OLD);

    routes.insert(
        "/api/tasks/8/events".into(),
        json!([
            {"at": OLD, "kind": "state", "to_value": "done"},
            {"at": OLD, "kind": "run_start", "to_value": "claim"},
        ]),
    );
    let url = serve(routes, 200).url;
    let mut sleeper = Command::new("sleep")
        .arg("60")
        .current_dir(&live_process)
        .spawn()
        .unwrap();

    let kept = [
        (&dirty, "repos/proj has 1 modified"),
        (&untracked, "repos/proj has 1 modified or untracked"),
        (&unpushed, "repos/proj has 1 commits on no remote"),
        (&nested_dirty, "_repo/dep has 1 modified"),
        (&nested_unpushed, "_repo/dep has 1 commits"),
        (&live_run, "live run"),
        (&live_process, "running inside"),
        (&not_git, "not a registered git worktree"),
    ];

    let folder = |wt: &Path| wt.ancestors().nth(2).unwrap().to_path_buf();
    let cfg = config(&workspace, &pressure(&tmp));
    let (ok, lines) = run(&tmp, &cfg, &url, false);
    assert!(ok);
    for wt in [&clean, &clean_dep, &locked, &pushed] {
        assert_eq!(
            lines[&folder(wt)].0,
            "would_delete",
            "{:?}",
            lines[&folder(wt)]
        );
    }

    let (ok, lines) = run(&tmp, &cfg, &url, true);
    sleeper.kill().unwrap();
    sleeper.wait().unwrap();
    assert!(!ok, "a failed removal is reported");
    for (wt, reason) in kept {
        let (decision, why) = &lines[&folder(wt)];
        assert_eq!(decision, "retain", "{wt:?}: {why}");
        assert!(why.contains(reason), "{wt:?}: {why}");
        assert!(wt.exists(), "{wt:?}");
    }
    // A failed removal is reported and does not stop later candidates.
    assert_eq!(
        lines[&folder(&locked)].0,
        "error",
        "{:?}",
        lines[&folder(&locked)]
    );
    assert!(locked.exists());
    for wt in [&clean, &clean_dep, &pushed] {
        assert_eq!(lines[&folder(wt)].0, "deleted", "{:?}", lines[&folder(wt)]);
        assert!(!folder(wt).exists(), "{wt:?}");
    }
    assert!(!git(&dep, &["worktree", "list"]).contains("/task-2/"));
    assert!(git(&dep, &["branch", "--list", "task-2"]).contains("task-2"));
}

#[test]
fn retention_is_short_only_under_pressure() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    let root = workspace.join(".runs");
    repo(&main);
    let wt = root.join("task-1");
    run_folder(&wt, &[(&main, "proj")]);
    let mut routes = HashMap::new();
    task(&mut routes, 1, "done", &ago(Duration::hours(2)));
    let url = serve(routes, 200).url;

    let (ok, lines) = run(&tmp, &config(&workspace, &calm(&tmp)), &url, true);
    assert!(ok);
    assert_eq!(lines[&wt].0, "retain", "{:?}", lines[&wt]);
    assert!(lines[&wt].1.contains(RETENTION));

    let pressed = config(&workspace, &always_pressure(&tmp));
    let (ok, lines) = run(&tmp, &pressed, &url, false);
    assert!(ok);
    assert_eq!(lines[&wt].0, "would_delete", "{:?}", lines[&wt]);
    assert!(wt.exists(), "dry-run keeps it");

    let (ok, lines) = run(&tmp, &pressed, &url, true);
    assert!(ok);
    assert_eq!(lines[&wt].0, "deleted", "{:?}", lines[&wt]);
    assert!(!wt.exists());
}

#[test]
fn unpressured_ticks_sweep_hourly() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    fs::create_dir_all(workspace.join(".runs/task-1")).unwrap();
    let url = serve(HashMap::new(), 200).url;
    let stop = AtomicBool::new(false);
    let sweep = |k: &mut Keeper| folder_lines(&k.tick(None, &stop).lines).len();

    for apply in [true, false] {
        let mut k = keeper(&config(&workspace, &calm(&tmp)), &url, apply, &tmp);
        assert_eq!(sweep(&mut k), 1);
        assert_eq!(sweep(&mut k), 0, "swept again within the hour");
    }
    let mut once = keeper(&config(&workspace, &calm(&tmp)), &url, false, &tmp).one_off();
    assert_eq!(sweep(&mut once), 1);
    assert_eq!(sweep(&mut once), 1, "a one-off sweep always reports");
    let mut pressed = keeper(
        &config(&workspace, &always_pressure(&tmp)),
        &url,
        true,
        &tmp,
    );
    assert_eq!(sweep(&mut pressed), 1);
    assert_eq!(sweep(&mut pressed), 1, "pressure sweeps every tick");
    let mut plain = keeper(&config(&workspace, ""), &url, true, &tmp);
    assert_eq!(sweep(&mut plain), 1);
    assert_eq!(
        sweep(&mut plain),
        1,
        "without [housekeeping.pressure] every tick sweeps"
    );
}

/// An executable that appends its arguments to `log`, one call per line.
fn recorder(dir: &Path, name: &str, log: &Path) -> PathBuf {
    let path = dir.join(name);
    fs::write(
        &path,
        format!("#!/bin/sh\necho \"$*\" >> {}\n", log.display()),
    )
    .unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn calls(log: &Path) -> Vec<String> {
    fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

#[test]
fn cache_trim_runs_only_under_pressure() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("missing-workspace");
    let log = tmp.join("trim.log");
    let bin = recorder(&tmp, "trim", &log);
    let url = serve(HashMap::new(), 200).url;
    let block = |below: u64| {
        let bin = bin.to_str().unwrap();
        config(
            &workspace,
            &format!(
                "[housekeeping.pressure]\npath = {:?}\nfree_below_gib = {below}\n\
                 cache_trim = [[{bin:?}, \"go\"], [{bin:?}, \"uv\"]]\n",
                tmp.to_str().unwrap()
            ),
        )
    };
    let stop = AtomicBool::new(false);

    assert!(keeper(&block(0), &url, true, &tmp).tick(None, &stop).ok);
    assert!(calls(&log).is_empty(), "no pressure, no trim");

    let tick = keeper(&block(1_000_000_000), &url, false, &tmp).tick(None, &stop);
    assert!(tick.ok);
    assert!(
        tick.lines.iter().any(|l| l["result"] == "would_run"),
        "{:?}",
        tick.lines
    );
    assert!(calls(&log).is_empty(), "dry-run does not trim");

    let mut k = keeper(&block(1_000_000_000), &url, true, &tmp);
    assert!(k.tick(None, &stop).ok);
    assert_eq!(calls(&log), ["go", "uv"]);
    assert!(k.tick(None, &stop).ok);
    assert_eq!(calls(&log), ["go", "uv"], "at most hourly");
}

fn admission(admitting: Value, disk: &str) -> Value {
    json!({"enabled": true, "admitting": admitting, "checked_at": OLD,
           "signals": [{"name": "disk", "level": disk}, {"name": "memory", "level": "clear"}]})
}

fn alert_config(tmp: &Path, after: &str) -> Config {
    config(
        &tmp.join("missing-workspace"),
        &format!("[housekeeping.alert]\nbot = \"axe-os\"\nafter = {after:?}\n"),
    )
}

#[test]
fn disk_pause_alerts_once_per_episode() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let fake = serve(HashMap::new(), 200);
    let wakes = || fake.posts.lock().unwrap().clone();
    let paused = admission(json!(false), "constrained");
    let clear = admission(json!(true), "clear");
    let memory_only = admission(json!(false), "clear");
    let unknown = admission(Value::Null, "constrained");
    let stop = AtomicBool::new(false);
    let mut late = keeper(&alert_config(&tmp, "1h"), &fake.url, true, &tmp);
    let mut soon = keeper(&alert_config(&tmp, "1s"), &fake.url, true, &tmp);
    let mut dry = keeper(&alert_config(&tmp, "1s"), &fake.url, false, &tmp);

    // Before the deadline nothing fires, and a dry-run never does.
    assert!(late.tick(Some(&paused), &stop).ok);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    assert!(dry.tick(Some(&paused), &stop).ok);
    assert!(wakes().is_empty());

    // Past the deadline it fires once, however many ticks follow.
    assert!(soon.tick(Some(&paused), &stop).ok);
    assert!(soon.tick(Some(&paused), &stop).ok);
    let fired = wakes();
    assert_eq!(fired.len(), 1, "{fired:?}");
    assert_eq!(fired[0].0, "/api/bots/axe-os/wakes");
    assert_eq!(fired[0].1["now"], true);
    let key = fired[0].1["key"].as_str().unwrap().to_string();
    assert!(key.starts_with("housekeeping-disk-pause-"), "{key}");

    // An unknown report neither ends the episode nor fires.
    assert!(soon.tick(Some(&unknown), &stop).ok);
    assert!(soon.tick(Some(&paused), &stop).ok);
    assert_eq!(wakes().len(), 1);

    // A pause for another reason is not a disk episode.
    assert!(soon.tick(Some(&memory_only), &stop).ok);
    assert_eq!(wakes().len(), 1);

    // Clearing ends it; a later pause is a new episode with a new key.
    assert!(soon.tick(Some(&clear), &stop).ok);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    assert!(soon.tick(Some(&paused), &stop).ok);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    assert!(soon.tick(Some(&paused), &stop).ok);
    let fired = wakes();
    assert_eq!(fired.len(), 2, "{fired:?}");
    assert_ne!(fired[0].1["key"], fired[1].1["key"]);
}

#[test]
fn failed_alert_is_retried() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let fake = serve(HashMap::new(), 500);
    let paused = admission(json!(false), "constrained");
    let stop = AtomicBool::new(false);
    let mut k = keeper(&alert_config(&tmp, "1s"), &fake.url, true, &tmp);
    assert!(k.tick(Some(&paused), &stop).ok, "the episode starts");
    std::thread::sleep(std::time::Duration::from_millis(1100));
    assert!(!k.tick(Some(&paused), &stop).ok, "reported");
    assert!(!k.tick(Some(&paused), &stop).ok);
    let posts = fake.posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 2, "retried until it lands");
    assert_eq!(posts[0].1["key"], posts[1].1["key"], "same episode key");
}

/// Task-path decisions: path -> (task, decision, reason).
fn path_lines(lines: &[Value]) -> HashMap<PathBuf, (Value, String, String)> {
    lines
        .iter()
        .filter(|v| v["kind"] == "cache")
        .map(|v| {
            let s = |k: &str| v[k].as_str().unwrap().to_string();
            (
                PathBuf::from(s("path")),
                (v["task"].clone(), s("decision"), s("reason")),
            )
        })
        .collect()
}

/// Cache dirs with build output, and a fake server: 1 done long ago, 2 done
/// two hours ago, 3 live (in progress), 4 done but its run has not ended,
/// 5 done long ago with a scratch dir under a second template.
fn cache_fixture(tmp: &Path) -> (PathBuf, String) {
    let caches = tmp.join("cache/proj");
    for name in [
        "task-1-target",
        "task-2-target",
        "task-3-target",
        "task-4-target",
        "task-5-scratch",
        "task-x-target",
        "taskx-target",
    ] {
        fs::create_dir_all(caches.join(name).join("debug/deps")).unwrap();
        fs::write(caches.join(name).join("debug/deps/lib.rlib"), "x").unwrap();
    }
    let mut routes = HashMap::new();
    task(&mut routes, 1, "done", OLD);
    task(&mut routes, 2, "done", &ago(Duration::hours(2)));
    task(&mut routes, 3, "in_progress", OLD);
    task(&mut routes, 4, "done", OLD);
    task(&mut routes, 5, "done", OLD);
    routes.insert(
        "/api/tasks/4/events".into(),
        json!([
            {"at": OLD, "kind": "run_start", "to_value": null},
            {"at": OLD, "kind": "state", "to_value": "done"},
        ]),
    );
    (caches, serve(routes, 200).url)
}

fn cache_config(tmp: &Path, caches: &Path, extra: &str) -> Config {
    let target = caches.join("task-{id}-target");
    let scratch = caches.join("task-{id}-scratch");
    config(
        &tmp.join("missing-workspace"),
        &format!(
            "task_paths = [{:?}, {:?}]\n{extra}",
            target.to_str().unwrap(),
            scratch.to_str().unwrap()
        ),
    )
}

#[test]
fn done_task_caches_go_after_retention() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let (caches, url) = cache_fixture(&tmp);
    let at = |name: &str| caches.join(name);
    let cfg = cache_config(&tmp, &caches, "");
    let stop = AtomicBool::new(false);

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &stop);
    let lines = path_lines(&tick.lines);
    assert!(tick.ok, "{lines:?}");
    assert_eq!(lines[&at("task-1-target")].1, "would_delete");
    assert!(at("task-1-target").exists(), "dry-run keeps it");

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &stop);
    let lines = path_lines(&tick.lines);
    assert!(tick.ok, "{lines:?}");
    let decision = |name: &str| lines[&at(name)].clone();
    assert_eq!(decision("task-1-target").1, "deleted");
    assert_eq!(decision("task-1-target").0, json!(1));
    assert!(!at("task-1-target").exists());
    assert_eq!(decision("task-5-scratch").1, "deleted");
    assert!(!at("task-5-scratch").exists());
    let (_, d, reason) = decision("task-2-target");
    assert_eq!(d, "retain");
    assert!(reason.contains(RETENTION), "{reason}");
    let (_, d, reason) = decision("task-3-target");
    assert_eq!(
        (d.as_str(), reason.as_str()),
        ("retain", "task state is \"in_progress\"")
    );
    let (_, d, reason) = decision("task-4-target");
    assert_eq!(
        (d.as_str(), reason.as_str()),
        ("retain", "task has a live run")
    );
    let (task, d, reason) = decision("task-x-target");
    assert_eq!((task, d.as_str()), (Value::Null, "retain"));
    assert!(reason.contains("no task id"), "{reason}");
    assert!(!lines.contains_key(&at("taskx-target")), "not a task path");
    for name in [
        "task-2-target",
        "task-3-target",
        "task-4-target",
        "task-x-target",
        "taskx-target",
    ] {
        assert!(at(name).exists(), "{name}");
    }
}

#[test]
fn pressure_reclaims_done_task_caches_regardless_of_retention() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let (caches, url) = cache_fixture(&tmp);
    let at = |name: &str| caches.join(name);
    let cfg = cache_config(&tmp, &caches, &always_pressure(&tmp));

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    let lines = path_lines(&tick.lines);
    assert!(tick.ok, "{lines:?}");
    for name in ["task-1-target", "task-2-target"] {
        assert_eq!(
            lines[&at(name)].1,
            "deleted",
            "{name}: {:?}",
            lines[&at(name)]
        );
        assert!(!at(name).exists(), "{name}");
    }
    for name in ["task-3-target", "task-4-target", "task-x-target"] {
        assert_eq!(lines[&at(name)].1, "retain", "{name}");
        assert!(at(name).exists(), "{name}");
    }
    assert!(at("taskx-target").exists());
}

#[test]
fn dispatcher_thread_applies_and_stops() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    repo(&main);
    let wt = workspace.join(".runs/task-1");
    run_folder(&wt, &[(&main, "proj")]);
    let mut routes = HashMap::new();
    task(&mut routes, 1, "done", OLD);
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");
    let stop = Arc::new(AtomicBool::new(false));
    let client = Client::at(url.clone(), "housekeeper".into());

    // The node always applies: logs and worktrees on the first tick.
    let old_log = cfg.log_dir().join("9-1.log");
    aged(&old_log, 10, 40 * DAY);
    let handle = axe::housekeeping::start(
        &cfg,
        client,
        axe::admission::handle(None),
        Arc::clone(&stop),
    )
    .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while (wt.exists() || old_log.exists()) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(!wt.exists(), "the first tick runs at start");
    assert!(!old_log.exists(), "the first tick prunes logs");
    stop.store(true, Ordering::SeqCst);
    let started = std::time::Instant::now();
    handle.join().unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
}

#[test]
fn cli_dry_run_prints_decisions() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    repo(&main);
    let wt = workspace.join(".runs/task-1");
    run_folder(&wt, &[(&main, "proj")]);
    let recent = workspace.join(".runs/task-2");
    run_folder(&recent, &[(&main, "proj")]);
    let mut routes = HashMap::new();
    task(&mut routes, 1, "done", OLD);
    task(&mut routes, 2, "done", &ago(Duration::minutes(1)));
    let url = serve(routes, 200).url;
    let config = tmp.join("config.toml");
    let cli = |args: &[&str], cfg: &str| {
        fs::write(&config, cfg).unwrap();
        let mut c = Command::new(common::BIN);
        c.args(args)
            .env("AXE_CONFIG", &config)
            .env("AXE_SERVER", &url)
            .env("AXE_RETRY_SECS", "0")
            .env("AXE_ADMISSION_HOLD", tmp.join("hold.json"))
            .output()
            .unwrap()
    };
    fs::create_dir_all(tmp.join("runtimes")).unwrap();
    let good = format!(
        "workspace_root = {:?}\nlog_dir = {:?}\n[runtimes]\ndir = {:?}\n",
        workspace.to_str().unwrap(),
        tmp.join("logs").to_str().unwrap(),
        tmp.join("runtimes").to_str().unwrap()
    );

    let out = cli(&["housekeeping", "--dry-run"], &good);
    assert!(out.status.success(), "{out:?}");
    let lines: Vec<Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let lines = folder_lines(&lines);
    assert_eq!(lines[&wt].0, "would_delete", "{lines:?}");
    assert_eq!(lines[&recent].0, "retain");
    assert!(lines[&recent].1.contains("retention 21600s"), "{lines:?}");
    assert!(wt.exists() && recent.exists(), "dry-run deletes nothing");

    // Removal is only a node mode; bad config and modes are rejected.
    assert!(!cli(&["housekeeping"], &good).status.success());
    let bad = format!("{good}[housekeeping]\nretention = \"soon\"\n");
    assert!(!cli(&["housekeeping", "--dry-run"], &bad).status.success());
    let bad = format!("{good}[housekeeping.logs]\nmax_size = \"lots\"\n");
    assert!(!cli(&["housekeeping", "--dry-run"], &bad).status.success());
    // `--housekeep` is gone: the node always applies.
    let out = cli(&["node", "--housekeep=apply"], &good);
    assert_eq!(out.status.code(), Some(2), "{out:?}");
}

/// A task row as the server derives it: stored `state`, derived `status` and
/// `updated_at`, and events with a done event when the state is done.
fn held_task(
    routes: &mut HashMap<String, Value>,
    id: u64,
    state: &str,
    status: &str,
    updated: &str,
) {
    routes.insert(
        format!("/api/tasks/{id}"),
        json!({"id": id, "state": state, "status": status, "updated_at": updated}),
    );
    let mut events = vec![json!({"at": OLD, "kind": "created", "to_value": null})];
    if state == "done" {
        events.push(json!({"at": updated, "kind": "state", "to_value": "done"}));
    }
    routes.insert(format!("/api/tasks/{id}/events"), json!(events));
}

fn live_run(routes: &mut HashMap<String, Value>, id: u64) {
    routes.insert(
        format!("/api/tasks/{id}/events"),
        json!([{"at": OLD, "kind": "run_start", "to_value": null}]),
    );
}

/// Sets every mtime and atime in the tree to 2020.
fn age_tree(path: &Path) {
    let out = Command::new("find")
        .arg(path)
        .args([
            "-exec",
            "touch",
            "-h",
            "-d",
            "2020-01-01T00:00:00",
            "{}",
            "+",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn write_mib(path: &Path, mib: usize) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Random-ish bytes so no filesystem stores it sparse or compressed.
    let data: Vec<u8> = (0..mib << 20).map(|i| (i * 7919 % 251) as u8).collect();
    fs::write(path, data).unwrap();
}

/// Lines of one `kind`: path -> (task, decision, reason).
fn kind_lines(lines: &[Value], kind: &str) -> HashMap<PathBuf, (Value, String, String)> {
    lines
        .iter()
        .filter(|v| v["kind"] == kind)
        .map(|v| {
            let s = |k: &str| v[k].as_str().unwrap().to_string();
            (
                PathBuf::from(s("path")),
                (v["task"].clone(), s("decision"), s("reason")),
            )
        })
        .collect()
}

fn tmp_config(tmp: &Path, scratch: &Path, extra: &str) -> Config {
    config(
        &tmp.join("missing-workspace"),
        &format!(
            "[housekeeping.tmp]\ndir = {:?}\nfloor_mib = 2\nshared = [\"shared-*\"]\n{extra}",
            scratch.to_str().unwrap()
        ),
    )
}

/// Rule A: task-named scratch. Tasks: 1 done long ago, 2 done just now,
/// 3 in progress, 4 blocked (a pending task waiting) idle for hours, 5
/// escalated but updated a minute ago, 6 done with a live run, 7 done long
/// ago (scratch held open by a process), 8 blocked idle (small scratch).
fn scratch_fixture(tmp: &Path) -> (PathBuf, String) {
    let scratch = tmp.join("scratch");
    fs::create_dir_all(&scratch).unwrap();
    for name in [
        "t1",
        "task2-ci",
        "task-3-run",
        "t4ci-run",
        "5-build",
        "t6",
        "t7",
        "t8",
    ] {
        fs::create_dir_all(scratch.join(name).join("sub")).unwrap();
        fs::write(scratch.join(name).join("sub/f"), "x").unwrap();
    }
    fs::write(scratch.join("t1_list.json"), "[]").unwrap();
    write_mib(&scratch.join("t4ci-run/big"), 3);
    write_mib(&scratch.join("5-build/big"), 3);
    // A read-only tree (Go module cache) still goes.
    let ro = scratch.join("t1/sub");
    fs::set_permissions(&ro, fs::Permissions::from_mode(0o555)).unwrap();
    // Names that map to no task: a date, a leading zero, no digits.
    for name in ["2026-11-12-notes", "t07", "tsx-1000"] {
        fs::create_dir_all(scratch.join(name)).unwrap();
    }
    let mut routes = HashMap::new();
    let hours = ago(Duration::hours(5));
    held_task(&mut routes, 1, "done", "done", OLD);
    held_task(&mut routes, 2, "done", "done", &ago(Duration::minutes(1)));
    held_task(&mut routes, 3, "in_progress", "in_progress", OLD);
    held_task(&mut routes, 4, "pending", "blocked", &hours);
    held_task(
        &mut routes,
        5,
        "escalated",
        "escalated",
        &ago(Duration::minutes(1)),
    );
    held_task(&mut routes, 6, "done", "done", OLD);
    live_run(&mut routes, 6);
    held_task(&mut routes, 7, "done", "done", OLD);
    held_task(&mut routes, 8, "blocked", "blocked", &hours);
    (scratch, serve(routes, 200).url)
}

#[test]
fn task_scratch_follows_task_state() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let (scratch, url) = scratch_fixture(&tmp);
    let at = |name: &str| scratch.join(name);
    let cfg = tmp_config(&tmp, &scratch, "");
    let mut holder = Command::new("sleep")
        .arg("30")
        .current_dir(at("t7/sub"))
        .spawn()
        .unwrap();
    let stop = AtomicBool::new(false);

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &stop);
    let dry = kind_lines(&tick.lines, "tmp_task");
    assert!(tick.ok, "{dry:?}");
    assert_eq!(dry[&at("t1")].1, "would_delete", "{:?}", dry[&at("t1")]);
    assert_eq!(
        dry[&at("t4ci-run")].1,
        "would_delete",
        "{:?}",
        dry[&at("t4ci-run")]
    );
    assert!(
        at("t1").exists() && at("t4ci-run").exists(),
        "dry-run keeps them"
    );

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &stop);
    holder.kill().unwrap();
    holder.wait().unwrap();
    let lines = kind_lines(&tick.lines, "tmp_task");
    assert!(tick.ok, "{lines:?}");
    let d = |name: &str| lines[&at(name)].clone();
    for (name, task) in [("t1", 1), ("t1_list.json", 1), ("t4ci-run", 4)] {
        assert_eq!(d(name).0, json!(task), "{name}");
        assert_eq!(d(name).1, "deleted", "{name}: {:?}", d(name));
        assert!(!at(name).exists(), "{name}");
    }
    assert!(
        d("t4ci-run").2.contains("blocked, idle"),
        "{:?}",
        d("t4ci-run")
    );
    // Ages are about 60s; a slow runner adds a second or two.
    let retained = [
        ("task2-ci", "s ago, retention 172800s"),
        ("task-3-run", "task status is \"in_progress\""),
        ("5-build", "s ago, idle 3600s"),
        ("t6", "task has a live run"),
        ("t7", "in use by a process"),
        ("t8", "below the floor of 2097152"),
    ];
    for (name, reason) in retained {
        let (_, decision, why) = d(name);
        assert_eq!(decision, "retain", "{name}");
        assert!(
            why.contains(reason) || why.starts_with(reason),
            "{name}: {why}"
        );
        assert!(at(name).exists(), "{name}");
    }
    for name in ["2026-11-12-notes", "t07", "tsx-1000"] {
        assert!(!lines.contains_key(&at(name)), "{name} maps to no task");
        assert!(at(name).exists(), "{name}");
    }
}

#[test]
fn stale_scratch_goes_only_under_pressure() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let scratch = tmp.join("scratch");
    for name in [
        "old",
        "fresh",
        "shared-read",
        "shared-old",
        "held",
        "listening",
    ] {
        fs::create_dir_all(scratch.join(name).join("sub")).unwrap();
        fs::write(scratch.join(name).join("sub/f"), "x").unwrap();
    }
    fs::write(scratch.join("old-file.log"), "x").unwrap();
    let listener = std::os::unix::net::UnixListener::bind(scratch.join("listening/sock")).unwrap();
    for name in [
        "old",
        "shared-read",
        "shared-old",
        "held",
        "listening",
        "old-file.log",
    ] {
        age_tree(&scratch.join(name));
    }
    // A shared cache read recently (atime) counts as used.
    let out = Command::new("touch")
        .args(["-a"])
        .arg(scratch.join("shared-read/sub/f"))
        .output()
        .unwrap();
    assert!(out.status.success());
    let mut holder = Command::new("sleep")
        .arg("30")
        .current_dir(scratch.join("held/sub"))
        .spawn()
        .unwrap();
    let url = serve(HashMap::new(), 200).url;
    let at = |name: &str| scratch.join(name);
    let stop = AtomicBool::new(false);

    // Calm: the node only counts stale directories.
    let cfg = tmp_config(&tmp, &scratch, &calm(&tmp));
    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &stop);
    assert!(
        kind_lines(&tick.lines, "tmp_stale").is_empty(),
        "{:?}",
        tick.lines
    );
    let count = tick
        .lines
        .iter()
        .find(|l| l["event"] == "tmp_stale")
        .unwrap();
    assert_eq!(count["stale_dirs"], 4, "{count}");
    // A one-off dry run lists them.
    let tick = keeper(&cfg, &url, false, &tmp).one_off().tick(None, &stop);
    let calm_lines = kind_lines(&tick.lines, "tmp_stale");
    let (_, decision, reason) = &calm_lines[&at("old")];
    assert_eq!(decision, "retain");
    assert!(
        reason.starts_with("not under pressure; would go: scratch unused"),
        "{reason}"
    );
    assert!(at("old").exists());

    let cfg = tmp_config(&tmp, &scratch, &always_pressure(&tmp));
    let dry = keeper(&cfg, &url, false, &tmp).tick(None, &stop);
    assert_eq!(
        kind_lines(&dry.lines, "tmp_stale")[&at("old")].1,
        "would_delete"
    );
    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &stop);
    holder.kill().unwrap();
    holder.wait().unwrap();
    drop(listener);
    let lines = kind_lines(&tick.lines, "tmp_stale");
    assert!(tick.ok, "{lines:?}");
    for name in ["old", "shared-old"] {
        assert_eq!(
            lines[&at(name)].1,
            "deleted",
            "{name}: {:?}",
            lines[&at(name)]
        );
        assert!(!at(name).exists(), "{name}");
    }
    assert!(lines[&at("shared-old")]
        .2
        .starts_with("shared cache unused"));
    for (name, reason) in [
        ("held", "in use by a process"),
        ("listening", "sock is in use"),
    ] {
        let (_, decision, why) = &lines[&at(name)];
        assert_eq!(decision, "retain", "{name}");
        assert!(why.contains(reason), "{name}: {why}");
        assert!(at(name).exists(), "{name}");
    }
    for name in ["fresh", "shared-read"] {
        assert!(!lines.contains_key(&at(name)), "{name} is in use: no line");
        assert!(at(name).exists(), "{name}");
    }
    assert!(
        at("old-file.log").exists(),
        "only directories are stale scratch"
    );
}

/// Rule C: build output in the worktree of an idle task.
#[test]
fn idle_worktrees_lose_ignored_build_output_only() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    let root = workspace.join(".runs");
    repo(&main);
    let folder = |id: u64| root.join(format!("task-{id}"));
    let wt = |id: u64| folder(id).join("repos/proj");
    for id in [1, 2, 3, 4] {
        run_folder(&folder(id), &[(&main, "proj")]);
        // Ignored build output at depth, one not ignored, one tracked.
        write_mib(&wt(id).join("web/node_modules/pkg/index.js"), 1);
        fs::create_dir_all(wt(id).join("target/debug")).unwrap();
        fs::write(wt(id).join("target/debug/bin"), "x").unwrap();
        fs::create_dir_all(wt(id).join("docs/out")).unwrap();
        fs::write(wt(id).join("docs/out/page.md"), "tracked").unwrap();
        git(&wt(id), &["add", "docs/out/page.md"]);
        git(&wt(id), &["commit", "-q", "-m", "docs"]);
        // A dependency checkout under the ignored `_repo/` with its own rules.
        let dep = wt(id).join("_repo/dep");
        repo(&dep);
        fs::write(dep.join(".gitignore"), "/target/\n").unwrap();
        fs::create_dir_all(dep.join("target/release/.fingerprint")).unwrap();
        fs::write(dep.join("target/release/.fingerprint/x"), "x").unwrap();
        // Go-style read-only module cache inside the output.
        fs::set_permissions(
            dep.join("target/release"),
            fs::Permissions::from_mode(0o555),
        )
        .unwrap();
    }
    // 1 blocked idle (unpushed commit keeps the worktree), 2 escalated just now,
    // 3 in progress, 4 done long ago with a live run.
    let mut routes = HashMap::new();
    held_task(
        &mut routes,
        1,
        "blocked",
        "blocked",
        &ago(Duration::hours(2)),
    );
    held_task(
        &mut routes,
        2,
        "escalated",
        "escalated",
        &ago(Duration::minutes(5)),
    );
    held_task(&mut routes, 3, "in_progress", "in_progress", OLD);
    held_task(&mut routes, 4, "done", "done", OLD);
    live_run(&mut routes, 4);
    let url = serve(routes, 200).url;
    let cfg = config(
        &workspace,
        "[housekeeping.build_output]\nnames = [\"target\", \"node_modules\", \"out\"]\n",
    );

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    let dry = kind_lines(&tick.lines, "build_output");
    assert!(tick.ok, "{dry:?}");
    assert_eq!(dry[&wt(1).join("web/node_modules")].1, "would_delete");
    assert!(wt(1).join("web/node_modules").exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    let lines = kind_lines(&tick.lines, "build_output");
    assert!(tick.ok, "{lines:?}");
    for rel in ["web/node_modules", "_repo/dep/target"] {
        let (task, decision, reason) = &lines[&wt(1).join(rel)];
        assert_eq!(
            (task, decision.as_str()),
            (&json!(1), "deleted"),
            "{rel}: {reason}"
        );
        assert!(reason.starts_with("blocked, idle"), "{reason}");
        assert!(!wt(1).join(rel).exists(), "{rel}");
    }
    let (_, decision, reason) = &lines[&wt(1).join("target")];
    assert_eq!(
        (decision.as_str(), reason.as_str()),
        ("retain", "not ignored by git")
    );
    let (_, decision, reason) = &lines[&wt(1).join("docs/out")];
    assert_eq!(decision, "retain");
    assert!(
        reason.contains("not ignored by git") || reason.contains("tracks"),
        "{reason}"
    );
    assert!(wt(1).join("docs/out/page.md").exists());
    assert!(wt(1).join("tracked.txt").exists());
    assert!(wt(1).join("_repo/dep/tracked.txt").exists());
    assert!(wt(1).join("target/debug/bin").exists());
    // The worktree itself stays: the task is not done.
    assert!(folder_lines(&tick.lines)[&folder(1)].0 == "retain");
    // Not idle long enough, or in progress: silent and untouched.
    for id in [2, 3] {
        assert!(
            !lines.keys().any(|p| p.starts_with(wt(id))),
            "task {id}: {lines:?}"
        );
        assert!(wt(id).join("web/node_modules").exists(), "task {id}");
    }
    let (_, decision, reason) = &lines[&wt(4).join("web/node_modules")];
    assert_eq!(
        (decision.as_str(), reason.as_str()),
        ("retain", "task has a live run")
    );
    assert!(wt(4).join("web/node_modules").exists());
}

/// Rule C covers every task not in progress, idle since its last run: a
/// ready or waiting pending task loses its build output after `idle`, while
/// in-progress tasks and recent runs keep theirs, and source, uncommitted
/// changes and non-cache directories stay.
#[test]
fn idle_pending_tasks_lose_build_output_after_their_last_run() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    fs::write(src.join(".gitignore"), "/target/\n/scratch/\n").unwrap();
    git(&src, &["add", ".gitignore"]);
    git(&src, &["commit", "-q", "-m", "ignore"]);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    let wt = |id: u64| folder(id).join("repos/src");
    for id in [60, 61, 62, 63, 64] {
        run_folder(&folder(id), &[(&src, "src")]);
        write_mib(&wt(id).join("target/debug/axe"), 1);
        // Uncommitted work and ignored non-cache files.
        fs::write(wt(id).join("tracked.txt"), "edited").unwrap();
        fs::write(wt(id).join("new.rs"), "fn main() {}").unwrap();
        fs::create_dir_all(wt(id).join("scratch")).unwrap();
        fs::write(wt(id).join("scratch/notes"), "keep").unwrap();
    }
    let runs_at = |routes: &mut HashMap<String, Value>, id: u64, end: &str| {
        routes.insert(
            format!("/api/tasks/{id}/events"),
            json!([
                {"at": OLD, "kind": "created", "to_value": null},
                {"at": OLD, "kind": "run_start", "to_value": null},
                {"at": end, "kind": "run_end", "to_value": null},
            ]),
        );
    };
    // 60 ready, last run 2h ago (updated just now); 61 waiting, last run 2h
    // ago; 62 ready, last run 10 minutes ago; 63 in progress, last run long
    // ago; 64 escalated, last run 2h ago.
    let mut routes = HashMap::new();
    let (two_h, just) = (ago(Duration::hours(2)), ago(Duration::minutes(1)));
    held_task(&mut routes, 60, "pending", "pending", &just);
    runs_at(&mut routes, 60, &two_h);
    held_task(&mut routes, 61, "pending", "blocked", &two_h);
    runs_at(&mut routes, 61, &two_h);
    held_task(&mut routes, 62, "pending", "pending", OLD);
    runs_at(&mut routes, 62, &ago(Duration::minutes(10)));
    held_task(&mut routes, 63, "in_progress", "in_progress", OLD);
    runs_at(&mut routes, 63, OLD);
    held_task(&mut routes, 64, "escalated", "escalated", &just);
    runs_at(&mut routes, 64, &two_h);
    let url = serve(routes, 200).url;
    let cfg = config(
        &workspace,
        &format!("{}[housekeeping.build_output]\nidle = \"1h\"\n", calm(&tmp)),
    );

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let lines = kind_lines(&tick.lines, "build_output");
    for (id, status) in [(60, "pending"), (61, "blocked"), (64, "escalated")] {
        let (task, decision, why) = &lines[&wt(id).join("target")];
        assert_eq!((task, decision.as_str()), (&json!(id), "deleted"), "{why}");
        assert!(why.starts_with(&format!("{status}, idle")), "{why}");
        assert!(
            why.contains("since last run") && why.contains(" bytes"),
            "{why}"
        );
        assert!(!wt(id).join("target").exists());
    }
    for id in [60, 61, 62, 63, 64] {
        let w = wt(id);
        assert_eq!(fs::read_to_string(w.join("tracked.txt")).unwrap(), "edited");
        assert!(w.join("new.rs").exists() && w.join("scratch/notes").exists());
        assert!(!lines.contains_key(&w.join("scratch")), "{lines:?}");
    }
    // A recent run or a run in progress: kept and not reported.
    for id in [62, 63] {
        assert!(wt(id).join("target/debug/axe").exists(), "task {id}");
        assert!(!lines.keys().any(|p| p.starts_with(wt(id))), "{lines:?}");
    }
}

/// Rule D: cache-root entries no task path claims.
#[test]
fn orphan_caches_go_once_unused() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let caches = tmp.join("cache");
    for name in ["legacy-target", "fresh-target", "task-1-target"] {
        fs::create_dir_all(caches.join(name).join("debug")).unwrap();
        fs::write(caches.join(name).join("debug/x"), "x").unwrap();
    }
    fs::set_permissions(
        caches.join("legacy-target/debug"),
        fs::Permissions::from_mode(0o555),
    )
    .unwrap();
    age_tree(&caches.join("legacy-target"));
    age_tree(&caches.join("task-1-target"));
    let mut routes = HashMap::new();
    held_task(&mut routes, 1, "in_progress", "in_progress", OLD);
    let url = serve(routes, 200).url;
    let cfg = config(
        &tmp.join("missing-workspace"),
        &format!(
            "task_paths = [{:?}]\n[housekeeping.orphan_caches]\nroots = [{:?}]\nunused = \"7d\"\n",
            caches.join("task-{id}-target").to_str().unwrap(),
            caches.to_str().unwrap()
        ),
    );
    let at = |name: &str| caches.join(name);

    let dry = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    assert_eq!(
        kind_lines(&dry.lines, "orphan_cache")[&at("legacy-target")].1,
        "would_delete"
    );

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    let lines = kind_lines(&tick.lines, "orphan_cache");
    assert!(tick.ok, "{lines:?}");
    let (task, decision, reason) = &lines[&at("legacy-target")];
    assert_eq!(
        (task, decision.as_str()),
        (&Value::Null, "deleted"),
        "{reason}"
    );
    assert!(!at("legacy-target").exists());
    let (_, decision, reason) = &lines[&at("fresh-target")];
    assert_eq!(decision, "retain");
    assert!(reason.contains("unused 604800s"), "{reason}");
    assert!(
        !lines.contains_key(&at("task-1-target")),
        "a task path, not an orphan"
    );
    assert_eq!(
        kind_lines(&tick.lines, "cache")[&at("task-1-target")].1,
        "retain"
    );
    assert!(at("task-1-target").exists() && at("fresh-target").exists());
}

/// A run folder as `run_workspace.rs` lays it out: generated files and one
/// worktree of each of `repos` (owner, name) under `repos/<name>`.
fn run_folder(dir: &Path, repos: &[(&Path, &str)]) {
    fs::create_dir_all(dir.join("docs")).unwrap();
    fs::create_dir_all(dir.join("skills")).unwrap();
    fs::write(dir.join("AGENTS.md"), "x").unwrap();
    fs::write(dir.join("docs/index.md"), "x").unwrap();
    for agent in [".agents", ".claude"] {
        fs::create_dir_all(dir.join(agent)).unwrap();
        std::os::unix::fs::symlink("../skills", dir.join(agent).join("skills")).unwrap();
    }
    let name = dir.file_name().unwrap().to_str().unwrap();
    for (owner, repo) in repos {
        add_worktree(
            owner,
            &dir.join("repos").join(repo),
            &format!("{name}--work"),
        );
        std::os::unix::fs::symlink(
            format!("../repos/{repo}/.agents/skills/s"),
            dir.join("skills").join(repo),
        )
        .unwrap();
    }
}

#[test]
fn done_task_run_folders_go_after_retention() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    let lib = workspace.join("lib");
    repo(&src);
    repo(&lib);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));

    // task-20: done long ago, two repo worktrees -> removed and deregistered.
    run_folder(&folder(20), &[(&src, "src"), (&lib, "lib")]);
    // task-21: done long ago, no repos, a delivered sealed form -> removed.
    run_folder(&folder(21), &[]);
    axe::sealed::write_private_file(&folder(21).join(".secrets/.env.json"), b"{}").unwrap();
    // Kept: waiting (pending), stored blocked, escalated, in progress with a
    // live run, done too recently, done but a live run, an extra file, a dirty
    // repo worktree, an unpushed commit.
    for id in 22..=30 {
        run_folder(&folder(id), &[(&src, "src")]);
    }
    fs::write(folder(28).join("notes.md"), "mine").unwrap();
    fs::write(folder(29).join("repos/src/tracked.txt"), "changed").unwrap();
    git(
        &folder(30).join("repos/src"),
        &["commit", "-q", "--allow-empty", "-m", "local"],
    );
    // Bot run folder of a done-looking id, and an unrelated name.
    run_folder(&runs.join("bot-task-20"), &[(&src, "src")]);
    fs::create_dir_all(runs.join("scratch")).unwrap();

    let mut routes = HashMap::new();
    for id in [20, 21, 28, 29, 30] {
        task(&mut routes, id, "done", OLD);
    }
    held_task(&mut routes, 22, "pending", "blocked", OLD);
    held_task(&mut routes, 23, "blocked", "blocked", OLD);
    held_task(&mut routes, 24, "escalated", "escalated", OLD);
    task(&mut routes, 25, "in_progress", OLD);
    live_run(&mut routes, 25);
    task(&mut routes, 26, "done", &ago(Duration::minutes(5)));
    task(&mut routes, 27, "done", OLD);
    routes.insert(
        "/api/tasks/27/events".into(),
        json!([
            {"at": OLD, "kind": "state", "to_value": "done"},
            {"at": OLD, "kind": "run_start", "to_value": null},
        ]),
    );
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");

    let retained = |lines: &HashMap<PathBuf, (Value, String, String)>| {
        for (id, reason) in [
            (22, "task state is \"pending\""),
            (23, "task state is \"blocked\""),
            (24, "task state is \"escalated\""),
            (25, "task state is \"in_progress\""),
            (26, RETENTION),
            (27, "live run"),
            (28, "notes.md is not generated by axe"),
            (29, "repos/src has 1 modified"),
            (30, "repos/src has 1 commits on no remote branch"),
        ] {
            let (task, decision, why) = &lines[&folder(id)];
            assert_eq!(task, &json!(id));
            assert_eq!(decision, "retain", "task-{id}: {why}");
            assert!(why.contains(reason), "task-{id}: {why}");
            assert!(folder(id).join("repos/src/.git").exists() || id == 22);
        }
        assert!(!lines
            .keys()
            .any(|p| p.starts_with(runs.join("bot-task-20"))));
        assert!(!lines.contains_key(&runs.join("scratch")));
        assert_eq!(lines.len(), 11);
    };

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok);
    let lines = kind_lines(&tick.lines, "run_folder");
    assert_eq!(
        lines[&folder(20)].1,
        "would_delete",
        "{:?}",
        lines[&folder(20)]
    );
    assert_eq!(lines[&folder(21)].1, "would_delete");
    retained(&lines);
    assert!(folder(20).exists() && folder(21).exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let lines = kind_lines(&tick.lines, "run_folder");
    assert_eq!(lines[&folder(20)].1, "deleted", "{:?}", lines[&folder(20)]);
    assert!(lines[&folder(20)].2.contains("repos/lib removed"));
    assert_eq!(lines[&folder(21)].1, "deleted", "{:?}", lines[&folder(21)]);
    retained(&lines);
    assert!(!folder(20).exists() && !folder(21).exists());
    // Deregistered in each source repo; branches stay.
    let src_list = git(&src, &["worktree", "list"]);
    assert!(!src_list.contains("/task-20/"), "{src_list}");
    assert!(!git(&lib, &["worktree", "list"]).contains("/task-20/"));
    assert!(src_list.contains("/task-22/"), "{src_list}");
    assert!(git(&src, &["branch", "--list", "task-20--work"]).contains("task-20--work"));
    assert!(runs.join("bot-task-20/repos/src/.git").exists());
    assert!(src_list.contains("bot-task-20/"));
    assert!(runs.join("scratch").is_dir());
}

/// A clone of a fresh bare remote (so `origin/HEAD` is set) and the work
/// tree that pushes to that remote: `(remote, clone, pusher)`.
fn remote_clone(base: &Path, name: &str) -> (PathBuf, PathBuf, PathBuf) {
    let remote = base.join(format!("{name}.git"));
    let pusher = base.join(format!("{name}-pusher"));
    let clone = base.join("workspace").join(name);
    git(
        base,
        &[
            "init",
            "-q",
            "--bare",
            "-b",
            "main",
            remote.to_str().unwrap(),
        ],
    );
    git(
        base,
        &[
            "clone",
            "-q",
            remote.to_str().unwrap(),
            pusher.to_str().unwrap(),
        ],
    );
    git(&pusher, &["checkout", "-q", "-b", "main"]);
    fs::write(pusher.join("a.txt"), "1\n2\n3\n").unwrap();
    fs::write(pusher.join("b.txt"), "x\n").unwrap();
    git(&pusher, &["add", "."]);
    git(&pusher, &["commit", "-q", "-m", "init"]);
    git(&pusher, &["push", "-q", "origin", "main"]);
    git(
        base,
        &[
            "clone",
            "-q",
            remote.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    (remote, clone, pusher)
}

/// A squash-merged task branch whose remote branch is gone leaves its run
/// folder; work that is not on the remote default branch keeps it.
#[test]
fn run_folders_with_merged_commits_go() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let (_, src, pusher) = remote_clone(&tmp, "src");
    let (gone, other, _) = remote_clone(&tmp, "other");
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    for id in (40..=44).chain([46]) {
        run_folder(&folder(id), &[(&src, "src")]);
    }
    run_folder(&folder(45), &[(&other, "other")]);
    let commit = |id: u64, file: &str, text: &str| {
        let wt = folder(id).join("repos/src");
        fs::write(wt.join(file), text).unwrap();
        git(&wt, &["commit", "-q", "-am", "work"]);
    };
    // task-40: two commits, pushed to a task branch, squash-merged into main
    // (followed by an unrelated commit), task branch deleted; attachments
    // in .inbox.
    commit(40, "a.txt", "1\nTWO\n3\n");
    commit(40, "a.txt", "1\nTWO\n3\n4\n");
    let wt = folder(40).join("repos/src");
    git(&wt, &["push", "-q", "origin", "HEAD:refs/heads/task-40"]);
    fs::write(pusher.join("a.txt"), "1\nTWO\n3\n4\n").unwrap();
    git(&pusher, &["commit", "-q", "-am", "task 40 (squashed)"]);
    fs::write(pusher.join("b.txt"), "y\n").unwrap();
    git(&pusher, &["commit", "-q", "-am", "later"]);
    // task-46: squash-merged, then main rewrote the same line.
    commit(46, "b.txt", "z\n");
    fs::write(pusher.join("b.txt"), "z\n").unwrap();
    git(&pusher, &["commit", "-q", "-am", "task 46 (squashed)"]);
    fs::write(pusher.join("b.txt"), "zz\n").unwrap();
    git(&pusher, &["commit", "-q", "-am", "rewrite"]);
    git(&pusher, &["push", "-q", "origin", "main", ":task-40"]);
    let squash46 = git(&pusher, &["rev-parse", "HEAD~1"]);
    // As if the task branch were deleted on merge and pruned here; the clone's
    // origin/main is still the old one until housekeeping fetches.
    git(&src, &["update-ref", "-d", "refs/remotes/origin/task-40"]);
    fs::create_dir_all(folder(40).join(".inbox")).unwrap();
    fs::write(folder(40).join(".inbox/7-photo.jpg"), "x").unwrap();
    // task-41: a commit never merged anywhere.
    commit(41, "b.txt", "mine\n");
    // task-42: the same squash-merged change, then a further commit on top.
    commit(42, "a.txt", "1\nTWO\n3\n4\n");
    commit(42, "a.txt", "1\nTWO\n3\n4\n5\n");
    // task-43: merged content, but a dirty tree.
    commit(43, "a.txt", "1\nTWO\n3\n4\n");
    fs::write(folder(43).join("repos/src/b.txt"), "dirty\n").unwrap();
    // task-44: merged content, plus a scratch dir axe does not make.
    commit(44, "a.txt", "1\nTWO\n3\n4\n");
    fs::create_dir_all(folder(44).join("scratch")).unwrap();
    // task-45: a commit, and the remote cannot be fetched.
    let wt = folder(45).join("repos/other");
    fs::write(wt.join("a.txt"), "gone\n").unwrap();
    git(&wt, &["commit", "-q", "-am", "work"]);
    fs::rename(&gone, tmp.join("moved.git")).unwrap();

    let mut routes = HashMap::new();
    for id in 40..=46 {
        task(&mut routes, id, "done", OLD);
    }
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");
    let check = |lines: &HashMap<PathBuf, (Value, String, String)>, gone: &str| {
        let (_, decision, why) = &lines[&folder(40)];
        assert_eq!(decision, gone, "{why}");
        assert!(
            why.contains("repos/src: 2 unpushed commits, content on origin/main")
                && !why.contains("origin/main at"),
            "{why}"
        );
        let (_, decision, why) = &lines[&folder(46)];
        assert_eq!(decision, gone, "{why}");
        let squashed = format!(
            "repos/src: 1 unpushed commits, content on origin/main at {}",
            &squash46[..12]
        );
        assert!(why.contains(&squashed), "{why}");
        for (id, reason) in [
            (
                41,
                "repos/src has 1 commits on no remote branch (not merged into origin/main)",
            ),
            (
                42,
                "repos/src has 2 commits on no remote branch (not merged into origin/main)",
            ),
            (43, "repos/src has 1 modified"),
            (44, "scratch is not generated by axe"),
            (
                45,
                "repos/other has 1 commits on no remote branch (fetch failed)",
            ),
        ] {
            let (_, decision, why) = &lines[&folder(id)];
            assert_eq!(decision, "retain", "task-{id}: {why}");
            assert!(why.contains(reason), "task-{id}: {why}");
        }
    };

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok);
    check(&kind_lines(&tick.lines, "run_folder"), "would_delete");
    assert!(folder(40).exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    check(&kind_lines(&tick.lines, "run_folder"), "deleted");
    assert!(!folder(40).exists() && !folder(46).exists());
    for id in 41..=45 {
        assert!(folder(id).is_dir(), "task-{id}");
    }
    // The task branch, and so its commits, stay in the clone.
    assert!(git(&src, &["branch", "--list", "task-40--work"]).contains("task-40--work"));
}

/// Rule C reaches the repo worktrees of run folders housekeeping retains.
#[test]
fn retained_run_folders_lose_ignored_build_output() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    for id in [40, 41, 42] {
        run_folder(&folder(id), &[(&src, "src")]);
        write_mib(
            &folder(id).join("repos/src/web/node_modules/pkg/index.js"),
            1,
        );
    }
    // 40 blocked and idle, 41 done but kept by its own file, 42 in progress.
    fs::write(folder(41).join("notes.md"), "mine").unwrap();
    let mut routes = HashMap::new();
    held_task(
        &mut routes,
        40,
        "blocked",
        "blocked",
        &ago(Duration::hours(2)),
    );
    held_task(&mut routes, 41, "done", "done", OLD);
    held_task(&mut routes, 42, "in_progress", "in_progress", OLD);
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "[housekeeping.build_output]\n");
    let nm = |id: u64| folder(id).join("repos/src/web/node_modules");

    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    let dry = kind_lines(&tick.lines, "build_output");
    assert!(tick.ok, "{dry:?}");
    assert_eq!(dry[&nm(40)].1, "would_delete", "{dry:?}");
    assert!(nm(40).exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let lines = kind_lines(&tick.lines, "build_output");
    for (id, reason) in [(40, "blocked, idle"), (41, "done, idle")] {
        let (task, decision, why) = &lines[&nm(id)];
        assert_eq!((task, decision.as_str()), (&json!(id), "deleted"), "{why}");
        assert!(why.starts_with(reason), "{why}");
        assert!(!nm(id).exists());
        assert!(folder(id).join("repos/src/tracked.txt").exists());
    }
    assert!(folder(41).join("notes.md").exists());
    let runs_lines = kind_lines(&tick.lines, "run_folder");
    assert_eq!(runs_lines[&folder(41)].1, "retain");
    assert!(
        !lines.keys().any(|p| p.starts_with(folder(42))),
        "{lines:?}"
    );
    assert!(nm(42).exists());
}

/// A just-done task's run folder loses its build output on the next tick,
/// even between hourly sweeps, while its unpushed commit and source stay.
#[test]
fn done_run_folder_loses_build_output_at_once() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    for id in [50, 51, 52] {
        run_folder(&folder(id), &[(&src, "src")]);
        let wt = folder(id).join("repos/src");
        // Unpushed work: a commit on no remote branch keeps the folder.
        fs::write(wt.join(".gitignore"), "/target/\n").unwrap();
        git(&wt, &["add", ".gitignore"]);
        git(&wt, &["commit", "-q", "-m", "unpushed"]);
        write_mib(&wt.join("target/debug/axe"), 1);
        write_mib(&wt.join("web/node_modules/pkg/index.js"), 1);
    }
    // 50 done a minute ago, 51 done but its run still live, 52 escalated just now.
    let mut routes = HashMap::new();
    let just = ago(Duration::minutes(1));
    held_task(&mut routes, 50, "done", "done", &just);
    held_task(&mut routes, 51, "done", "done", &just);
    live_run(&mut routes, 51);
    held_task(&mut routes, 52, "escalated", "escalated", &just);
    let url = serve(routes, 200).url;
    let cfg = config(
        &workspace,
        &format!("{}[housekeeping.build_output]\n", calm(&tmp)),
    );
    let mut k = keeper(&cfg, &url, true, &tmp);
    let stop = AtomicBool::new(false);
    let caches = |id: u64| {
        let wt = folder(id).join("repos/src");
        [wt.join("target"), wt.join("web/node_modules")]
    };

    // The first tick is the full sweep: the folder stays (unpushed commit).
    let tick = k.tick(None, &stop);
    assert!(tick.ok, "{:?}", tick.lines);
    let runs_lines = kind_lines(&tick.lines, "run_folder");
    assert_eq!(runs_lines[&folder(50)].1, "retain");
    for dir in caches(50) {
        assert!(!dir.exists(), "{}", dir.display());
    }
    // Fresh output between sweeps goes on the next tick, which is no full sweep.
    write_mib(&folder(50).join("repos/src/target/debug/axe"), 1);
    write_mib(
        &folder(50).join("repos/src/web/node_modules/pkg/index.js"),
        1,
    );
    let tick = k.tick(None, &stop);
    assert!(tick.ok, "{:?}", tick.lines);
    assert!(kind_lines(&tick.lines, "run_folder").is_empty());
    let lines = kind_lines(&tick.lines, "build_output");
    for dir in caches(50) {
        let (task, decision, why) = &lines[&dir];
        assert_eq!((task, decision.as_str()), (&json!(50), "deleted"), "{why}");
        assert!(why.starts_with("done, idle"), "{why}");
        assert!(!dir.exists(), "{}", dir.display());
    }
    // Source and the unpushed commit stay.
    let wt = folder(50).join("repos/src");
    assert!(wt.join("tracked.txt").exists() && wt.join(".gitignore").exists());
    assert_eq!(git(&wt, &["log", "-1", "--format=%s"]).trim(), "unpushed");
    // A live run and a fresh hold keep theirs; neither is reported between sweeps.
    for id in [51, 52] {
        for dir in caches(id) {
            assert!(dir.exists(), "{}", dir.display());
            assert!(!lines.contains_key(&dir), "{lines:?}");
        }
    }
}

/// Writes a cargo-style `CACHEDIR.TAG` (`ok`) or a look-alike with a wrong
/// signature into `dir`.
fn cache_tag(dir: &Path, ok: bool) {
    fs::create_dir_all(dir).unwrap();
    let sig = if ok {
        "8a477f597d28d172789f06886806bc55"
    } else {
        "00000000000000000000000000000000"
    };
    fs::write(
        dir.join("CACHEDIR.TAG"),
        format!("Signature: {sig}\n# This file is a cache directory tag created by cargo.\n"),
    )
    .unwrap();
}

/// Build output anywhere in a run folder goes once the task is done or has
/// waited past `idle`: a cache-tagged target dir of any name at the folder's
/// root (task 1975's `target-p2`) as well as git-ignored output in its repo
/// worktrees. Source, git state and uncommitted changes stay, and so does
/// anything outside git that is not cache-tagged.
#[test]
fn run_folder_build_output_goes_anywhere_in_the_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    let ids = [60, 61, 62, 63];
    for id in ids {
        let f = folder(id);
        run_folder(&f, &[(&src, "src")]);
        let wt = f.join("repos/src");
        // Uncommitted work: a modified tracked file and an untracked one.
        fs::write(wt.join("tracked.txt"), "edited").unwrap();
        fs::write(wt.join("new.rs"), "fn main() {}").unwrap();
        // A CARGO_TARGET_DIR outside the worktree, at the folder's root.
        cache_tag(&f.join("target-p2"), true);
        write_mib(&f.join("target-p2/debug/axe"), 1);
        // Git-ignored output inside the worktree.
        write_mib(&wt.join("web/node_modules/pkg/index.js"), 1);
        // Kept: a cache-tagged dir git does not ignore, a name-only match
        // outside git, a wrong signature, and generated files.
        cache_tag(&wt.join("target-x"), true);
        write_mib(&f.join("scratch/node_modules/a.js"), 1);
        cache_tag(&f.join("fake"), false);
        cache_tag(&f.join("skills/s/target"), true);
    }
    let mut routes = HashMap::new();
    held_task(&mut routes, 60, "done", "done", &ago(Duration::minutes(1)));
    let waited = |routes: &mut HashMap<String, Value>, id: u64, last: Duration| {
        held_task(routes, id, "pending", "blocked", OLD);
        routes.insert(
            format!("/api/tasks/{id}/events"),
            json!([
                {"at": OLD, "kind": "run_start", "to_value": null},
                {"at": ago(last), "kind": "run_end", "to_value": null},
            ]),
        );
    };
    // 61 has waited 2h since its last run, 62 only 10 minutes; 63 is running.
    waited(&mut routes, 61, Duration::hours(2));
    waited(&mut routes, 62, Duration::minutes(10));
    held_task(&mut routes, 63, "in_progress", "in_progress", OLD);
    let url = serve(routes, 200).url;
    let cfg = config(
        &workspace,
        &format!("{}[housekeeping.build_output]\nidle = \"1h\"\n", calm(&tmp)),
    );
    let status = |id: u64| git(&folder(id).join("repos/src"), &["status", "--porcelain"]);
    let head = |id: u64| git(&folder(id).join("repos/src"), &["rev-parse", "HEAD"]);
    let before: Vec<_> = ids.iter().map(|&id| (status(id), head(id))).collect();
    let gone = |id: u64| {
        [
            folder(id).join("target-p2"),
            folder(id).join("repos/src/web/node_modules"),
        ]
    };
    let kept = |id: u64| {
        [
            folder(id).join("repos/src/target-x"),
            folder(id).join("scratch/node_modules"),
            folder(id).join("fake"),
            folder(id).join("skills/s/target"),
        ]
    };

    // Dry run: decisions only.
    let tick = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    let dry = kind_lines(&tick.lines, "build_output");
    assert!(tick.ok, "{dry:?}");
    assert_eq!(dry[&folder(60).join("target-p2")].1, "would_delete");
    assert!(folder(60).join("target-p2").exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let lines = kind_lines(&tick.lines, "build_output");
    for (id, reason) in [(60, "done, idle"), (61, "blocked, idle")] {
        let [root, nm] = gone(id);
        let (task, decision, why) = &lines[&root];
        assert_eq!((task, decision.as_str()), (&json!(id), "deleted"), "{why}");
        assert!(why.starts_with(reason), "{why}");
        assert!(why.contains("cache-tagged outside git"), "{why}");
        let (_, decision, why) = &lines[&nm];
        assert_eq!(decision, "deleted", "{why}");
        assert!(why.contains("git-ignored"), "{why}");
        for dir in gone(id) {
            assert!(!dir.exists(), "{}", dir.display());
        }
        let [tagged, loose, fake, generated] = kept(id);
        assert!(lines[&tagged].2.contains("not ignored by git"), "{lines:?}");
        assert!(
            lines[&loose].2.contains("outside git and not cache-tagged"),
            "{lines:?}"
        );
        assert!(!lines.contains_key(&fake), "{lines:?}");
        assert!(!lines.contains_key(&generated), "{lines:?}");
    }
    // A short wait and a live task keep everything, unreported.
    for id in [62, 63] {
        for dir in gone(id) {
            assert!(dir.exists(), "{}", dir.display());
            assert!(!lines.contains_key(&dir), "{lines:?}");
        }
    }
    for (i, &id) in ids.iter().enumerate() {
        for dir in kept(id) {
            assert!(dir.exists(), "{}", dir.display());
        }
        let wt = folder(id).join("repos/src");
        assert_eq!(
            fs::read_to_string(wt.join("tracked.txt")).unwrap(),
            "edited"
        );
        assert!(wt.join("new.rs").exists());
        assert_eq!((status(id), head(id)), before[i], "task {id}");
    }
}

const DAY: u64 = 86400;

/// Writes `bytes` bytes to `path`, last modified `age` seconds ago.
fn aged(path: &Path, bytes: usize, age: u64) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, vec![b'x'; bytes]).unwrap();
    set_age(path, age);
}

fn set_age(path: &Path, age: u64) {
    let t = std::time::SystemTime::now() - std::time::Duration::from_secs(age);
    fs::File::open(path).unwrap().set_modified(t).unwrap();
}

/// Log retention decisions: file name -> decision.
fn retention_lines(lines: &[Value]) -> HashMap<String, String> {
    lines
        .iter()
        .filter(|v| matches!(v["kind"].as_str(), Some("log" | "session")))
        .map(|v| {
            let path = PathBuf::from(v["path"].as_str().unwrap());
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            (name, v["decision"].as_str().unwrap().to_string())
        })
        .collect()
}

fn retention_summary(lines: &[Value]) -> Value {
    lines
        .iter()
        .find(|v| v["event"] == "log_retention")
        .cloned()
        .expect("a log_retention line")
}

/// A Claude Code runtime on `login` in the test registry beside `workspace`.
fn claude_runtime(workspace: &Path, login: &Path) {
    let dir = workspace.with_file_name("axe-runtimes").join("claude-t");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("runtime.toml"),
        format!(
            "harness = \"claude-code\"\nagent = \"claude\"\nlogin_dir = {:?}\n",
            login.to_str().unwrap()
        ),
    )
    .unwrap();
}

#[test]
fn log_retention_prunes_old_logs_and_sessions_but_never_protected_ones() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    let login = tmp.join("claude-home");
    claude_runtime(&workspace, &login);
    let cfg = config(&workspace, "");
    let logs = cfg.log_dir();
    let old = 40 * DAY;
    // Run logs: a finished old run, one still running (journal), one a
    // process holds open, a recent one, a bot run and a service log.
    for f in ["1-1.log", "1-1.prompt.md", "1-1.times"] {
        aged(&logs.join(f), 10, old);
    }
    aged(&logs.join("2-1.log"), 10, old);
    aged(&logs.join("3-1.log"), 10, old);
    aged(&logs.join("4-1.log"), 10, DAY);
    aged(&logs.join("bots/ops/7.log"), 10, old);
    aged(&logs.join("bots/ops/system.md"), 10, old);
    aged(&logs.join("services/ops/probe.log"), 10, old);
    fs::create_dir_all(logs.join(".dispatcher")).unwrap();
    let journal = json!({"id": "n", "generation": "g", "pending": null,
        "logs": {"1": {"path": logs.join("1-1.log"), "finished": true},
                 "2": {"path": logs.join("2-1.log"), "finished": false}},
        "bot_logs": {"5": {"path": logs.join("bots/ops/7.log"), "finished": true}}});
    fs::write(logs.join(".dispatcher/journal.json"), journal.to_string()).unwrap();
    set_age(&logs.join(".dispatcher/journal.json"), old);
    let open = fs::File::open(logs.join("3-1.log")).unwrap();
    // Session transcripts: a done task's (known, not resumable), a waiting
    // task's (resumable), one no axe run had, and a project's memory.
    let (done, waiting, foreign) = (
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
    );
    let project = login.join("projects/-w-task");
    for id in [done, waiting, foreign] {
        aged(&project.join(format!("{id}.jsonl")), 10, old);
    }
    aged(&project.join(format!("{done}/subagents/a.jsonl")), 10, old);
    set_age(&project.join(format!("{done}/subagents")), old);
    set_age(&project.join(done), old);
    aged(&project.join("memory/MEMORY.md"), 10, old);
    let mut routes = HashMap::new();
    routes.insert(
        "/api/sessions".into(),
        json!({"resumable": [waiting], "known": [done, waiting]}),
    );
    let url = serve(routes, 200).url;

    let dry = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    assert!(dry.ok, "{:?}", dry.lines);
    let d = retention_lines(&dry.lines);
    assert_eq!(d["1-1.log"], "would_delete", "{d:?}");
    assert!(logs.join("1-1.log").exists());

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let d = retention_lines(&tick.lines);
    for name in ["1-1.log", "7.log", "probe.log"] {
        assert_eq!(d[name], "deleted", "{name}: {d:?}");
    }
    assert_eq!(d[&format!("{done}.jsonl")], "deleted", "{d:?}");
    for name in ["2-1.log", "3-1.log"] {
        assert_eq!(d[name], "retain", "{name}: {d:?}");
    }
    assert_eq!(d[&format!("{waiting}.jsonl")], "retain");
    assert_eq!(d[&format!("{foreign}.jsonl")], "retain");
    for gone in ["1-1.log", "1-1.prompt.md", "1-1.times", "bots/ops/7.log"] {
        assert!(!logs.join(gone).exists(), "{gone}");
    }
    assert!(!logs.join("services/ops/probe.log").exists());
    for kept in [
        "2-1.log",
        "3-1.log",
        "4-1.log",
        "bots/ops/system.md",
        ".dispatcher/journal.json",
    ] {
        assert!(logs.join(kept).exists(), "{kept}");
    }
    assert!(!project.join(format!("{done}.jsonl")).exists());
    assert!(!project.join(done).exists());
    assert!(project.join(format!("{waiting}.jsonl")).exists());
    assert!(project.join(format!("{foreign}.jsonl")).exists());
    assert!(project.join("memory/MEMORY.md").exists());
    let summary = retention_summary(&tick.lines);
    assert_eq!(summary["deleted"], 4, "{summary}");
    // Running, open, resumable and foreign: over the age, kept.
    assert_eq!(summary["kept_over_limit"], 4, "{summary}");
    assert_eq!(summary["max_age_seconds"], 30 * DAY);
    assert!(summary["freed_bytes"].as_u64().unwrap() > 0);
    drop(open);

    // The server's session list unavailable: transcripts stay, logs still go.
    aged(&project.join(format!("{done}.jsonl")), 10, old);
    aged(&logs.join("5-1.log"), 10, old);
    let dead = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let tick =
        keeper(&cfg, &format!("http://{dead}"), true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    assert!(!logs.join("5-1.log").exists());
    assert!(project.join(format!("{done}.jsonl")).exists());
    let summary = retention_summary(&tick.lines);
    assert!(summary["skipped"][0]
        .as_str()
        .unwrap()
        .starts_with("sessions:"));
}

#[test]
fn log_retention_size_limit_deletes_oldest_first() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    // Six 64 KiB logs, 6..1 days old; the oldest is still running.
    let probe = tmp.join("probe");
    aged(&probe, 64 << 10, 0);
    let each = {
        use std::os::unix::fs::MetadataExt;
        fs::metadata(&probe).unwrap().blocks() * 512
    };
    let cfg = config(
        &workspace,
        &format!(
            "[housekeeping.logs]\nmax_age = \"off\"\nmax_size = \"{}\"\n",
            3 * each
        ),
    );
    let logs = cfg.log_dir();
    for i in 1..=6u64 {
        aged(&logs.join(format!("{i}-1.log")), 64 << 10, (7 - i) * DAY);
    }
    fs::create_dir_all(logs.join(".dispatcher")).unwrap();
    let journal = json!({"id": "n", "generation": "g", "pending": null,
        "logs": {"1": {"path": logs.join("1-1.log"), "finished": false}}});
    fs::write(logs.join(".dispatcher/journal.json"), journal.to_string()).unwrap();
    let url = serve(HashMap::new(), 200).url;
    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    // The running 1-1 counts toward the total; 2-1..4-1 go to get under it.
    for i in 2..=4 {
        assert!(!logs.join(format!("{i}-1.log")).exists(), "{i}");
    }
    for i in [1, 5, 6] {
        assert!(logs.join(format!("{i}-1.log")).exists(), "{i}");
    }
    let summary = retention_summary(&tick.lines);
    assert_eq!(summary["deleted"], 3, "{summary}");
    assert_eq!(summary["kept_over_limit"], 1, "{summary}");
}

fn git_allow_file(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "protocol.file.allow=always",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

/// Builds a repo at `main` with a nested submodule (`vendor/sub` -> `inner`)
/// and a second submodule (`vendor/ignored`) configured with `ignore = all` in
/// `.gitmodules` so parent `git status` alone would hide changes inside it.
fn repo_with_submodules(base: &Path, main: &Path) {
    let inner = base.join("sub-inner");
    repo(&inner);
    let sub = base.join("sub-outer");
    repo(&sub);
    git_allow_file(
        &sub,
        &["submodule", "add", inner.to_str().unwrap(), "inner"],
    );
    git_allow_file(&sub, &["commit", "-q", "-m", "add inner submodule"]);
    git_allow_file(&sub, &["update-ref", "refs/remotes/origin/main", "HEAD"]);

    let ignored = base.join("sub-ignored");
    repo(&ignored);

    repo(main);
    git_allow_file(
        main,
        &["submodule", "add", sub.to_str().unwrap(), "vendor/sub"],
    );
    git_allow_file(
        main,
        &[
            "submodule",
            "add",
            ignored.to_str().unwrap(),
            "vendor/ignored",
        ],
    );
    git_allow_file(
        main,
        &[
            "config",
            "-f",
            ".gitmodules",
            "submodule.vendor/ignored.ignore",
            "all",
        ],
    );
    git_allow_file(main, &["add", ".gitmodules"]);
    git_allow_file(main, &["commit", "-q", "-m", "add submodules"]);
    git_allow_file(main, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

fn init_submodules(wt: &Path) {
    git_allow_file(wt, &["submodule", "update", "--init", "--recursive"]);
}

#[test]
fn submodule_worktrees_reclaimed_safely_and_idempotently() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("app");
    repo_with_submodules(&tmp.join("remotes"), &main);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));

    // 101: eligible done run folder with initialized nested submodules.
    run_folder(&folder(101), &[(&main, "app")]);
    init_submodules(&folder(101).join("repos/app"));

    // 103..106: active / ineligible tasks with initialized submodules.
    for id in 103..=111 {
        run_folder(&folder(id), &[(&main, "app")]);
        init_submodules(&folder(id).join("repos/app"));
    }

    // 107: modified file in submodule with ignore=all.
    fs::write(
        folder(107).join("repos/app/vendor/ignored/tracked.txt"),
        "dirty",
    )
    .unwrap();
    // 108: untracked file in submodule with ignore=all.
    fs::write(
        folder(108).join("repos/app/vendor/ignored/untracked.txt"),
        "new",
    )
    .unwrap();
    // 109: unpushed commit in submodule with ignore=all.
    let sub109 = folder(109).join("repos/app/vendor/ignored");
    fs::write(sub109.join("local.txt"), "commit").unwrap();
    git(&sub109, &["add", "local.txt"]);
    git(&sub109, &["commit", "-q", "-m", "local unpushed"]);
    // 110: modified file in nested submodule.
    fs::write(
        folder(110).join("repos/app/vendor/sub/inner/tracked.txt"),
        "nested dirty",
    )
    .unwrap();
    // 111: eligible done submodule worktree, initially locked to test failure + retry.
    git(
        &main,
        &[
            "worktree",
            "lock",
            folder(111).join("repos/app").to_str().unwrap(),
        ],
    );

    let mut routes = HashMap::new();
    for id in [101, 107, 108, 109, 110, 111] {
        task(&mut routes, id, "done", OLD);
    }
    task(&mut routes, 103, "in_progress", OLD);
    live_run(&mut routes, 103);
    task(&mut routes, 104, "done", &ago(Duration::minutes(5)));
    task(&mut routes, 105, "done", OLD);
    routes.insert(
        "/api/tasks/105/events".into(),
        json!([
            {"at": OLD, "kind": "state", "to_value": "done"},
            {"at": OLD, "kind": "run_start", "to_value": null},
        ]),
    );
    held_task(&mut routes, 106, "blocked", "blocked", OLD);
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");

    // Dry-run: eligible ones are would_delete, ineligible and dirty submodules are retain.
    let dry = keeper(&cfg, &url, false, &tmp).tick(None, &AtomicBool::new(false));
    assert!(dry.ok, "{:?}", dry.lines);
    let dry_runs = kind_lines(&dry.lines, "run_folder");
    assert_eq!(dry_runs[&folder(101)].1, "would_delete");
    assert_eq!(dry_runs[&folder(111)].1, "would_delete");
    for (id, expected) in [
        (103, "task state is \"in_progress\""),
        (104, RETENTION),
        (105, "live run"),
        (106, "task state is \"blocked\""),
        (107, "vendor/ignored has 1 modified"),
        (108, "vendor/ignored has 1 modified or untracked"),
        (109, "vendor/ignored has 1 commits on no remote branch"),
        (110, "modified"),
    ] {
        let (_, decision, why) = &dry_runs[&folder(id)];
        assert_eq!(decision, "retain", "task-{id}: {why}");
        assert!(why.contains(expected), "task-{id}: {why}");
    }

    // Apply tick 1: 101 deleted and deregistered; 111 fails cleanly because locked.
    let tick1 = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(!tick1.ok, "locked worktree should fail tick");
    let runs1 = kind_lines(&tick1.lines, "run_folder");
    assert_eq!(
        runs1[&folder(101)].1,
        "deleted",
        "{:?}",
        runs1[&folder(101)]
    );
    assert_eq!(runs1[&folder(111)].1, "error", "{:?}", runs1[&folder(111)]);
    assert!(
        runs1[&folder(111)].2.contains("locked"),
        "{:?}",
        runs1[&folder(111)]
    );

    assert!(!folder(101).exists());
    assert!(folder(111).join("repos/app/.git").exists());
    let wt_list = git(&main, &["worktree", "list"]);
    assert!(!wt_list.contains("task-101"), "{wt_list}");
    assert!(wt_list.contains("task-111"), "{wt_list}");
    // Branches stay in the canonical repo, and dirty/unpushed submodule work stays intact.
    assert!(git(&main, &["branch", "--list", "task-101--work"]).contains("task-101--work"));
    assert_eq!(
        fs::read_to_string(folder(107).join("repos/app/vendor/ignored/tracked.txt")).unwrap(),
        "dirty"
    );
    assert!(folder(108)
        .join("repos/app/vendor/ignored/untracked.txt")
        .exists());
    assert!(folder(109)
        .join("repos/app/vendor/ignored/local.txt")
        .exists());
    assert_eq!(
        fs::read_to_string(folder(110).join("repos/app/vendor/sub/inner/tracked.txt")).unwrap(),
        "nested dirty"
    );

    // Unlock 111 and retry: tick 2 reclaims it cleanly.
    git(
        &main,
        &[
            "worktree",
            "unlock",
            folder(111).join("repos/app").to_str().unwrap(),
        ],
    );
    let tick2 = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick2.ok, "{:?}", tick2.lines);
    let runs2 = kind_lines(&tick2.lines, "run_folder");
    assert_eq!(
        runs2[&folder(111)].1,
        "deleted",
        "{:?}",
        runs2[&folder(111)]
    );
    assert!(!folder(111).exists());
    assert!(!git(&main, &["worktree", "list"]).contains("task-111"));

    // Idempotence: tick 3 succeeds cleanly with nothing left to delete and retained tasks intact.
    let tick3 = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick3.ok, "{:?}", tick3.lines);
    let runs3 = kind_lines(&tick3.lines, "run_folder");
    assert!(!runs3.contains_key(&folder(101)));
    assert!(!runs3.contains_key(&folder(111)));
    for id in 103..=110 {
        assert_eq!(runs3[&folder(id)].1, "retain", "task-{id}");
        assert!(folder(id).join("repos/app/.git").exists());
    }
}

#[test]
fn symlink_escape_and_outside_root_paths_are_rejected() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let main = workspace.join("app");
    repo_with_submodules(&tmp.join("remotes"), &main);
    let runs = workspace.join(".runs");
    let outside = tmp.join("outside");
    let folder = |id: u64| runs.join(format!("task-{id}"));

    // External clean worktrees outside the managed run root.
    let ext_run = outside.join("ext-run");
    run_folder(&ext_run, &[(&main, "app")]);
    init_submodules(&ext_run.join("repos/app"));

    let ext_repos_dir = outside.join("ext-repos");
    let ext_repo_in_dir = ext_repos_dir.join("app");
    add_worktree(&main, &ext_repo_in_dir, "ext-repos-dir");
    init_submodules(&ext_repo_in_dir);

    let ext_repo_wt = outside.join("ext-repo-wt");
    add_worktree(&main, &ext_repo_wt, "ext-repo-wt");
    init_submodules(&ext_repo_wt);

    let ext_dep_wt = outside.join("ext-dep-wt");
    add_worktree(&main, &ext_dep_wt, "ext-dep-wt");

    fs::create_dir_all(&runs).unwrap();

    // 201: run folder itself is a symlink outside runs.
    std::os::unix::fs::symlink(&ext_run, folder(201)).unwrap();

    // 202: repos/ inside run folder is a symlink outside runs.
    run_folder(&folder(202), &[]);
    std::os::unix::fs::symlink(&ext_repos_dir, folder(202).join("repos")).unwrap();

    // 203: repos/app is a symlink to an external worktree.
    run_folder(&folder(203), &[]);
    fs::create_dir_all(folder(203).join("repos")).unwrap();
    std::os::unix::fs::symlink(&ext_repo_wt, folder(203).join("repos/app")).unwrap();

    // 204: repos/app/_repo/dep is a symlink to an external worktree.
    run_folder(&folder(204), &[(&main, "app")]);
    fs::create_dir_all(folder(204).join("repos/app/_repo")).unwrap();
    std::os::unix::fs::symlink(&ext_dep_wt, folder(204).join("repos/app/_repo/dep")).unwrap();

    let mut routes = HashMap::new();
    for id in 201..=204 {
        task(&mut routes, id, "done", OLD);
    }
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");

    let tick = keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    let lines = kind_lines(&tick.lines, "run_folder");
    for id in 201..=204 {
        let (_, decision, why) = &lines[&folder(id)];
        assert_eq!(decision, "retain", "task-{id}: {why}");
    }

    // Every external worktree outside the managed root stays intact and registered.
    assert!(ext_run.join("repos/app/.git").exists());
    assert!(ext_repo_in_dir.join(".git").exists());
    assert!(ext_repo_wt.join(".git").exists());
    assert!(ext_dep_wt.join(".git").exists());
    let wt_list = git(&main, &["worktree", "list"]);
    for name in ["ext-run", "ext-repos", "ext-repo-wt", "ext-dep-wt"] {
        assert!(wt_list.contains(name), "missing {name} in {wt_list}");
    }
}

/// A node whose run root moved (`$AXE_RUN_ROOT`): both roots are cleaned, and
/// the prune that ends a removal drops no worktree of a bot folder that is
/// between the rename and the repair.
#[test]
fn both_run_roots_are_cleaned_and_a_folder_in_mid_move_is_kept() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("Application Support/workspace");
    let main = workspace.join("proj");
    repo(&main);
    let old = workspace.join(".runs");
    let new = tmp.join("axe/runs/p");
    for folder in [
        old.join("task-7"),
        old.join("task-8"),
        old.join("bot-b"),
        new.join("task-9"),
    ] {
        run_folder(&folder, &[(&main, "proj")]);
    }
    let bot = old.join("bot-b/repos/proj");
    fs::write(bot.join("tracked.txt"), "changed").unwrap();
    // As `run_move.rs` has it after its rename.
    git(&main, &["worktree", "lock", bot.to_str().unwrap()]);
    fs::rename(old.join("bot-b"), new.join("bot-b")).unwrap();

    let mut routes = HashMap::new();
    task(&mut routes, 7, "done", OLD);
    task(&mut routes, 8, "pending", OLD);
    task(&mut routes, 9, "done", OLD);
    let srv = serve(routes, 200);
    let cfg = config(&workspace, "")
        .with_env_run_root(new.to_str().unwrap())
        .unwrap();
    let (ok, lines) = run(&tmp, &cfg, &srv.url, true);
    assert!(ok, "{lines:?}");
    assert_eq!(lines[&old.join("task-7")].0, "deleted", "{lines:?}");
    assert_eq!(lines[&old.join("task-8")].0, "retain", "{lines:?}");
    assert_eq!(lines[&new.join("task-9")].0, "deleted", "{lines:?}");
    assert_eq!(lines.len(), 3, "no bot folder: {lines:?}");
    assert!(!old.join("task-7").exists() && !new.join("task-9").exists());

    let bot = new.join("bot-b/repos/proj");
    git(&main, &["worktree", "repair", bot.to_str().unwrap()]);
    assert_eq!(git(&bot, &["status", "--porcelain"]), " M tracked.txt\n");
}

/// A done task's folder kept by a leftover file, with scratch in `.tmp`.
fn kept_folder(dir: &Path, repos: &[(&Path, &str)]) {
    run_folder(dir, repos);
    fs::write(dir.join("notes.md"), "mine").unwrap();
    fs::create_dir_all(dir.join(".tmp/cache")).unwrap();
    fs::write(dir.join(".tmp/cache/blob"), "x").unwrap();
}

fn commit(dir: &Path, message: &str) {
    git(dir, &["commit", "-q", "--allow-empty", "-m", message]);
}

fn tick_lines(cfg: &Config, url: &str, apply: bool, tmp: &Path) -> Vec<Value> {
    let tick = keeper(cfg, url, apply, tmp).tick(None, &AtomicBool::new(false));
    assert!(tick.ok, "{:?}", tick.lines);
    tick.lines
}

/// A retained folder of a done task loses `.tmp` and nothing else; `.tmp`
/// stays while anything could still need it.
#[test]
fn retained_run_folders_lose_only_their_tmp() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    let scratch = |id: u64| folder(id).join(".tmp");
    for id in 1..=17 {
        kept_folder(&folder(id), &[(&src, "src")]);
    }
    // 1 kept by its file, 2 by a dirty checkout; 3 has a pushed clone and a
    // clean worktree of an outside repository in `.tmp`.
    fs::remove_file(folder(2).join("notes.md")).unwrap();
    fs::write(folder(2).join("repos/src/tracked.txt"), "changed").unwrap();
    repo(&scratch(3).join("clone"));
    add_worktree(&src, &scratch(3).join("wt"), "scratch-3");
    // 4 not done, 5 inside the retention, 6 live run, 7 a process inside
    // (beside `.tmp`), 8 an open file in `.tmp`.
    let open = fs::File::open(scratch(8).join("cache/blob")).unwrap();
    // Unsaved work in `.tmp`: 9 unpushed clone, 10 dirty worktree, 11 another
    // branch, 12 a stash, 13 a worktree outside `.tmp`, 14 a deep checkout in
    // an ignored directory, 15 a locked worktree, 16 a broken `.git`.
    for id in [9, 11, 12, 13, 14] {
        repo(&scratch(id).join("clone"));
    }
    commit(&scratch(9).join("clone"), "local");
    add_worktree(&src, &scratch(10).join("wt"), "scratch-10");
    fs::write(scratch(10).join("wt/new.txt"), "x").unwrap();
    let clone = scratch(11).join("clone");
    git(&clone, &["checkout", "-q", "-b", "other"]);
    commit(&clone, "local");
    git(&clone, &["checkout", "-q", "--detach", "origin/main"]);
    let clone = scratch(12).join("clone");
    fs::write(clone.join("tracked.txt"), "changed").unwrap();
    git(&clone, &["stash", "-q"]);
    add_worktree(&scratch(13).join("clone"), &folder(13).join("work"), "w");
    let nested = scratch(14).join("clone/nested");
    repo(&nested);
    commit(&nested, "local");
    let locked = scratch(15).join("wt");
    add_worktree(&src, &locked, "scratch-15");
    git(&src, &["worktree", "lock", locked.to_str().unwrap()]);
    fs::create_dir_all(scratch(16).join("odd/.git")).unwrap();
    // 17: `.tmp` is a symlink to a directory outside the folder.
    let outside = tmp.join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep"), "x").unwrap();
    fs::remove_dir_all(scratch(17)).unwrap();
    std::os::unix::fs::symlink(&outside, scratch(17)).unwrap();
    // 18: nothing but generated files, with unpushed work in `.tmp`.
    run_folder(&folder(18), &[]);
    repo(&scratch(18).join("clone"));
    commit(&scratch(18).join("clone"), "local");
    kept_folder(&runs.join("bot-task-1"), &[]);

    let mut routes = HashMap::new();
    for id in 1..=18 {
        task(&mut routes, id, "done", OLD);
    }
    task(&mut routes, 4, "escalated", OLD);
    task(&mut routes, 5, "done", &ago(Duration::minutes(5)));
    routes.insert(
        "/api/tasks/6/events".into(),
        json!([
            {"at": OLD, "kind": "state", "to_value": "done"},
            {"at": OLD, "kind": "run_start", "to_value": null},
        ]),
    );
    let url = serve(routes, 200).url;
    let cfg = config(&workspace, "");
    let mut sleeper = Command::new("sleep")
        .arg("60")
        .current_dir(folder(7).join("docs"))
        .spawn()
        .unwrap();

    let gone = [1, 2, 3];
    let check = |lines: &[Value], decision: &str| {
        let found = kind_lines(lines, "run_tmp");
        for id in gone {
            let (task, got, why) = &found[&scratch(id)];
            assert_eq!((task, got.as_str()), (&json!(id), decision), "{why}");
            assert!(why.starts_with("done "), "{why}");
        }
        for (id, reason) in [
            (6, "live run"),
            (7, "running inside"),
            (8, "in use by a process"),
            (9, "clone has 1 commits on no remote branch"),
            (10, "wt has 1 modified or untracked"),
            (11, "clone has 1 commits on other branches"),
            (12, "clone has stashed changes"),
            (13, "clone has a worktree at "),
            (14, "clone/nested has 1 commits"),
            (15, "wt is a locked git worktree"),
            (16, "odd"),
            (17, "not a real directory"),
            (18, "clone has 1 commits on no remote branch"),
        ] {
            let (_, got, why) = &found[&scratch(id)];
            assert_eq!(got, "retain", "task-{id}: {why}");
            assert!(why.contains(reason), "task-{id}: {why}");
        }
        // The folder's own line says why for 4 and 5; a bot has none.
        assert_eq!(found.len(), 16, "{found:?}");
        let folders = folder_lines(lines);
        assert!((1..=18).all(|id| folders[&folder(id)].0 == "retain"));
        assert!(folders[&folder(18)].1.contains(".tmp/clone has 1 commits"));
    };

    let dry = tick_lines(&cfg, &url, false, &tmp);
    check(&dry, "would_delete");
    assert!((1..=18).all(|id| fs::symlink_metadata(scratch(id)).is_ok()));
    let applied = tick_lines(&cfg, &url, true, &tmp);
    sleeper.kill().unwrap();
    sleeper.wait().unwrap();
    drop(open);
    check(&applied, "deleted");
    for id in 1..=18 {
        let kept = fs::symlink_metadata(scratch(id)).is_ok();
        assert_eq!(kept, !gone.contains(&id), "task-{id}");
    }
    for id in gone {
        let repo = folder(id).join("repos/src");
        assert!(repo.join("tracked.txt").exists() && repo.join(".git").exists());
        assert!(folder(id).join("AGENTS.md").exists());
        assert_eq!(folder(id).join("notes.md").exists(), id != 2);
    }
    assert!(outside.join("keep").exists());
    assert!(runs.join("bot-task-1/.tmp/cache/blob").exists());
    let list = git(&src, &["worktree", "list"]);
    assert!(!list.contains("task-3/.tmp"), "{list}");
    assert!(list.contains("task-3/repos/src"), "{list}");
}

/// `leftover_retention`: off keeps a folder with leftovers for good; on, it
/// goes once expired, unless a checkout anywhere in it holds unsaved work.
#[test]
fn leftovers_expire_only_when_enabled() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let src = workspace.join("src");
    repo(&src);
    let runs = workspace.join(".runs");
    let folder = |id: u64| runs.join(format!("task-{id}"));
    for id in 1..=8 {
        kept_folder(&folder(id), &[(&src, "src")]);
        fs::remove_dir_all(folder(id).join(".tmp")).unwrap();
    }
    // 1 clean, with a clean worktree among the leftovers; 2 dirty; 3 unpushed;
    // 4 not expired; 5 an unpushed clone and 6 a dirty worktree among the
    // leftovers; 7 an unpushed clone ignored by the repo; 8 an open leftover.
    add_worktree(&src, &folder(1).join("work/src"), "work-1");
    fs::write(folder(2).join("repos/src/tracked.txt"), "changed").unwrap();
    commit(&folder(3).join("repos/src"), "local");
    repo(&folder(5).join("work/clone"));
    commit(&folder(5).join("work/clone"), "local");
    add_worktree(&src, &folder(6).join("work/src"), "work-6");
    fs::write(folder(6).join("work/src/new.txt"), "x").unwrap();
    let nested = folder(7).join("repos/src/nested");
    repo(&nested);
    commit(&nested, "local");
    let open = fs::File::open(folder(8).join("notes.md")).unwrap();
    let mut routes = HashMap::new();
    for id in 1..=8 {
        task(&mut routes, id, "done", &ago(Duration::days(4)));
    }
    // Past the 48h retention, inside the leftovers' 3 days.
    task(&mut routes, 4, "done", &ago(Duration::hours(60)));
    let url = serve(routes, 200).url;

    let off = config(&workspace, "");
    let lines = folder_lines(&tick_lines(&off, &url, true, &tmp));
    for id in 1..=8 {
        let expect = ("retain", "is not generated by axe");
        let (decision, why) = &lines[&folder(id)];
        assert_eq!(decision, expect.0, "task-{id}: {why}");
        assert!(why.ends_with(expect.1), "task-{id}: {why}");
    }

    let on = config(&workspace, "leftover_retention = \"3d\"\n");
    let check = |lines: &[Value], decision: &str| {
        let lines = folder_lines(lines);
        let (got, why) = &lines[&folder(1)];
        assert_eq!(got, decision, "{why}");
        assert!(why.contains("2 expired leftovers (notes.md)"), "{why}");
        for (id, reason) in [
            (2, "repos/src has 1 modified"),
            (3, "repos/src has 1 commits on no remote branch"),
            (4, "leftover retention 259200s"),
            (5, "work/clone has 1 commits on no remote branch"),
            (6, "work/src has 1 modified"),
            (7, "repos/src/nested has 1 commits on no remote branch"),
            (8, "in use by a process"),
        ] {
            let (got, why) = &lines[&folder(id)];
            assert_eq!(got, "retain", "task-{id}: {why}");
            assert!(why.contains(reason), "task-{id}: {why}");
        }
    };
    check(&tick_lines(&on, &url, false, &tmp), "would_delete");
    assert!(folder(1).join("work/src/tracked.txt").exists());
    check(&tick_lines(&on, &url, true, &tmp), "deleted");
    drop(open);
    assert!(!folder(1).exists());
    assert!((2..=8).all(|id| folder(id).join("notes.md").exists()));
    let list = git(&src, &["worktree", "list"]);
    assert!(!list.contains("/task-1/"), "{list}");
    assert!(git(&src, &["branch", "--list", "work-1"]).contains("work-1"));
}

/// Run folders, a task path, scratch, `.tmp` and build output of done tasks
/// 1-5, and the config that sweeps them all.
fn one_of_each(tmp: &Path) -> (Config, Vec<PathBuf>, Routes) {
    let workspace = tmp.join("workspace");
    let main = workspace.join("proj");
    repo(&main);
    let runs = workspace.join(".runs");
    run_folder(&runs.join("task-1"), &[(&main, "proj")]);
    kept_folder(&runs.join("task-2"), &[]);
    let output = runs.join("task-3/repos/proj/node_modules");
    run_folder(&runs.join("task-3"), &[(&main, "proj")]);
    fs::write(runs.join("task-3/notes.md"), "mine").unwrap();
    fs::create_dir_all(output.join("pkg")).unwrap();
    let (cache, scratch) = (tmp.join("cache"), tmp.join("scratch"));
    fs::create_dir_all(cache.join("task-4-target/debug")).unwrap();
    fs::create_dir_all(scratch.join("t5/sub")).unwrap();
    let extra = format!(
        "task_paths = [{:?}]\n[housekeeping.tmp]\ndir = {:?}\n\
         [housekeeping.build_output]\nidle = \"1h\"\n",
        cache.join("task-{id}-target").to_str().unwrap(),
        scratch.to_str().unwrap()
    );
    let mut routes = HashMap::new();
    for id in 1..=5 {
        held_task(&mut routes, id, "done", "done", OLD);
    }
    let gone = vec![
        runs.join("task-1"),
        runs.join("task-2/.tmp"),
        output,
        cache.join("task-4-target"),
        scratch.join("t5"),
    ];
    (config(&workspace, &extra), gone, routes)
}

#[test]
fn a_server_without_the_batch_read_gets_the_same_deletions() {
    for base in ["", OLDER] {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let (cfg, gone, routes) = one_of_each(&tmp);
        let fake = serve(routes, 200);
        let url = format!("{}{base}", fake.url);
        let tick = plain_keeper(&cfg, &url, true, &tmp).tick(None, &AtomicBool::new(false));
        assert!(tick.ok, "{:?}", tick.lines);
        for path in &gone {
            assert!(!path.exists(), "{base}: {path:?}: {:?}", tick.lines);
        }
        assert!(tmp.join("workspace/.runs/task-2/notes.md").exists());
        let gets = fake.gets.lock().unwrap();
        let single = gets.iter().any(|(p, _)| p.ends_with("/events"));
        assert_eq!(single, base == OLDER, "{gets:?}");
    }
}

/// Tasks reopened (one also claimed) after the tick first read them keep
/// everything: each delete reads its task again.
#[test]
fn a_task_reopened_after_the_batch_read_keeps_its_files() {
    for (state, status) in [("pending", "pending"), ("in_progress", "in_progress")] {
        let tmp = tempfile::tempdir().unwrap();
        let tmp = tmp.path().canonicalize().unwrap();
        let (cfg, kept, routes) = one_of_each(&tmp);
        let fake = serve(routes, 200);
        let mut reopened = HashMap::new();
        let now = ago(Duration::seconds(1));
        for id in 1..=5 {
            held_task(&mut reopened, id, state, status, &now);
            reopened.insert(
                format!("/api/tasks/{id}/events"),
                json!([
                    {"at": OLD, "kind": "state", "to_value": "done"},
                    {"at": now, "kind": "state", "to_value": state},
                    {"at": now, "kind": "run_start", "to_value": null},
                ]),
            );
        }
        *fake.then.lock().unwrap() = Some(("/api/tasks/states".into(), reopened));
        let tick = plain_keeper(&cfg, &fake.url, true, &tmp).tick(None, &AtomicBool::new(false));
        assert!(tick.ok, "{:?}", tick.lines);
        for path in &kept {
            assert!(path.exists(), "{path:?}: {:?}", tick.lines);
        }
        let rechecked = |l: &&Value| {
            let reason = l["reason"].as_str().unwrap_or_default();
            l["decision"] == "retain" && reason.starts_with("re-check: ")
        };
        // The folders kept by a file never got as far as the delete.
        let n = tick.lines.iter().filter(rechecked).count();
        assert!(n >= 3, "{:?}", tick.lines);
    }
}

/// A tick over many folders sends one read; only a delete adds one of its
/// own. A folder with no task or no answer stays.
#[test]
fn a_tick_reads_its_tasks_in_one_request() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let workspace = tmp.join("workspace");
    let folder = |id: u64| workspace.join(format!(".runs/task-{id}"));
    let mut routes = HashMap::new();
    for id in 1..=600 {
        fs::create_dir_all(folder(id).join("target")).unwrap();
        fs::write(folder(id).join("notes.md"), "mine").unwrap();
        if id != 7 {
            held_task(&mut routes, id, "done", "done", OLD);
        }
    }
    // More than an id can be: no batch may fail for it.
    fs::create_dir_all(folder(u64::MAX)).unwrap();
    let fake = serve(routes, 200);
    let extra = format!("{}[housekeeping.build_output]\n", calm(&tmp));
    let mut k = plain_keeper(&config(&workspace, &extra), &fake.url, true, &tmp);
    let stop = AtomicBool::new(false);
    let paths = || -> Vec<String> {
        let mut gets = fake.gets.lock().unwrap();
        gets.drain(..)
            .map(|(p, _)| p)
            .filter(|p| p.starts_with("/api/tasks/"))
            .collect()
    };

    let lines = folder_lines(&k.tick(None, &stop).lines);
    assert_eq!(lines.len(), 601);
    for (id, why) in [(7, "task 7 not found"), (u64::MAX, "task lookup failed")] {
        let (decision, reason) = &lines[&folder(id)];
        assert_eq!(decision, "retain");
        assert!(reason.contains(why), "{reason}");
    }
    let swept = paths();
    let batches = |p: &[String]| p.iter().filter(|p| p.contains("states?")).count();
    assert_eq!((batches(&swept), swept.len()), (2, 3), "{swept:?}");
    let asked: HashSet<&str> = swept[..2]
        .iter()
        .flat_map(|p| p.split_once('=').unwrap().1.split("%2C"))
        .collect();
    assert_eq!(asked.len(), 600);

    // Between full sweeps: the same (the third is the impossible id's).
    assert!(k.tick(None, &stop).ok);
    let calm = paths();
    assert_eq!((batches(&calm), calm.len()), (2, 3), "{calm:?}");
}

/// A server that refuses the reads, and one that stops answering between
/// the batch and the delete: nothing goes.
#[test]
fn a_refused_or_lost_read_keeps_everything() {
    let tmp = tempfile::tempdir().unwrap();
    let tmp = tmp.path().canonicalize().unwrap();
    let (cfg, kept, routes) = one_of_each(&tmp);
    let fake = serve(routes, 200);
    // Gone by the delete's own read.
    let mut none = HashMap::new();
    for id in 1..=5 {
        none.insert(format!("/api/tasks/{id}"), json!({"state": null}));
    }
    *fake.then.lock().unwrap() = Some(("/api/tasks/states".into(), none));
    let refuses = refusing();
    for url in [&fake.url, &refuses] {
        let tick = plain_keeper(&cfg, url, true, &tmp).tick(None, &AtomicBool::new(false));
        assert!(tick.ok, "{:?}", tick.lines);
        for path in &kept {
            assert!(path.exists(), "{url}: {path:?}: {:?}", tick.lines);
        }
    }
    let (_, lines) = run(&tmp, &cfg, &refuses, false);
    assert!(lines
        .values()
        .all(|(d, why)| d == "retain" && why.contains("may not")));
}

/// A server that answers every request with a 403.
fn refusing() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let _ = stream.read(&mut [0; 8192]);
            let body = r#"{"error":"may not read tasks"}"#;
            let _ = write!(
                stream,
                "HTTP/1.1 403 X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    url
}
