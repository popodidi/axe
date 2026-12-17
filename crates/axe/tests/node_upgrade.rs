//! The node never exits on version skew, and `[node] auto_upgrade` replaces
//! it with the server's build (store doc
//! harvis/docs/decisions/axe-node-server-skew.md, 1.4 and 2.2): pause, drain,
//! fetch the build `build.artifact` names (a `sha-<commit>` image from a stub
//! OCI registry, `AXE_IMAGE_REGISTRY`; a `v<tag>` from a stub GitHub release
//! API, `AXE_RELEASE_API`), verify it, swap keeping `axe.previous`,
//! re-exec, resume. Each node runs from its own copy of the binary, so the
//! swap never touches cargo's.
mod common;
use axe::version::PROTOCOL;
use common::{Server, BIN, TOKEN};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The build the stub server says it runs (`AXE_BUILD_ARTIFACT`).
const SERVER: &str = "sha-5e47e6c0000000000000000000000000000000aa";

fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !f() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A stub GitHub release API (releases by tag, assets under /dl/) and OCI
/// registry (anonymous token at /token, `popodidi/axe` under /v2/), every
/// request path logged. Release and manifest reads wait for `gate` to exist,
/// so a test decides when the node's fetch completes.
struct Releases {
    url: String,
    routes: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    log: Arc<Mutex<Vec<String>>>,
}

