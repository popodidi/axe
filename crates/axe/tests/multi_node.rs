//! Multi-node phase 1 (store doc harvis/docs/decisions/axe-multi-node-ux.md,
//! decisions A and C): a node that joins with a 10-minute code and its own
//! Ed25519 key runs by signed tokens alone (no key copied), raises its
//! reconnect epoch on each start and relays its own log; metrics are per
//! node (`?node=`); a removed node's open forms close; an admission pause
//! or a node with no healthy runtime wakes only the bots on that node.
//! Alerts by node name and identity fencing are in `channels.rs` (they need
//! the Telegram stub); the soft drain on a real node is in `services.rs`.
mod common;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::{Server, TOKEN};
use serde_json::{json, Value};

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A request with the owner's key: its status and body.
fn call(srv: &Server, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let r = ureq::request(method, &format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"));
    let r = match body {
        Some(b) => r.send_json(b),
        None => r.call(),
    };
    match r {
        Ok(r) => (r.status(), r.into_json().unwrap_or(Value::Null)),
        Err(ureq::Error::Status(c, r)) => (c, r.into_json().unwrap_or(Value::Null)),
        Err(e) => panic!("{method} {path}: {e}"),
    }
}

fn ok(srv: &Server, method: &str, path: &str, body: Option<Value>) -> Value {
    let (s, v) = call(srv, method, path, body);
    assert!((200..300).contains(&s), "{method} {path}: {s} {v}");
    v
}

/// A config under `base/name`: its own workspace and logs, a task agent
/// that logs `$NODE_TAG task=$AXE_TASK` to `base/procs.log`, a bot agent,
/// samples every second.
fn node_config(base: &Path, name: &str) -> PathBuf {
    let dir = base.join(name);
    std::fs::create_dir_all(dir.join("home")).unwrap();
    let log = base.join("procs.log");
    let task = base.join("task.sh");
    std::fs::write(
        &task,
        format!("echo \"$NODE_TAG task=$AXE_TASK\" >> {}\n", log.display()),
    )
    .unwrap();
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={ws:?}
log_dir={logs:?}
poll_seconds=1
[defaults]
agents=["fixture"]
[agents.fixture]
harness = "codex"
cmd=["sh",{task:?}]
[agents.botrun]
cmd=["sh","-c","exit 0","{{prompt}}"]
bot_args=[]
[node_metrics]
sample_seconds = 1
[server]
pause_wake_seconds = 1
"#,
            ws = dir.join("ws").to_str().unwrap(),
            logs = dir.join("logs").to_str().unwrap(),
            task = task.to_str().unwrap(),
        ),
    )
    .unwrap();
    common::test_runtimes(&cfg);
    cfg
}

/// The identity file of node `name` under `base`.
fn identity(base: &Path, name: &str) -> PathBuf {
    base.join(name).join("node-identity.json")
}

/// `axe node join` on this host for the node under `base/dir`.
fn join(srv: &Server, base: &Path, dir: &str, code: &str, name: &str) -> std::process::Output {
    std::fs::create_dir_all(base.join(dir)).unwrap();
    srv.cli(&["node", "join", &srv.url, code, "--name", name])
        .env("AXE_NODE_IDENTITY", identity(base, dir))
        .env_remove("AXE_SERVER")
        .output()
        .unwrap()
}

/// Starts the real node under `base/dir` by its identity alone: no token.
fn start_joined(srv: &Server, base: &Path, dir: &str) -> common::Worker {
    let cfg = node_config(base, dir);
    let home = base.join(dir).join("home");
    let id = identity(base, dir);
    srv.dispatcher(
        &[],
        &[
            ("AXE_CONFIG", cfg.to_str().unwrap()),
            ("AXE_NODE_IDENTITY", id.to_str().unwrap()),
            ("AXE_TOKEN_FILE", "/nonexistent/axe-no-token"),
            ("HOME", home.to_str().unwrap()),
            ("NODE_TAG", dir),
        ],
    )
}

fn procs(base: &Path) -> Vec<String> {
    std::fs::read_to_string(base.join("procs.log"))
        .unwrap_or_default()
        .lines()
        .map(String::from)
        .collect()
}

fn bot_spec(base: &Path, name: &str) -> PathBuf {
    let spec = base.join(format!("{name}.json"));
    std::fs::write(
        &spec,
        json!({"name": name, "agent": "botrun", "identity": "I", "conduct": "C",
            "notes": "", "heartbeat": null, "nudge_after": null})
        .to_string(),
    )
    .unwrap();
    spec
}

