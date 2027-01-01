//! `axe doc show` downloads a doc's body only when it changed: the CLI names
//! the content it holds (`?have=`), the server leaves that body out, and what
//! is printed stays the same (`doc_cache.rs`, `doc_ops.rs`).
mod common;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::Output;
use std::sync::{Arc, Mutex};

use common::{Server, TOKEN};
use serde_json::{json, Value};

/// One read of a doc as it passed the proxy.
#[derive(Clone, Debug)]
struct Seen {
    target: String,
    /// The bytes of the reply, head included.
    bytes: usize,
}

/// A proxy before the server that notes each doc read.
struct Proxy {
    url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Proxy {
    /// `old`: the server behind it does not know `have` (v0.19 and before).
    fn new(srv: &Server, old: bool) -> Proxy {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let to = srv.url.trim_start_matches("http://").to_string();
        let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
        let log = Arc::clone(&seen);
        std::thread::spawn(move || {
            for client in listener.incoming().flatten() {
                let (to, log) = (to.clone(), Arc::clone(&log));
                std::thread::spawn(move || relay(client, &to, old, &log));
            }
        });
        Proxy { url, seen }
    }

    fn take(&self) -> Vec<Seen> {
        std::mem::take(&mut self.seen.lock().unwrap())
    }
}

/// Passes on one GET and its reply, then closes.
fn relay(mut client: TcpStream, to: &str, old: bool, log: &Mutex<Vec<Seen>>) {
    let (mut head, mut b) = (Vec::new(), [0; 1]);
    while !head.ends_with(b"\r\n\r\n") {
        match client.read(&mut b) {
            Ok(1) => head.push(b[0]),
            _ => return,
        }
    }
    let head = String::from_utf8(head).unwrap();
    let target = head.split(' ').nth(1).unwrap().to_string();
    let mut sent = head.replacen("\r\n", "\r\nConnection: close\r\n", 1);
    if let (true, Some(at)) = (old, target.find("&have=")) {
        sent = sent.replacen(&target, &target[..at], 1);
    }
    let mut server = TcpStream::connect(to).unwrap();
    server.write_all(sent.as_bytes()).unwrap();
    let mut reply = Vec::new();
    let _ = server.read_to_end(&mut reply);
    if target.starts_with("/api/docs/file") {
        let bytes = reply.len();
        log.lock().unwrap().push(Seen { target, bytes });
    }
    let _ = client.write_all(&reply);
}

struct Rig {
    srv: Server,
    proxy: Proxy,
    dir: tempfile::TempDir,
}

impl Rig {
    fn new(old: bool) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let srv = Server::start(dir.path());
        let proxy = Proxy::new(&srv, old);
        Rig { srv, proxy, dir }
    }