impl Releases {
    fn start(gate: PathBuf) -> Releases {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let routes: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::default();
        let log: Arc<Mutex<Vec<String>>> = Arc::default();
        let (r, l) = (routes.clone(), log.clone());
        routes
            .lock()
            .unwrap()
            .insert("/token".into(), br#"{"token":"stub-token"}"#.to_vec());
        let base = url.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let (r, l, gate, base) = (r.clone(), l.clone(), gate.clone(), base.clone());
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(s.try_clone().unwrap());
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() {
                        return;
                    }
                    let mut authorized = false;
                    loop {
                        let mut h = String::new();
                        if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                            break;
                        }
                        authorized |= h
                            .to_ascii_lowercase()
                            .starts_with("authorization: bearer stub-token");
                    }
                    let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                    if path.starts_with("/releases/") || path.contains("/manifests/") {
                        while !gate.exists() {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                    l.lock().unwrap().push(path.clone());
                    let route = path.split('?').next().unwrap_or("");
                    let (status, body) = match r.lock().unwrap().get(route).cloned() {
                        _ if route.starts_with("/v2/") && !authorized => {
                            ("401 Unauthorized", b"{}".to_vec())
                        }
                        Some(b) => ("200 OK", b),
                        None => ("404 Not Found", b"{}".to_vec()),
                    };
                    let challenge = format!(
                        "WWW-Authenticate: Bearer realm=\"{base}/token\",service=\"stub\"\r\n"
                    );
                    let _ =
                        write!(
                        s,
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n",
                        body.len(),
                        if status.starts_with("401") { challenge.as_str() } else { "" }
                    );
                    let _ = s.write_all(&body);
                });
            }
        });
        Releases { url, routes, log }
    }

    /// Publishes build `tag`: `sha-<commit>` as the image
    /// `popodidi/axe:sha-<commit>` ([`Releases::publish_image`]), else the
    /// release `tag` with `axe-<tag>-<platform>.tar.gz` holding `axe` (bytes
    /// `bin`) and its `.sha256`. `sha256` overrides the digest the release
    /// (or the image's binary layer) is checked against.
    fn publish(&self, tag: &str, bin: &[u8], sha256: Option<&str>) {
        if let Some(commit) = tag.strip_prefix("sha-") {
            return self.publish_image(commit, bin, sha256);
        }
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("axe");
        std::fs::write(&file, bin).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let name = axe::upgrade::asset_name(tag, &axe::upgrade::platform());
        let tar = tmp.path().join(&name);
        let ok = std::process::Command::new("tar")
            .arg("-czf")
            .arg(&tar)
            .arg("-C")
            .arg(tmp.path())
            .arg("axe")
            .status()
            .unwrap();
        assert!(ok.success());
        let bytes = std::fs::read(&tar).unwrap();
        let digest: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let sum = format!("{}  {name}\n", sha256.unwrap_or(&digest));
        let mut routes = self.routes.lock().unwrap();
        routes.insert(format!("/dl/{name}"), bytes);
        routes.insert(format!("/dl/{name}.sha256"), sum.into_bytes());
        let assets: Vec<Value> = [name.clone(), format!("{name}.sha256")]
            .iter()
            .map(|n| serde_json::json!({"name": n, "browser_download_url": format!("{}/dl/{n}", self.url)}))
            .collect();
        let body = serde_json::json!({"tag_name": tag, "prerelease": tag.starts_with("sha-"), "assets": assets});
        routes.insert(
            format!("/releases/tags/{tag}"),
            body.to_string().into_bytes(),
        );
    }

    /// The image of `commit`: a base layer, the layer with
    /// `usr/local/bin/axe` (bytes `bin`), a top layer without it, and a
    /// config labelled with the commit. The manifest names the binary layer
    /// by `sha256` when given (a mismatch).
    fn publish_image(&self, commit: &str, bin: &[u8], sha256: Option<&str>) {
        let tmp = tempfile::tempdir().unwrap();
        let layer = |files: &[(&str, &[u8])]| -> Vec<u8> {
            let root = tmp.path().join("root");
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let mut args = vec![];
            for (path, bytes) in files {
                let f = root.join(path);
                std::fs::create_dir_all(f.parent().unwrap()).unwrap();
                std::fs::write(&f, bytes).unwrap();
                args.push(path.to_string());
            }
            let tar = tmp.path().join("layer.tgz");
            let ok = std::process::Command::new("tar")
                .arg("-czf")
                .arg(&tar)
                .arg("-C")
                .arg(&root)
                .args(&args)
                .status()
                .unwrap();
            assert!(ok.success());
            std::fs::read(&tar).unwrap()
        };
        let digest = |b: &[u8]| -> String {
            let hex: String = Sha256::digest(b)
                .iter()
                .map(|x| format!("{x:02x}"))
                .collect();
            format!("sha256:{hex}")
        };
        let config = serde_json::json!({
            "architecture": "amd64", "os": "linux",
            "config": {"Labels": {"org.opencontainers.image.revision": commit}},
        })
        .to_string()
        .into_bytes();
        let layers = [
            layer(&[("etc/os-release", b"base")]),
            layer(&[("usr/local/bin/axe", bin)]),
            layer(&[("etc/axe-revision", commit.as_bytes())]),
        ];
        let mut routes = self.routes.lock().unwrap();
        let mut put = |b: &[u8], name: Option<String>| -> Value {
            let d = name.unwrap_or_else(|| digest(b));
            routes.insert(format!("/v2/popodidi/axe/blobs/{d}"), b.to_vec());
            serde_json::json!({"mediaType": "x", "digest": d, "size": b.len()})
        };
        let config = put(&config, None);
        let layers: Vec<Value> = layers
            .iter()
            .enumerate()
            .map(|(i, b)| put(b, sha256.filter(|_| i == 1).map(|h| format!("sha256:{h}"))))
            .collect();
        let manifest = serde_json::json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": config, "layers": layers,
        });
        routes.insert(
            format!("/v2/popodidi/axe/manifests/sha-{commit}"),
            manifest.to_string().into_bytes(),
        );
    }

    fn requests(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

/// The binary a release ships in these tests: a wrapper that runs a copy of
/// this build saying it is `tag` (`AXE_BUILD_ARTIFACT`), so the node that
/// re-execs into it matches the server.
fn wrapper(real: &Path, tag: &str) -> Vec<u8> {
    format!(
        "#!/bin/sh\nAXE_BUILD_ARTIFACT={tag} exec {:?} \"$@\"\n",
        real.display().to_string()
    )
    .into_bytes()
}

/// [`wrapper`] for a build older than run hand-over: it refuses
/// `axe node --handoff-level`, so the node drains as before for it.
fn wrapper_without_handoff(real: &Path, tag: &str) -> Vec<u8> {
    format!(
        "#!/bin/sh\ncase \"$2\" in --handoff-level) echo 'unexpected argument' >&2; exit 2;; esac\nAXE_BUILD_ARTIFACT={tag} exec {:?} \"$@\"\n",
        real.display().to_string()
    )
    .into_bytes()
}

/// A task's runs, newest first.
fn runs(s: &Server, id: i64) -> Vec<Value> {
    get(s, &format!("/api/runs?task={id}"))
        .as_array()
        .cloned()
        .unwrap_or_default()
}

/// The pid of the worker of task `id` (`<dir>/pid-<id>`).
fn worker_pid(dir: &Path, id: i64) -> i32 {
    std::fs::read_to_string(dir.join(format!("pid-{id}")))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

fn pid_alive(pid: i32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .is_ok_and(|s| !s.rsplit_once(") ").is_some_and(|(_, r)| r.starts_with('Z')))
}

/// A worker that records its prompt and session, protects its task when
/// `<dir>/protect-<task>` exists, then waits for `<dir>/go-<task>` and marks
/// its task done.
fn setup(dir: &Path, drain_seconds: u64, node: &str, env: &[(&str, &str)]) -> Server {
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    let script = dir.join("worker.sh");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
d={dir}
for a; do p=$a; done
echo "$AXE_SESSION" >> "$d/sessions-$AXE_TASK"
echo $$ > "$d/pid-$AXE_TASK"
if [ -e "$d/protect-$AXE_TASK" ]; then "$AXE_BIN" task protect "$AXE_TASK" --note deploy; fi
touch "$d/started-$AXE_TASK"
while [ ! -e "$d/go-$AXE_TASK" ]; do sleep 0.05; done
"$AXE_BIN" task set "$AXE_TASK" --state done --note finished
"#,
            dir = dir.display()
        ),
    )
    .unwrap();
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            r#"workspace_root={dir:?}
log_dir={logs:?}
poll_seconds=1
drain_abort_seconds={drain_seconds}
[pool]
total=3
[defaults]
agents=["fixture"]
[agents.fixture]
harness = "codex"
session="preset"
cmd=["sh",{script:?},"--session-id","{{session_id}}","{{prompt}}"]
resume_cmd=["sh",{script:?},"--resume","{{session_id}}","{{prompt}}"]
[node]
{node}
"#,
            dir = dir.to_str().unwrap(),
            logs = dir.join("logs").to_str().unwrap(),
            script = script.to_str().unwrap()
        ),
    )
    .unwrap();
    Server::start_with(dir, &cfg, Some(TOKEN), &[], env)
}