fn sigterm(w: &mut common::Worker) {
    unsafe {
        libc::kill(w.0.id() as i32, libc::SIGTERM);
    }
    let until = Instant::now() + Duration::from_secs(30);
    while w.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < until, "node did not stop");
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A node joins with a 10-minute code (`axe node join`): its own key, made
/// on the host (0600) and pinned on the server, is all it runs by; a taken
/// name gets a suffix. It runs its bot's task, says what it is (OS,
/// architecture, protocol) and relays its own log; its samples are its own
/// (`?node=`). A restart raises its reconnect epoch. Removed, its open
/// forms close and its samples go.
#[test]
fn a_node_joins_with_a_code_and_runs_by_its_own_key() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let cfg = node_config(&base, "server");
    let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);

    let code = ok(&srv, "POST", "/api/nodes/join-codes", Some(json!({})));
    assert!(
        code["command"]
            .as_str()
            .unwrap()
            .starts_with("axe node join "),
        "{code}"
    );
    let out = join(&srv, &base, "mac", code["code"].as_str().unwrap(), "mac");
    assert!(out.status.success(), "{out:?}");
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(said.contains(" as node mac "), "{said}");
    {
        use std::os::unix::fs::PermissionsExt;
        let p = identity(&base, "mac");
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let v: Value = serde_json::from_slice(&std::fs::read(&p).unwrap()).unwrap();
        assert_eq!(v["name"], "mac");
    }
    // A used code is refused; a second host asking for the same name gets
    // a new slot, never the first one's.
    let reused = join(&srv, &base, "other", code["code"].as_str().unwrap(), "mac");
    assert!(!reused.status.success());
    assert!(
        String::from_utf8_lossy(&reused.stderr).contains("invalid, used or expired join code"),
        "{reused:?}"
    );
    let code2 = ok(&srv, "POST", "/api/nodes/join-codes", Some(json!({})));
    let out = join(&srv, &base, "mac2", code2["code"].as_str().unwrap(), "mac");
    assert!(out.status.success(), "{out:?}");
    assert!(String::from_utf8_lossy(&out.stdout).contains(" as node mac-2 "));

    // Bound from birth, x's task runs on mac, by its signed tokens alone.
    let x = bot_spec(&base, "x");
    srv.ok(&["bot", "add", "--file", x.to_str().unwrap(), "--node", "mac"]);
    srv.ok(&["task", "add", "--title", "x's", "--owner", "bot:x"]);
    let mut node = start_joined(&srv, &base, "mac");
    wait("mac to connect", 60, || {
        ok(&srv, "GET", "/api/nodes/mac", None)["connected"] == true
    });
    wait("x's task to run on mac", 60, || {
        procs(&base).contains(&"mac task=1".to_string())
    });
    let n = ok(&srv, "GET", "/api/nodes/mac", None);
    assert_eq!(n["reconnect_epoch"], 1, "{n}");
    assert_eq!(n["os"], std::env::consts::OS, "{n}");
    assert_eq!(n["arch"], std::env::consts::ARCH, "{n}");
    assert!(n["last_protocol"].is_i64(), "{n}");
    assert!(n["last_build"].is_object(), "{n}");
    let pubkey =
        serde_json::from_slice::<Value>(&std::fs::read(identity(&base, "mac")).unwrap()).unwrap();
    let id = axe::node_identity::Identity::load(&identity(&base, "mac"))
        .unwrap()
        .unwrap();
    assert_eq!(n["pubkey"], id.pubkey(), "{pubkey}");
    assert_eq!(n["keys"], 1, "{n}");

    // Its own log, relayed.
    let logs = ok(&srv, "GET", "/api/nodes/mac/logs?lines=500", None);
    let lines: Vec<&str> = logs["lines"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        lines
            .iter()
            .any(|l| l.contains("axe node: node mac by its own key")),
        "{lines:?}"
    );
    let few = ok(&srv, "GET", "/api/nodes/mac/logs?lines=2", None);
    assert_eq!(few["lines"].as_array().unwrap().len(), 2);
    let (s, _) = call(&srv, "GET", "/api/nodes/mac-2/logs", None);
    assert_eq!(s, 503, "mac-2 never connected");
    let cli = srv.ok(&["node", "logs", "mac", "--lines", "500"]);
    assert!(cli.contains("by its own key"), "{cli}");

    // Its samples are its own.
    wait("a sample from mac", 30, || {
        !ok(&srv, "GET", "/api/node/metrics?node=mac", None)["current"].is_null()
    });
    let m = ok(&srv, "GET", "/api/node/metrics?node=mac", None);
    assert_eq!(m["node"], "mac");
    assert!(!m["points"].as_array().unwrap().is_empty(), "{m}");
    let other = ok(&srv, "GET", "/api/node/metrics?node=mac-2", None);
    assert_eq!(other["node"], "mac-2");
    assert!(other["current"].is_null() && other["points"].as_array().unwrap().is_empty());

    // A restart proves the key again with a higher epoch.
    sigterm(&mut node);
    let mut node = start_joined(&srv, &base, "mac");
    wait("mac to reconnect at epoch 2", 60, || {
        let n = ok(&srv, "GET", "/api/nodes/mac", None);
        n["connected"] == true && n["reconnect_epoch"] == 2
    });

    // A form mac signed (for x's task: x lives on mac) closes when mac is
    // removed.
    let task = srv
        .ok(&[
            "task",
            "add",
            "--owner",
            "bot:x",
            "--title",
            "needs a token",
            "--state",
            "blocked",
        ])
        .split_whitespace()
        .find_map(|w| w.trim_start_matches('#').parse::<i64>().ok())
        .unwrap();
    let form = ok(
        &srv,
        "POST",
        "/api/forms",
        Some(json!({"telegram": false, "request": {"purpose": "a token",
            "target": {"kind": "task", "task": task},
            "fields": [{"name": "token", "type": "secret", "required": true}]}})),
    );
    let form_id = form["form"].as_str().unwrap().to_string();
    assert_eq!(form["state"], "open", "{form}");
    let removed = ok(
        &srv,
        "DELETE",
        "/api/nodes/mac",
        Some(json!({"force": true, "note": "replaced"})),
    );
    assert_eq!(removed["closed_forms"], json!([form_id]), "{removed}");
    let f = ok(&srv, "GET", &format!("/api/forms/{form_id}"), None);
    assert_eq!(f["state"], "expired", "{f}");
    assert_eq!(f["error"], "node mac was removed", "{f}");
    let m = ok(&srv, "GET", "/api/node/metrics?node=mac", None);
    assert!(m["current"].is_null(), "its samples go: {m}");
    // Its key goes with it: its signed tokens no longer speak for anyone.
    let token = id.token(axe::remote::epoch()).unwrap();
    let r = ureq::get(&format!("{}/api/node/identity", srv.url))
        .set("Authorization", &format!("Bearer {token}"))
        .call();
    assert!(matches!(r, Err(ureq::Error::Status(401, _))), "{r:?}");
    sigterm(&mut node);
}

