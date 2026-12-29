//! `axe mono` (server and node in one process) and `--no-auth` (task 2992).
mod common;

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use common::{die_with_parent, server_cmd, ChildGuard, BIN, TOKEN};

/// An `axe mono` in a fresh HOME with no config: its portal URL, the child
/// and its stdout lines up to the URL.
struct Mono {
    url: String,
    child: Child,
    head: Vec<String>,
}

fn mono(home: &Path, args: &[&str]) -> Mono {
    use std::os::unix::fs::PermissionsExt as _;
    // Every harness CLI is a signed-out stub, so the node probes no real login.
    let stubs = home.join("stubs");
    std::fs::create_dir_all(&stubs).unwrap();
    for h in axe::harness::HARNESSES {
        let stub = stubs.join(h.bin);
        std::fs::write(&stub, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut cmd = Command::new(BIN);
    cmd.arg("mono")
        .args(args)
        .env_clear()
        .env("HOME", home)
        .env("DO_NOT_TRACK", "1")
        .env("PATH", format!("{}:/usr/bin:/bin", stubs.display()))
        .current_dir(home)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Where a coverage build counts (scripts/ci_test_map.py).
    if let Some(profile) = std::env::var_os("LLVM_PROFILE_FILE") {
        cmd.env("LLVM_PROFILE_FILE", profile);
    }
    die_with_parent(&mut cmd);
    let mut child = ChildGuard::new(cmd.spawn().unwrap());
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut head = Vec::new();
    let url = loop {
        let mut line = String::new();
        assert!(
            out.read_line(&mut line).unwrap() > 0,
            "mono exited: {head:?}"
        );
        let line = line.trim().to_string();
        head.push(line.clone());
        if let Some(u) = line.strip_prefix("axe mono: portal at ") {
            break u.to_string();
        }
    };
    // Sign-in line (auth mode) comes right after the URL.
    let auth = args.contains(&"--auth")
        || (args.iter().any(|a| a.starts_with("0.0.0.0")) && !args.contains(&"--no-auth"));
    if auth {
        let mut line = String::new();
        out.read_line(&mut line).unwrap();
        head.push(line.trim().to_string());
    }
    // Keep draining stdout so the process never blocks on a full pipe.
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut out, &mut std::io::sink());
    });
    Mono {
        url,
        child: child.into_inner(),
        head,
    }
}

impl Mono {
    /// Waits until the node is connected (an interrupt during its start is
    /// not what these tests check).
    fn wait_node(&self, token: Option<&str>) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            let mut r = ureq::get(&format!("{}/api/dispatcher", self.url));
            if let Some(t) = token {
                r = r.set("Authorization", &format!("Bearer {t}"));
            }
            let v: serde_json::Value = r.call().unwrap().into_json().unwrap();
            if v["connected"] == true {
                return;
            }
            assert!(std::time::Instant::now() < deadline, "no node: {v}");
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    }

    /// SIGINT, then the exit status and stderr.
    fn interrupt(mut self) -> (std::process::ExitStatus, String) {
        let pid = self.child.id().to_string();
        assert!(Command::new("kill")
            .args(["-INT", &pid])
            .status()
            .unwrap()
            .success());
        let status = self.child.wait().unwrap();
        let mut err = String::new();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_string(&mut err)
            .unwrap();
        (status, err)
    }
}