/// A node running from `<dir>/bin/axe`, a copy of this build, its stderr
/// in `<dir>/node.log`; killed on drop.
struct Node {
    child: Child,
    exe: PathBuf,
    log: PathBuf,
}

impl Node {
    fn start(s: &Server, dir: &Path, releases: &str) -> Node {
        let exe = dir.join("bin/axe");
        std::fs::copy(BIN, &exe).unwrap();
        let log = dir.join("node.log");
        let mut c = s.node_cmd(
            &exe,
            &[],
            &[
                ("AXE_RELEASE_API", releases),
                ("AXE_IMAGE_REGISTRY", releases),
            ],
        );
        c.stdout(std::fs::File::create(dir.join("node.out")).unwrap())
            .stderr(std::fs::File::create(&log).unwrap());
        let child = spawn(&mut c);
        Node { child, exe, log }
    }

    fn alive(&mut self) -> bool {
        self.child.try_wait().unwrap().is_none()
    }

    fn log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    fn stop(mut self) {
        unsafe {
            libc::kill(self.child.id() as i32, libc::SIGTERM);
        }
        let status = self.child.wait().unwrap();
        assert!(status.success(), "node stop: {status:?}\n{}", self.log());
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Spawns `c`, retrying while another test still has a fresh copy of the
/// binary open for writing (ETXTBSY).
fn spawn(c: &mut std::process::Command) -> Child {
    for _ in 0..50 {
        match c.spawn() {
            Err(e) if e.raw_os_error() == Some(26) => std::thread::sleep(Duration::from_millis(50)),
            r => return r.unwrap(),
        }
    }
    panic!("binary stayed busy");
}

/// A read past any raised `min_protocol`.
fn get(s: &Server, path: &str) -> Value {
    s.request(path)
        .set(axe::version::PROTOCOL_HEADER, "999")
        .call()
        .unwrap()
        .into_json()
        .unwrap()
}

fn task(s: &Server, id: i64) -> Value {
    get(s, &format!("/api/tasks/{id}"))
}

fn kinds(s: &Server, id: i64, kind: &str) -> usize {
    get(s, &format!("/api/tasks/{id}/events"))
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == kind)
        .count()
}

fn add(s: &Server, title: &str) {
    s.ok(&[
        "task",
        "add",
        "--owner",
        common::OWNER,
        "--label",
        "p",
        "--title",
        title,
    ]);
}

/// Adds a task past a raised `min_protocol` (the test's own CLI is below it).
fn add_raw(s: &Server, title: &str) {
    common::seed_owner_bot(&s.db, common::OWNER);
    let r = ureq::post(&format!("{}/api/tasks", s.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .set(axe::version::PROTOCOL_HEADER, "999")
        .send_json(serde_json::json!({"title": title, "labels": ["p"], "actor": "human", "owner": common::OWNER}));
    assert!(r.is_ok(), "{r:?}");
}

fn node_build(s: &Server) -> String {
    get(s, "/api/node")["build"]["artifact"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

/// The real binary the release's wrapper runs.
fn real(dir: &Path) -> PathBuf {
    let real = dir.join("bin/real-axe");
    std::fs::copy(BIN, &real).unwrap();
    real
}

/// `match` to a build that does not adopt runs (older than hand-over): the
/// server's build differs, so the node fetches it while its run goes on,
/// drains waiting for that run (`upgrade_abort_unprotected` off), swaps
/// (keeping `axe.previous`), re-execs in place and claims again.
#[test]
fn match_upgrades_to_the_server_build_after_its_runs_finish() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    releases.publish(SERVER, &wrapper_without_handoff(&real(dir), SERVER), None);
    add(&s, "long");
    let mut node = Node::start(&s, dir, &releases.url);
    wait_for("run 1", || dir.join("started-1").exists());
    let pid = node.child.id();
    std::fs::write(&gate, "").unwrap();
    wait_for("the upgrade drain", || node.log().contains("draining"));
    add(&s, "next");
    // Past the drain deadline the unprotected run still lives: the upgrade
    // drain waits for every run, and claims nothing new.
    std::thread::sleep(Duration::from_secs(3));
    assert!(node.alive(), "{}", node.log());
    assert_eq!(task(&s, 1)["state"], "in_progress");
    assert_eq!(task(&s, 2)["state"], "pending");
    assert_eq!(kinds(&s, 1, "run_interrupted"), 0);
    let reason = get(&s, "/api/admission")["reason"].clone();
    assert!(
        reason
            .as_str()
            .unwrap_or("")
            .contains(&format!("-> {SERVER}")),
        "{reason}"
    );

    std::fs::write(dir.join("go-1"), "").unwrap();
    wait_for("the new build to register", || node_build(&s) == SERVER);
    wait_for("run 2 on the new build", || dir.join("started-2").exists());
    assert!(node.alive(), "{}", node.log());
    assert_eq!(node.child.id(), pid, "re-exec in place keeps the process");
    assert_eq!(task(&s, 1)["state"], "done");
    assert_eq!(task(&s, 1)["runs"], 1);
    // The old binary is kept beside the new one.
    let prev = dir.join("bin/axe.previous");
    assert_eq!(
        std::fs::metadata(&prev).unwrap().len(),
        std::fs::metadata(BIN).unwrap().len()
    );
    assert_eq!(
        std::fs::read(&node.exe).unwrap(),
        wrapper_without_handoff(&dir.join("bin/real-axe"), SERVER)
    );
    let log = node.log();
    assert!(
        log.contains(&format!("fetched and verified {SERVER}")),
        "{log}"
    );
    assert!(log.contains("does not adopt live task runs"), "{log}");
    assert!(log.contains(&format!("-> {SERVER}")), "{log}");
    assert!(log.contains("upgraded sha-"), "{log}");
    assert!(
        releases
            .requests()
            .contains(&format!("/v2/popodidi/axe/manifests/{SERVER}")),
        "{:?}",
        releases.requests()
    );
    std::fs::write(dir.join("go-2"), "").unwrap();
    wait_for("task 2 done", || task(&s, 2)["state"] == "done");
    node.stop();
}

/// A new build that fails its start check (here: it refuses this node's
/// config) is never left in place: the node re-execs the old binary, which
/// reports the failure, does not fetch that build again and goes on
/// working. (Restoring `axe.previous` after a swap: `self_upgrade` unit
/// tests.)
#[test]
fn a_failed_start_check_keeps_the_old_binary() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    std::fs::write(&gate, "").unwrap();
    let releases = Releases::start(gate);
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    let broken = format!(
        "#!/bin/sh\ncase \"$1\" in config) echo 'unknown field' >&2; exit 1;; esac\nAXE_BUILD_ARTIFACT={SERVER} exec {:?} \"$@\"\n",
        real(dir).display().to_string()
    );
    releases.publish(SERVER, broken.as_bytes(), None);
    let mut node = Node::start(&s, dir, &releases.url);
    let pid = node.child.id();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !node.log().contains("not trying") {
        assert!(Instant::now() < deadline, "no rollback:\n{}", node.log());
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(node.alive(), "{}", node.log());
    assert_eq!(node.child.id(), pid);
    assert_eq!(
        std::fs::read(&node.exe).unwrap(),
        std::fs::read(BIN).unwrap(),
        "the old binary is back"
    );
    add(&s, "after");
    wait_for("a run on the old build", || dir.join("started-1").exists());
    assert_ne!(node_build(&s), SERVER);
    std::fs::write(dir.join("go-1"), "").unwrap();
    wait_for("task 1 done", || task(&s, 1)["state"] == "done");
    let fetches = releases
        .requests()
        .iter()
        .filter(|p| p.starts_with("/token"))
        .count();
    assert_eq!(fetches, 1, "{:?}", releases.requests());
    let log = node.log();
    assert!(log.contains("refuses this node's config"), "{log}");
    node.stop();
}

/// `breaking` below the server's `min_protocol`: the 426 pauses the node
/// (it stays up), it upgrades to the server's build, and after the re-exec
/// it is still paused (this test's release is the same protocol level) and
/// does not fetch the same build again.
#[test]
fn breaking_upgrades_on_426_and_never_exits() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let min = (PROTOCOL + 1).to_string();
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"breaking\"",
        &[("AXE_BUILD_ARTIFACT", SERVER), ("AXE_MIN_PROTOCOL", &min)],
    );
    releases.publish(SERVER, &wrapper(&real(dir), SERVER), None);
    add_raw(&s, "work");
    let mut node = Node::start(&s, dir, &releases.url);
    wait_for("the pause", || {
        node.log().contains(&format!(
            "server needs protocol >= {min}, this node is {PROTOCOL}"
        ))
    });
    assert!(node.alive());
    std::fs::write(&gate, "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    while node_build(&s) != SERVER {
        assert!(Instant::now() < deadline, "no upgrade:\n{}", node.log());
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_secs(3));
    assert!(node.alive(), "{}", node.log());
    assert_eq!(
        task(&s, 1)["state"],
        "pending",
        "a paused node claims nothing"
    );
    assert!(!dir.join("started-1").exists());
    let fetches = releases
        .requests()
        .iter()
        .filter(|p| p.starts_with("/token"))
        .count();
    assert_eq!(fetches, 1, "{:?}", releases.requests());
    assert!(dir.join("bin/axe.previous").exists());
    node.stop();
}

/// `off` below `min_protocol`: the node pauses, keeps its run, fetches
/// nothing and says why once a minute (not every tick).
#[test]
fn off_pauses_keeps_its_run_and_fetches_nothing() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    std::fs::write(&gate, "").unwrap();
    let releases = Releases::start(gate);
    let min = (PROTOCOL + 1).to_string();
    let s = setup(dir, 1, "", &[("AXE_MIN_PROTOCOL", &min)]);
    add_raw(&s, "work");
    let mut node = Node::start(&s, dir, &releases.url);
    let line = format!("server needs protocol >= {min}, this node is {PROTOCOL}: run axe upgrade");
    let deadline = Instant::now() + Duration::from_secs(20);
    while !node.log().contains(&line) {
        assert!(Instant::now() < deadline, "no pause:\n{}", node.log());
        std::thread::sleep(Duration::from_millis(50));
    }
    std::thread::sleep(Duration::from_secs(5));
    assert!(node.alive(), "{}", node.log());
    assert_eq!(node.log().matches(&line).count(), 1, "{}", node.log());
    assert_eq!(task(&s, 1)["state"], "pending");
    assert!(releases.requests().is_empty(), "{:?}", releases.requests());
    let a = get(&s, "/api/admission");
    assert_eq!(a["admitting"], false, "{a}");
    assert!(a["reason"].as_str().unwrap().contains(&line), "{a}");
    assert_eq!(get(&s, "/api/node")["auto_upgrade"], "off");
    node.stop();
}

/// `upgrade_abort_unprotected = true`, to a build that does not adopt
/// runs: at the drain deadline the unprotected run is aborted (back to pending, its session and budget
/// kept) while the protected one is waited for; both finish on the new build.
#[test]
fn abort_unprotected_cuts_unprotected_runs_and_waits_for_protected_ones() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"\nupgrade_abort_unprotected = true",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    releases.publish(SERVER, &wrapper_without_handoff(&real(dir), SERVER), None);
    std::fs::write(dir.join("protect-1"), "").unwrap();
    add(&s, "deploy");
    add(&s, "plain");
    let mut node = Node::start(&s, dir, &releases.url);
    wait_for("both runs", || {
        dir.join("started-1").exists() && dir.join("started-2").exists()
    });
    wait_for("protection", || kinds(&s, 1, "protected") == 1);
    std::fs::remove_file(dir.join("started-2")).unwrap();
    std::fs::write(&gate, "").unwrap();
    wait_for("the abort", || task(&s, 2)["state"] == "pending");
    std::thread::sleep(Duration::from_secs(2));
    assert!(node.alive(), "{}", node.log());
    assert_eq!(task(&s, 1)["state"], "in_progress");
    assert_eq!(kinds(&s, 2, "run_interrupted"), 1);
    assert_eq!(
        task(&s, 2)["runs"],
        0,
        "an upgrade abort spends no run budget"
    );
    assert!(
        !dir.join("started-2").exists(),
        "nothing claimed while draining"
    );