/// A node as the server sees it: `register`, then admission reports.
struct FakeNode<'a> {
    srv: &'a Server,
    id: &'static str,
    generation: String,
}

impl<'a> FakeNode<'a> {
    fn register(srv: &'a Server, id: &'static str) -> FakeNode<'a> {
        let v = ok(
            srv,
            "POST",
            "/api/dispatcher/register",
            Some(json!({"id": id, "generation": "", "protocol": axe::version::PROTOCOL})),
        );
        FakeNode {
            srv,
            id,
            generation: v["generation"].as_str().unwrap().into(),
        }
    }

    fn report(&self, admission: Value, sample: Option<Value>) -> Value {
        let mut body = json!({"id": self.id, "generation": self.generation,
            "admission": admission});
        if let Some(s) = sample {
            body["sample"] = s;
        }
        ok(self.srv, "POST", "/api/dispatcher/admission", Some(body))
    }
}

fn healthy() -> Value {
    json!({"enabled": false, "admitting": true,
        "runtimes": [{"name": "claude-1", "state": "ok", "healthy": true}]})
}

/// Bot `bot`'s wakes from a pause (their bodies).
fn pause_wakes(srv: &Server, bot: &str) -> Vec<String> {
    let w: Vec<Value> = serde_json::from_value(srv.get(&format!("/api/bots/{bot}/wakes"))).unwrap();
    w.into_iter()
        .filter_map(|w| w["body"].as_str().map(String::from))
        .filter(|b| b.starts_with("Task admission on node "))
        .collect()
}