impl Drop for Mono {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn add_task(url: &str, token: Option<&str>) -> Result<u16, u16> {
    let post = |path: &str, body: serde_json::Value| {
        let mut r = ureq::post(&format!("{url}{path}"));
        if let Some(t) = token {
            r = r.set("Authorization", &format!("Bearer {t}"));
        }
        match r.send_json(body) {
            Ok(resp) => Ok(resp.status()),
            Err(ureq::Error::Status(code, _)) => Err(code),
            Err(e) => panic!("{e}"),
        }
    };
    // The first bot comes before any work: it owns the task (task 3390).
    match post("/api/bots", serde_json::json!({"bot": {"name": "cos"}})) {
        Err(401) => return Err(401),
        Ok(_) | Err(400 | 409) => {}
        other => panic!("bot add: {other:?}"),
    }
    post(
        "/api/tasks",
        serde_json::json!({"labels": ["demo"], "title": "from mono test", "owner": "bot:cos"}),
    )
}

#[test]
fn mono_on_loopback_needs_no_sign_in_and_stops_on_ctrl_c() {
    let d = tempfile::tempdir().unwrap();
    // A token file exists, as after a split setup: loopback mono ignores it.
    let token = d.path().join(".config/axe/token");
    std::fs::create_dir_all(token.parent().unwrap()).unwrap();
    std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
    let m = mono(d.path(), &["--listen", "127.0.0.1:0"]);
    assert!(
        m.head.iter().any(|l| l.contains("built-in defaults")),
        "{:?}",
        m.head
    );
    assert_eq!(add_task(&m.url, None), Ok(201));
    let session: serde_json::Value = ureq::get(&format!("{}/api/session", m.url))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(session["read"], true);
    let config: serde_json::Value = ureq::get(&format!("{}/api/config", m.url))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(config["auth"], false);
    // Loopback with no `[server] domain`: `localhost:<port>` is the domain,
    // so the portal, blob links and tunnels have working local URLs.
    let port = m.url.rsplit_once(':').unwrap().1.to_string();
    assert_eq!(m.url, format!("http://localhost:{port}"));
    assert_eq!(
        config["config"]["server"]["domain"],
        format!("localhost:{port}")
    );
    let f = d.path().join("a.txt");
    std::fs::write(&f, "hi").unwrap();
    let up: serde_json::Value = ureq::post(&format!("{}/api/blobs", m.url))
        .set("Content-Type", "text/plain")
        .send_bytes(b"hi")
        .unwrap()
        .into_json()
        .unwrap();
    let sha = up["sha256"].as_str().unwrap();
    let link: serde_json::Value = ureq::post(&format!("{}/api/blobs/{sha}/link", m.url))
        .send_json(serde_json::json!({"ttl": 60}))
        .unwrap()
        .into_json()
        .unwrap();
    let url = link["url"].as_str().unwrap();
    assert!(
        url.starts_with(&format!("http://b.localhost:{port}/b/{sha}?")),
        "{url}"
    );
    m.wait_node(None);
    let (status, err) = m.interrupt();
    assert!(status.success(), "{status:?}: {err}");
}

#[test]
fn mono_auth_writes_a_token_and_requires_it() {
    let d = tempfile::tempdir().unwrap();
    let m = mono(d.path(), &["--listen", "127.0.0.1:0", "--auth"]);
    let token = std::fs::read_to_string(d.path().join(".config/axe/token")).unwrap();
    assert!(
        m.head
            .iter()
            .any(|l| l.starts_with("axe mono: sign in once at http")),
        "{:?}",
        m.head
    );
    assert_eq!(add_task(&m.url, None), Err(401));
    assert_eq!(add_task(&m.url, Some(token.trim())), Ok(201));
    m.wait_node(Some(token.trim()));
    let (status, err) = m.interrupt();
    assert!(status.success(), "{status:?}: {err}");
}

#[test]
fn mono_off_loopback_requires_auth_unless_no_auth_which_warns() {
    let d = tempfile::tempdir().unwrap();
    let m = mono(d.path(), &["--listen", "0.0.0.0:0"]);
    // Off loopback no `localhost` domain is assumed: others reach it by
    // address.
    assert!(m.url.starts_with("http://127.0.0.1:"), "{}", m.url);
    assert_eq!(add_task(&m.url, None), Err(401));
    let token = std::fs::read_to_string(d.path().join(".config/axe/token")).unwrap();
    m.wait_node(Some(token.trim()));
    let (status, err) = m.interrupt();
    assert!(status.success(), "{status:?}: {err}");
    assert!(!err.contains("NO AUTH"), "{err}");

    let d = tempfile::tempdir().unwrap();
    let m = mono(d.path(), &["--listen", "0.0.0.0:0", "--no-auth"]);
    assert_eq!(add_task(&m.url, None), Ok(201));
    m.wait_node(None);
    let (status, err) = m.interrupt();
    assert!(status.success(), "{status:?}: {err}");
    assert!(err.contains("WARNING: NO AUTH on 0.0.0.0:"), "{err}");
}

#[test]
fn server_no_auth_flag_and_config_key_skip_the_token() {
    for (args, config) in [
        (vec!["--no-auth"], ""),
        (vec![], "[server]\nno_auth = true\n"),
        (vec![], ""),
    ] {
        let d = tempfile::tempdir().unwrap();
        let cfg = d.path().join("config.toml");
        std::fs::write(&cfg, config).unwrap();
        let token = d.path().join("token");
        std::fs::write(&token, format!("{TOKEN}\n")).unwrap();
        let mut a = vec!["--listen", "127.0.0.1:0"];
        a.extend(&args);
        let db = d.path().join("t.db");
        let mut child = ChildGuard::new(
            server_cmd(&db, &cfg, &token, &a)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let mut line = String::new();
        BufReader::new(child.stdout.as_mut().unwrap())
            .read_line(&mut line)
            .unwrap();
        let url = line
            .trim()
            .strip_prefix("axe server listening on ")
            .unwrap();
        // The token file is no credential: TOKEN is the owner's API key.
        common::seed_keys(&db, Some(TOKEN));
        let open = !args.is_empty() || !config.is_empty();
        let want = if open { Ok(201) } else { Err(401) };
        assert_eq!(add_task(url, None), want, "{args:?} {config:?}");
        assert_eq!(add_task(url, Some(TOKEN)), Ok(201));
        let _ = child.kill();
        let _ = child.wait();
    }
}