    std::fs::write(dir.join("go-1"), "").unwrap();
    wait_for("the new build", || node_build(&s) == SERVER);
    wait_for("run 2 resumed", || dir.join("started-2").exists());
    let sessions: Vec<String> = std::fs::read_to_string(dir.join("sessions-2"))
        .unwrap()
        .lines()
        .map(String::from)
        .collect();
    assert_eq!(sessions.len(), 2);
    assert_eq!(
        sessions[0], sessions[1],
        "the aborted run resumes its session"
    );
    std::fs::write(dir.join("go-2"), "").unwrap();
    wait_for("task 2 done", || task(&s, 2)["state"] == "done");
    assert_eq!(task(&s, 1)["state"], "done");
    node.stop();
}

/// `match` to a build that adopts runs: the upgrade does not wait for live
/// task runs (even with `upgrade_abort_unprotected` and a drain deadline
/// long past): the node re-execs in place while they run, the new build
/// adopts them, and each ends on its own exit (`end_reason` `exit`), never
/// interrupted, its budget spent once. A protected run carries over too.
#[test]
fn match_upgrade_hands_live_runs_over_to_the_new_build() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"\nupgrade_abort_unprotected = true",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    releases.publish(SERVER, &wrapper(&real(dir), SERVER), None);
    std::fs::write(dir.join("protect-2"), "").unwrap();
    add(&s, "plain");
    add(&s, "deploy");
    let mut node = Node::start(&s, dir, &releases.url);
    wait_for("both runs", || {
        dir.join("started-1").exists() && dir.join("started-2").exists()
    });
    wait_for("protection", || kinds(&s, 2, "protected") == 1);
    let pid = node.child.id();
    let workers = [worker_pid(dir, 1), worker_pid(dir, 2)];
    std::fs::write(&gate, "").unwrap();
    wait_for("the new build to register", || node_build(&s) == SERVER);
    wait_for("the adoption", || {
        node.log().matches("adopted run").count() == 2
    });
    // Past the drain deadline: nothing was aborted, both still run.
    std::thread::sleep(Duration::from_secs(2));
    assert!(node.alive(), "{}", node.log());
    assert_eq!(node.child.id(), pid, "re-exec in place keeps the process");
    for (i, w) in workers.iter().enumerate() {
        let id = i as i64 + 1;
        assert!(pid_alive(*w), "worker {id} lives on\n{}", node.log());
        assert_eq!(task(&s, id)["state"], "in_progress");
        assert!(runs(&s, id)[0]["ended_at"].is_null(), "{:?}", runs(&s, id));
    }
    // The new build claims again while they run (`[pool] total` 3).
    add(&s, "next");
    wait_for("run 3 on the new build", || dir.join("started-3").exists());

    std::fs::write(dir.join("go-1"), "").unwrap();
    std::fs::write(dir.join("go-2"), "").unwrap();
    wait_for("both done", || {
        task(&s, 1)["state"] == "done" && task(&s, 2)["state"] == "done"
    });
    for id in [1, 2] {
        wait_for("the run to end", || !runs(&s, id)[0]["ended_at"].is_null());
        let r = runs(&s, id);
        assert_eq!(r.len(), 1, "one run: {r:?}");
        assert_eq!(r[0]["end_reason"], "exit", "{r:?}");
        assert_eq!(r[0]["exit_code"], 0, "{r:?}");
        assert_eq!(kinds(&s, id, "run_interrupted"), 0);
        assert_eq!(task(&s, id)["runs"], 1, "budget spent once, no refund");
        let sessions = std::fs::read_to_string(dir.join(format!("sessions-{id}"))).unwrap();
        assert_eq!(sessions.lines().count(), 1, "never restarted");
    }
    let log = node.log();
    assert!(
        log.contains("live task runs carry over the upgrade"),
        "{log}"
    );
    assert!(log.contains("carries over the upgrade"), "{log}");
    assert!(!log.contains("aborted by rollout drain"), "{log}");
    std::fs::write(dir.join("go-3"), "").unwrap();
    wait_for("task 3 done", || task(&s, 3)["state"] == "done");
    node.stop();
}