/// Every node's admission is watched on its own: a node whose runtimes
/// are all down (needs a login, out of quota) or whose admission pauses
/// wakes only the bots with ready tasks on that node, naming the node and
/// the cause; the other node's bots hear nothing. Each node's samples
/// are its own, at the same second too, and `?node=` picks one (metrics
/// and tunnels).
#[test]
fn a_pause_on_one_node_wakes_only_its_bots_and_samples_stay_per_node() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let cfg = node_config(&base, "server");
    std::fs::write(
        &cfg,
        std::fs::read_to_string(&cfg).unwrap() + "domain = \"axe.lan\"\n",
    )
    .unwrap();
    let srv = Server::start_with(&base, &cfg, Some(TOKEN), &[], &[]);
    let a = FakeNode::register(&srv, "a");
    let b = FakeNode::register(&srv, "b");
    let x = bot_spec(&base, "x");
    let y = bot_spec(&base, "y");
    srv.ok(&["bot", "add", "--file", x.to_str().unwrap(), "--node", "a"]);
    srv.ok(&["bot", "add", "--file", y.to_str().unwrap(), "--node", "b"]);
    srv.ok(&["task", "add", "--title", "x's", "--owner", "bot:x"]);
    srv.ok(&["task", "add", "--title", "y's", "--owner", "bot:y"]);
    // b's runtimes are all down; a is fine.
    let down = json!({"enabled": false, "admitting": true, "runtimes": [
        {"name": "claude-1", "state": "needs_login", "healthy": false},
        {"name": "codex-1", "state": "limited", "healthy": false},
        {"name": "off", "state": "disabled", "healthy": false}]});
    let sample = |cpu: f64| {
        serde_json::to_value(axe::node_metrics::Sample {
            cpu_percent: Some(cpu),
            ..Default::default()
        })
        .unwrap()
    };
    wait("y's pause wake", 20, || {
        let r = a.report(healthy(), Some(sample(10.0)));
        assert_eq!(r["drain"]["draining"], false, "{r}");
        b.report(down.clone(), Some(sample(90.0)));
        !pause_wakes(&srv, "y").is_empty()
    });
    let w = pause_wakes(&srv, "y");
    assert_eq!(w.len(), 1, "{w:?}");
    assert!(
        w[0].starts_with("Task admission on node b paused for 0 min")
            && w[0].contains("no healthy runtime (claude-1 needs_login, codex-1 limited)"),
        "{w:?}"
    );
    assert!(pause_wakes(&srv, "x").is_empty());
    // a's admission pauses: x is told, by a's name and cause.
    let paused = json!({"enabled": true, "admitting": false, "reason": "cpu 97% over 90%",
        "runtimes": [{"name": "claude-1", "state": "ok", "healthy": true}]});
    wait("x's pause wake", 20, || {
        a.report(paused.clone(), None);
        b.report(down.clone(), None);
        !pause_wakes(&srv, "x").is_empty()
    });
    let w = pause_wakes(&srv, "x");
    assert!(
        w[0].starts_with("Task admission on node a paused") && w[0].contains("cpu 97% over 90%"),
        "{w:?}"
    );
    assert_eq!(pause_wakes(&srv, "y").len(), 1, "one wake per episode");

    // Samples: each node's own, `?node=` picks one.
    let cpu = |node: &str| {
        ok(&srv, "GET", &format!("/api/node/metrics?node={node}"), None)["current"]["cpu_percent"]
            .as_f64()
    };
    assert_eq!((cpu("a"), cpu("b")), (Some(10.0), Some(90.0)));
    let (s, _) = call(&srv, "GET", "/api/node/metrics?node=bad/name", None);
    assert_eq!(s, 400);
    let t = ok(&srv, "GET", "/api/node/tunnels?node=a", None);
    assert!(t["tunnels"].as_array().unwrap().is_empty(), "{t}");
    // The admission reply carries the drain to the node.
    ok(
        &srv,
        "POST",
        "/api/nodes/b/drain",
        Some(json!({"stop_services": true})),
    );
    let r = b.report(down, None);
    assert_eq!(
        r["drain"],
        json!({"draining": true, "stop_services": true}),
        "{r}"
    );
    let n = ok(&srv, "GET", "/api/nodes/b", None);
    assert_eq!(
        (&n["state"], &n["stop_services"]),
        (&json!("draining"), &json!(true))
    );
    // y lives on b and is told; x is not.
    let drained = |bot: &str| -> usize {
        let w: Vec<Value> =
            serde_json::from_value(srv.get(&format!("/api/bots/{bot}/wakes"))).unwrap();
        w.iter()
            .filter(|w| {
                w["body"]
                    .as_str()
                    .unwrap_or("")
                    .contains("is draining (axe node drain)")
            })
            .count()
    };
    assert_eq!((drained("x"), drained("y")), (0, 1));
}
