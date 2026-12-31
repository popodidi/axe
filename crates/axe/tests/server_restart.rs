//! A server that stops, or is killed, and starts again under a live node
//! with a running task (`axe_core::live`): the node's lease holds, nothing is
//! reclaimed or started twice, a clean stop keeps every node sample, and a
//! node that has gone is not taken for a live one.
mod common;

use std::io::{BufRead as _, BufReader};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use common::{ChildGuard, Server, TOKEN};
use serde_json::Value;

fn wait(what: &str, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(40);
    while !f() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Ends `srv`'s process with `signal`, then starts one on the same database
/// and address.
fn restart(srv: &mut Server, dir: &Path, signal: &str) {
    let pid = srv.child.id().to_string();
    let sent = std::process::Command::new("kill")
        .args([signal, &pid])
        .status()
        .unwrap();
    assert!(sent.success());
    srv.child.wait().unwrap();
    let addr = srv.url.trim_start_matches("http://").to_string();
    let mut cmd = common::server_cmd(&srv.db, &srv.config, &srv.token_file, &["--listen", &addr]);
    cmd.current_dir(dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = ChildGuard::new(cmd.spawn().unwrap());
    let mut line = String::new();
    BufReader::new(child.stdout.as_mut().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(line.contains(&addr), "{line:?}");
    srv.child = child.into_inner();
}

fn node(srv: &Server) -> Value {
    let v = srv.get("/api/nodes");
    let nodes = v.as_array().or_else(|| v["nodes"].as_array()).unwrap();
    assert_eq!(nodes.len(), 1, "{v}");
    nodes[0].clone()
}

/// The node samples the server shows, stored or not.
fn shown(srv: &Server) -> i64 {
    srv.get("/api/node/metrics?range=1h")["points"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["n"].as_i64().unwrap())
        .sum()
}

#[test]
fn a_restarted_server_keeps_its_live_node_and_running_task() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path();
    let (starts, go) = (base.join("starts"), base.join("go"));
    let worker = base.join("worker.sh");
    std::fs::write(
        &worker,
        format!(
            "echo run >> {starts:?}\nwhile [ ! -e {go:?} ]; do sleep 0.1; done\n\
             \"$AXE_BIN\" task set \"$AXE_TASK\" --state done --note finished\n"
        ),
    )
    .unwrap();
    let cfg = base.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            "workspace_root = {:?}\nlog_dir = {:?}\npoll_seconds = 1\n\
             [agents.fixture]\nharness = \"claude-code\"\ncmd = [\"sh\", {worker:?}]\n\
             [node_metrics]\nsample_seconds = 1\n",
            base.join("ws"),
            base.join("logs"),
        ),
    )
    .unwrap();
    let mut srv = Server::start_with(base, &cfg, Some(TOKEN), &[], &[]);
    let task = ["task", "add", "--owner", common::OWNER, "--title", "long"];
    srv.ok(&task);
    let worker = srv.dispatcher(&[], &[]);
    wait("the run starts", || starts.exists());
    wait("samples arrive", || shown(&srv) >= 3);

    let db = rusqlite::Connection::open(&srv.db).unwrap();
    db.busy_timeout(Duration::from_secs(10)).unwrap();
    let stored = || -> i64 {
        db.query_row("SELECT count(*) FROM node_samples", [], |r| r.get(0))
            .unwrap()
    };
    let lease = || -> (String, i64) {
        db.query_row("SELECT generation, expires FROM dispatcher", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    };
    let generation = lease().0;
    let held = |srv: &Server, after: &str| {
        // At once, before the node is back.
        assert_eq!(node(srv)["leased"], true, "{after}");
        wait("the node reconnects", || node(srv)["connected"] == true);
        // Long enough for the node's open runs to be compared.
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(lease().0, generation, "{after}");
        let runs = srv.get("/api/runs");
        assert_eq!(runs.as_array().unwrap().len(), 1, "{after}: {runs}");
        assert!(runs[0]["ended_at"].is_null(), "{after}: {runs}");
        assert_eq!(srv.get("/api/tasks/1")["state"], "in_progress", "{after}");
    };

    // Killed: what was not stored is lost, the lease is not.
    assert_eq!(stored(), 0, "samples wait for the flush");
    let now = axe::remote::epoch();
    assert!(lease().1 > now + axe_core::live::LEASE_SECS, "ahead");
    restart(&mut srv, base, "-KILL");
    held(&srv, "killed");

    // Stopped: every sample is stored, the lease as it really is.
    wait("samples arrive again", || shown(&srv) >= 3);
    let before = shown(&srv);
    restart(&mut srv, base, "-TERM");
    assert!(stored() >= before, "{} < {before}", stored());
    held(&srv, "stopped");
    assert!(shown(&srv) >= before);

    // The node goes, then the server is killed: its lease is not renewed.
    std::fs::write(&go, "").unwrap();
    wait("the task ends", || {
        srv.get("/api/tasks/1")["state"] == "done"
    });
    assert_eq!(std::fs::read_to_string(&starts).unwrap(), "run\n", "once");
    worker.stop();
    wait("the link ends", || node(&srv)["connected"] == false);
    let gone = axe::remote::epoch() + axe_core::live::LEASE_SECS;
    wait("the real expiry is stored", || lease().1 <= gone);
    let real = lease().1;
    restart(&mut srv, base, "-KILL");
    let leases = srv.get("/api/dispatcher")["leases"].clone();
    assert_eq!(leases[0][1], real, "{leases}");
}

/// Rule R8 (docs/user/guides/development.md): a node that only answers its
/// link and sends samples, and the tokens it uses, make no commit between two
/// flushes.
#[test]
fn an_idle_server_does_not_write_its_database() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.toml");
    let (ws, logs) = (dir.path().join("ws"), dir.path().join("logs"));
    let text = format!(
        "workspace_root = {ws:?}\nlog_dir = {logs:?}\n[node_metrics]\nsample_seconds = 1\n"
    );
    std::fs::write(&cfg, text).unwrap();
    let srv = Server::start_with(dir.path(), &cfg, Some(TOKEN), &[], &[]);
    let _node = srv.dispatcher(&[], &[]);
    wait("samples arrive", || shown(&srv) >= 5);
    let db = rusqlite::Connection::open(&srv.db).unwrap();
    // Changes with every commit of another connection.
    let version = || -> i64 {
        db.query_row("PRAGMA data_version", [], |r| r.get(0))
            .unwrap()
    };
    let (before, samples) = (version(), shown(&srv));
    // Longer than the 10 s between two heartbeats.
    std::thread::sleep(Duration::from_secs(12));
    assert!(shown(&srv) >= samples + 8, "samples went on");
    assert_eq!(
        version(),
        before,
        "an idle server wrote its database: keep what a node repeats in `axe_core::live`"
    );
}