/// A hand-over the new process cannot take (here its build does not
/// re-exec in place, so the runs are not its children) falls back to the
/// drain abort: the handed run is killed and goes back to pending in its
/// session with its budget refunded, then resumes on the new build.
#[test]
fn a_failed_adoption_falls_back_to_the_drain_abort() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    // No `exec`: the new node is the wrapper shell's child, not the process
    // that spawned the runs. Its pid goes to `inner.pid`.
    let forking = format!(
        "#!/bin/sh\nAXE_BUILD_ARTIFACT={SERVER} {:?} \"$@\" &\necho $! > {:?}\nwait\n",
        real(dir).display().to_string(),
        dir.join("inner.pid").display().to_string()
    );
    releases.publish(SERVER, forking.as_bytes(), None);
    add(&s, "long");
    let node = Node::start(&s, dir, &releases.url);
    wait_for("run 1", || dir.join("started-1").exists());
    let first = worker_pid(dir, 1);
    std::fs::remove_file(dir.join("started-1")).unwrap();
    std::fs::write(&gate, "").unwrap();
    wait_for("the new build to register", || node_build(&s) == SERVER);
    wait_for("run 1 resumed", || dir.join("started-1").exists());
    wait_for("the handed worker to end", || !pid_alive(first));
    let r = runs(&s, 1);
    assert_eq!(r.len(), 2, "{r:?}");
    assert_eq!(r[1]["end_reason"], "drain", "{r:?}");
    assert_eq!(kinds(&s, 1, "run_interrupted"), 1);
    let sessions: Vec<String> = std::fs::read_to_string(dir.join("sessions-1"))
        .unwrap()
        .lines()
        .map(String::from)
        .collect();
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0], sessions[1], "it resumes its session");
    assert!(node.log().contains("not adopted"), "{}", node.log());
    std::fs::write(dir.join("go-1"), "").unwrap();
    wait_for("task 1 done", || task(&s, 1)["state"] == "done");
    assert_eq!(task(&s, 1)["runs"], 1, "the aborted run was refunded");
    let inner: i32 = std::fs::read_to_string(dir.join("inner.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    unsafe {
        libc::kill(inner, libc::SIGTERM);
    }
    wait_for("the inner node to stop", || !pid_alive(inner));
    drop(node);
}