    fn set(&self, body: Value) -> Value {
        ureq::post(&format!("{}/api/docs", self.srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(body)
            .unwrap()
            .into_json()
            .unwrap()
    }

    /// `axe doc show ARGS` with `token`, through the proxy.
    fn show_as(&self, token: &str, args: &[&str]) -> Output {
        let args = [&["doc", "show"], args].concat();
        self.srv
            .cli(&args)
            .env("AXE_SERVER", &self.proxy.url)
            .env("AXE_TOKEN", token)
            .output()
            .unwrap()
    }

    /// What `axe doc show ARGS` prints, and the one read it made.
    fn show(&self, args: &[&str]) -> (String, Seen) {
        let out = self.show_as(TOKEN, args);
        assert!(out.status.success(), "{args:?}: {out:?}");
        assert!(out.stderr.is_empty(), "{args:?}: {out:?}");
        let seen = self.proxy.take();
        assert_eq!(seen.len(), 1, "{seen:?}");
        (String::from_utf8(out.stdout).unwrap(), seen[0].clone())
    }

    fn cache(&self) -> PathBuf {
        self.dir.path().join("client-logs/.docs")
    }

    fn files(&self) -> Vec<PathBuf> {
        let dir = std::fs::read_dir(self.cache()).unwrap();
        dir.map(|e| e.unwrap().path()).collect()
    }
}

/// A body of `n` bytes that gzip does not make small.
fn noise(seed: u64, n: usize) -> String {
    let mut x = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
    let mut next = || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        char::from(b'0' + (x % 75) as u8)
    };
    (0..n).map(|_| next()).collect()
}

const SMALL: usize = 800;

#[test]
fn an_unchanged_doc_is_not_downloaded_again() {
    let r = Rig::new(false);
    let (one, two) = (noise(1, 20_000), noise(2, 20_000));
    let v1 = r.set(json!({"path": "a/b-c.md", "content": one}));

    let (out, seen) = r.show(&["a/b-c.md"]);
    assert_eq!(out, one);
    assert!(
        seen.bytes > 10_000 && !seen.target.contains("have="),
        "{seen:?}"
    );
    let (out, seen) = r.show(&["a/b-c.md"]);
    assert_eq!(out, one);
    assert!(
        seen.bytes < SMALL && seen.target.contains("have="),
        "{seen:?}"
    );

    // `--json` and `--output` are those of a first read.
    let (kept, seen) = r.show(&["a/b-c.md", "--json"]);
    assert!(seen.bytes < SMALL, "{seen:?}");
    std::fs::remove_dir_all(r.cache()).unwrap();
    assert_eq!(r.show(&["a/b-c.md", "--json"]).0, kept);
    let to = r.dir.path().join("out.md");
    let (out, seen) = r.show(&["a/b-c.md", "--output", to.to_str().unwrap()]);
    assert!(out.is_empty() && seen.bytes < SMALL, "{seen:?}");
    assert_eq!(std::fs::read_to_string(&to).unwrap(), one);

    // Changed: the new body, once. Back again: the version is the new one.
    r.set(json!({"path": "a/b-c.md", "content": two}));
    let (out, seen) = r.show(&["a/b-c.md"]);
    assert!(out == two && seen.bytes > 10_000, "{seen:?}");
    assert!(r.show(&["a/b-c.md"]).1.bytes < SMALL);
    let v3 = r.set(json!({"path": "a/b-c.md", "content": one}));
    r.show(&["a/b-c.md"]);
    let (out, seen) = r.show(&["a/b-c.md", "--json"]);
    let got: Value = serde_json::from_str(&out).unwrap();
    assert!(seen.bytes < SMALL, "{seen:?}");
    assert_ne!(v1["version"], v3["version"]);
    assert_eq!(
        (&got["version"], &got["content"]),
        (&v3["version"], &json!(one))
    );

    // A past version is read as before.
    let v1 = v1["version"].as_str().unwrap();
    for _ in 0..2 {
        let (out, seen) = r.show(&["a/b-c.md", "--version", v1]);
        assert!(out == one && !seen.target.contains("have="), "{seen:?}");
    }

    // The user's only.
    let mode = std::fs::metadata(r.cache()).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
}

#[test]
fn an_unchanged_folder_is_not_downloaded_again() {
    let r = Rig::new(false);
    let files = json!([{"path": "SKILL.md", "content": noise(3, 9_000)},
        {"path": "x/y.md", "content": noise(4, 9_000)}]);
    r.set(json!({"path": "skills/s", "files": files}));
    for args in [&["skills/s"][..], &["skills/s", "--json"]] {
        let _ = std::fs::remove_dir_all(r.cache());
        let (first, a) = r.show(args);
        let (second, b) = r.show(args);
        assert_eq!(first, second);
        assert!(a.bytes > 10_000 && b.bytes < SMALL, "{a:?} {b:?}");
    }
}

/// The cached text is there, and is not what answers.
#[test]
fn a_removed_doc_or_lost_access_is_todays_error() {
    let r = Rig::new(false);
    let refused = |token: &str, path: &str| {
        let with = r.show_as(token, &[path]);
        let kept = r.files().len();
        std::fs::rename(r.cache(), r.dir.path().join("away")).unwrap();
        let without = r.show_as(token, &[path]);
        let _ = std::fs::remove_dir_all(r.cache());
        std::fs::rename(r.dir.path().join("away"), r.cache()).unwrap();
        assert!(kept > 0 && !with.status.success(), "{with:?}");
        assert!(with.stdout.is_empty(), "{with:?}");
        assert_eq!(with.stderr, without.stderr);
        assert_eq!(with.status, without.status);
        String::from_utf8(with.stderr).unwrap()
    };

    r.set(json!({"path": "gone.md", "content": "secret\n"}));
    r.show(&["gone.md"]);
    r.srv.ok(&["doc", "rm", "gone.md"]);
    let e = refused(TOKEN, "gone.md");
    assert!(e.contains("not found"), "{e}");

    // A node may read what is attached to its work.
    r.set(json!({"path": "node.md", "content": "secret\n"}));
    r.srv.ok(&["doc", "attach", "node.md", "global"]);
    let node = r.srv.node_key();
    for _ in 0..2 {
        let out = r.show_as(node, &["node.md"]);
        assert_eq!(out.stdout, b"secret\n", "{out:?}");
    }
    r.srv.ok(&["doc", "detach", "node.md", "global"]);
    refused(node, "node.md");
    // A key that is no longer one.
    refused(
        "axe_k_0000000000000000000000000000000000000000000",
        "node.md",
    );
}

#[test]
fn a_broken_cache_only_costs_a_download() {
    let r = Rig::new(false);
    let text = noise(5, 20_000);
    r.set(json!({"path": "a.md", "content": text}));
    let full = |why: &str| {
        let (out, seen) = r.show(&["a.md"]);
        assert!(out == text && seen.bytes > 10_000, "{why}: {seen:?}");
    };
    let small = |why: &str| {
        let (out, seen) = r.show(&["a.md"]);
        assert!(out == text && seen.bytes < SMALL, "{why}: {seen:?}");
    };
    full("first");
    small("kept");
    // Each file cut short, then emptied, then not text.
    for bytes in [&b"{\"cont"[..], b"", b"\xff\xfe"] {
        for last in [true, false] {
            let is = |p: &Path| p.extension().is_some_and(|e| e == "last") == last;
            let files = r.files();
            let f = files.iter().find(|p| is(p)).unwrap();
            std::fs::write(f, bytes).unwrap();
            full("damaged");
            small("kept again");
        }
    }
    // A folder that cannot be made, as one of a read-only home.
    std::fs::remove_dir_all(r.cache()).unwrap();
    std::fs::write(r.cache(), "a file").unwrap();
    full("unwritable");
    full("still unwritable");
}

#[test]
fn a_server_that_does_not_know_have_works_as_before() {
    let r = Rig::new(true);
    let text = noise(6, 20_000);
    r.set(json!({"path": "a.md", "content": text}));
    r.show(&["a.md"]);
    let (out, seen) = r.show(&["a.md"]);
    assert_eq!(out, text);
    assert!(
        seen.target.contains("have=") && seen.bytes > 10_000,
        "{seen:?}"
    );
}

/// The route: byte for byte as without `have` unless it names the content the
/// doc has now.
#[test]
fn only_the_current_content_id_leaves_the_body_out() {
    let r = Rig::new(false);
    r.set(json!({"path": "a.md", "content": "one\n"}));
    let get = |q: &str| {
        let url = format!("{}/api/docs/file?path=a.md{q}", r.srv.url);
        let req = ureq::get(&url).set("Authorization", &format!("Bearer {TOKEN}"));
        req.call().unwrap().into_string().unwrap()
    };
    let plain = get("");
    let v: Value = serde_json::from_str(&plain).unwrap();
    let object = v["object"].as_str().unwrap();
    // As every release since v0.17 answers.
    let (version, kind) = (v["version"].as_str().unwrap(), "doc");
    assert_eq!(
        v,
        json!({"path": "a.md", "version": version, "object": object, "kind": kind,
            "content": "one\n"})
    );
    for other in ["", "nonsense", &"0".repeat(40), &object[..12]] {
        assert_eq!(get(&format!("&have={other}")), plain, "{other}");
    }
    let same: Value = serde_json::from_str(&get(&format!("&have={object}"))).unwrap();
    assert_eq!(
        same,
        json!({"path": "a.md", "version": version, "object": object, "kind": kind,
            "unchanged": true})
    );
    // A download is always the file.
    assert_eq!(get(&format!("&download=1&have={object}")), "one\n");
}