/// A build that fails its start check (it refuses this node's config) with
/// runs handed to it gives them back: the old binary, re-exec'd, adopts
/// them and they finish there.
#[test]
fn a_failed_start_check_gives_the_runs_back_to_the_old_build() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    let releases = Releases::start(gate.clone());
    let s = setup(
        dir,
        1,
        "auto_upgrade = \"match\"",
        &[("AXE_BUILD_ARTIFACT", SERVER)],
    );
    let broken = format!(
        "#!/bin/sh\ncase \"$1\" in config) echo 'unknown field' >&2; exit 1;; esac\nAXE_BUILD_ARTIFACT={SERVER} exec {:?} \"$@\"\n",
        real(dir).display().to_string()
    );
    releases.publish(SERVER, broken.as_bytes(), None);
    add(&s, "long");
    let mut node = Node::start(&s, dir, &releases.url);
    wait_for("run 1", || dir.join("started-1").exists());
    let worker = worker_pid(dir, 1);
    std::fs::write(&gate, "").unwrap();
    wait_for("the rollback", || node.log().contains("not trying"));
    wait_for("the adoption", || node.log().contains("adopted run"));
    assert!(node.alive(), "{}", node.log());
    assert!(pid_alive(worker), "{}", node.log());
    assert_eq!(task(&s, 1)["state"], "in_progress");
    std::fs::write(dir.join("go-1"), "").unwrap();
    wait_for("task 1 done", || task(&s, 1)["state"] == "done");
    wait_for("the run to end", || !runs(&s, 1)[0]["ended_at"].is_null());
    let r = runs(&s, 1);
    assert_eq!(r.len(), 1, "{r:?}");
    assert_eq!(r[0]["end_reason"], "exit", "{r:?}");
    assert_eq!(kinds(&s, 1, "run_interrupted"), 0);
    node.stop();
}

/// The fetch (`upgrade::stage`) of a `sha-<commit>` image and of a `v<tag>`
/// release; a digest mismatch, a missing (pruned) image or release and an
/// image labelled with another commit fail without leaving anything behind.
#[test]
fn stage_fetches_and_verifies_sha_images_and_tag_releases() {
    let t = tempfile::tempdir().unwrap();
    let dir = t.path();
    let gate = dir.join("release-open");
    std::fs::write(&gate, "").unwrap();
    let releases = Releases::start(gate);
    // Only this test sets it in this process; the nodes above get theirs
    // on their command.
    std::env::set_var("AXE_RELEASE_API", &releases.url);
    std::env::set_var("AXE_IMAGE_REGISTRY", &releases.url);
    let exe = dir.join("axe");
    std::fs::write(&exe, "old").unwrap();
    let script = b"#!/bin/sh\necho axe 9.9.9\n".to_vec();
    for tag in [SERVER, "v9.9.9"] {
        releases.publish(tag, &script, None);
        let staged = axe::upgrade::stage(tag, &exe).unwrap();
        assert_eq!(staged, dir.join(format!(".axe-upgrade-{tag}/axe")));
        assert_eq!(std::fs::read(&staged).unwrap(), script);
        assert_eq!(std::fs::read_to_string(&exe).unwrap(), "old");
        std::fs::remove_dir_all(staged.parent().unwrap()).unwrap();
    }
    for bad in ["sha-badbad0000000000000000000000000000000000", "v9.9.8"] {
        releases.publish(bad, &script, Some(&"0".repeat(64)));
        let e = axe::upgrade::stage(bad, &exe).unwrap_err();
        assert!(format!("{e:#}").contains("checksum mismatch"), "{e:#}");
        assert!(!dir.join(format!(".axe-upgrade-{bad}")).exists());
    }
    let pruned = "sha-0000000000000000000000000000000000000000";
    let e = axe::upgrade::stage(pruned, &exe).unwrap_err();
    assert!(
        format!("{e:#}").contains(&format!("no build {pruned}")),
        "{e:#}"
    );
    let e = axe::upgrade::stage("v0.0.1", &exe).unwrap_err();
    assert!(format!("{e:#}").contains("no release v0.0.1"), "{e:#}");
    // A tag that points at another commit's image.
    let other = "sha-0ther0000000000000000000000000000000000";
    let e = axe::upgrade::stage(other, &exe).unwrap_err();
    assert!(format!("{e:#}").contains("does not name a commit"), "{e:#}");
    let moved = "1111111111111111111111111111111111111111";
    releases.publish(&format!("sha-{moved}"), &script, None);
    let m = format!("/v2/popodidi/axe/manifests/sha-{moved}");
    let body = releases.routes.lock().unwrap()[&m].clone();
    let relabelled = "2222222222222222222222222222222222222222";
    releases
        .routes
        .lock()
        .unwrap()
        .insert(format!("/v2/popodidi/axe/manifests/sha-{relabelled}"), body);
    let e = axe::upgrade::stage(&format!("sha-{relabelled}"), &exe).unwrap_err();
    assert!(
        format!("{e:#}").contains(&format!("labelled revision \"{moved}\"")),
        "{e:#}"
    );
    assert_eq!(std::fs::read_to_string(&exe).unwrap(), "old");
    // Anonymous sign-in happened once per fetch: the token, then the manifest.
    assert!(
        releases
            .requests()
            .iter()
            .any(|p| p.starts_with("/token?scope=repository:popodidi/axe:pull&service=stub")),
        "{:?}",
        releases.requests()
    );
}

/// The CLI on a 426: the hint and exit 2.
#[test]
fn cli_prints_the_upgrade_hint_and_exits_2_on_426() {
    let t = tempfile::tempdir().unwrap();
    let min = (PROTOCOL + 1).to_string();
    let s = setup(t.path(), 1, "", &[("AXE_MIN_PROTOCOL", &min)]);
    let out = s.run(&["task", "list"]);
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        err.contains(&format!("server needs protocol >= {min}; run: axe upgrade")),
        "{err}"
    );
}
