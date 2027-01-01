//! Services and voice messages pushed over the node link (`scheduler.rs`,
//! `push.rs`): real nodes behind a proxy the test can cut, which also keeps
//! what they send the server.
//!
//! - a service added, changed, stopped, started, removed or moved reaches
//!   its node with no poll, and an idle node sends nothing but its samples;
//! - a voice message for a live run is transcribed with no poll;
//! - what changed while a link was down (a service, a stop) arrives on
//!   reconnect, also from a restarted server, and live work goes on;
//! - through a partition past the self-fence and past the lease a service
//!   never runs on two nodes, and a one-node bot's keeps running.
mod common;

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::{Server, Worker, TOKEN};
use serde_json::{json, Value};

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(secs);
    while !f() {
        assert!(Instant::now() < until, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[derive(Default)]
struct Wire {
    /// The server's address; `None`: cut.
    to: Option<String>,
    open: Vec<TcpStream>,
    /// Every byte the node sent.
    sent: Vec<u8>,
    /// How many bytes the server sent it.
    got: usize,
}

/// A TCP proxy between a node and the server.
struct Proxy {
    url: String,
    wire: Arc<Mutex<Wire>>,
}

impl Proxy {
    fn new(srv: &Server) -> Proxy {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let wire: Arc<Mutex<Wire>> = Arc::default();
        let shared = Arc::clone(&wire);
        std::thread::spawn(move || {
            for node in listener.incoming().flatten() {
                let mut w = shared.lock().unwrap();
                // Cut: the connection is dropped.
                let Some(server) = w.to.as_ref().and_then(|a| TcpStream::connect(a).ok()) else {
                    continue;
                };
                for s in [&node, &server] {
                    w.open.push(s.try_clone().unwrap());
                }
                let pair = (server.try_clone().unwrap(), node.try_clone().unwrap());
                let log = Arc::clone(&shared);
                let down = Arc::clone(&shared);
                std::thread::spawn(move || {
                    copy(node, server, |b| {
                        log.lock().unwrap().sent.extend_from_slice(b)
                    })
                });
                std::thread::spawn(move || {
                    copy(pair.0, pair.1, |b| down.lock().unwrap().got += b.len())
                });
            }
        });
        let p = Proxy { url, wire };
        p.connect(srv);
        p
    }

    fn connect(&self, srv: &Server) {
        let to = srv.url.trim_start_matches("http://").to_string();
        self.wire.lock().unwrap().to = Some(to);
    }

    fn cut(&self) {
        let mut w = self.wire.lock().unwrap();
        w.to = None;
        for s in w.open.drain(..) {
            let _ = s.shutdown(Shutdown::Both);
        }
    }

    /// The request lines the node sent from byte `from` on.
    fn requests(&self, from: usize) -> Vec<String> {
        let w = self.wire.lock().unwrap();
        String::from_utf8_lossy(&w.sent[from..])
            .lines()
            .filter_map(|l| Some(&l[l.find("GET /").or_else(|| l.find("POST /"))?..]))
            .filter_map(|l| l.strip_suffix(" HTTP/1.1"))
            .map(str::to_string)
            .collect()
    }

    fn mark(&self) -> usize {
        self.wire.lock().unwrap().sent.len()
    }

    /// The bytes the server sent the node so far.
    fn got(&self) -> usize {
        self.wire.lock().unwrap().got
    }

    /// The docs whose bodies the node read from byte `from` on.
    fn bodies(&self, from: usize) -> Vec<String> {
        let mut read: Vec<String> = self
            .requests(from)
            .iter()
            .filter_map(|l| l.strip_prefix("GET /api/docs/file?path="))
            .map(|p| p.replace("%2F", "/"))
            .collect();
        read.sort();
        read
    }

    /// The node never asked for what the server pushes.
    fn never_polled(&self) {
        let r = self.requests(0);
        // What it reads as it starts and as it checks the server's build.
        let known = |path: &str| {
            [
                "/api/node/identity",
                "/api/sessions",
                "/api/docs/attachments",
                "/api/version",
            ]
            .contains(&path)
                || path.starts_with("/api/dispatcher/connect?")
        };
        let get = |l: &&String| l.strip_prefix("GET ").is_some_and(|p| !known(p));
        let asked: Vec<&String> = r.iter().filter(get).collect();
        assert!(asked.is_empty(), "{asked:#?} of {r:#?}");
    }
}

fn copy(mut from: TcpStream, mut to: TcpStream, log: impl Fn(&[u8])) {
    let mut buf = [0; 16384];
    while let Ok(n) = from.read(&mut buf) {
        if n == 0 || to.write_all(&buf[..n]).is_err() {
            break;
        }
        log(&buf[..n]);
    }
    let _ = from.shutdown(Shutdown::Both);
    let _ = to.shutdown(Shutdown::Both);
}

struct Rig {
    base: PathBuf,
    srv: Server,
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new(env: &[(&str, &str)]) -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let srv = serve(&base, env);
        Rig {
            base,
            srv,
            _dir: dir,
        }
    }

    /// Enrolls node `name`; its key.
    fn enroll(&self, name: &str) -> String {
        let v = self.srv.ok(&["node", "add", name, "--json"]);
        let v: Value = serde_json::from_str(&v).unwrap();
        v["secret"].as_str().unwrap().to_string()
    }

    fn bot(&self, name: &str, node: &str) {
        let spec = self.base.join(format!("{name}.json"));
        let body = json!({"name": name, "agent": "botrun", "identity": "I", "conduct": "C",
            "notes": "", "nudge_after": null});
        std::fs::write(&spec, body.to_string()).unwrap();
        let spec = spec.to_str().unwrap();
        self.srv.ok(&["bot", "add", "--file", spec, "--node", node]);
    }

    /// Starts real node `name` through `proxy`.
    fn node(&self, name: &str, key: &str, proxy: &Proxy, env: &[(&str, &str)]) -> Worker {
        let cfg = config(&self.base, name);
        let home = self.base.join(name).join("home");
        let mut all = vec![
            ("AXE_CONFIG", cfg.to_str().unwrap()),
            ("AXE_TOKEN", key),
            ("AXE_SERVER", proxy.url.as_str()),
            ("HOME", home.to_str().unwrap()),
            ("NODE_NAME", name),
        ];
        all.extend_from_slice(env);
        self.srv.dispatcher(&[], &all)
    }

    /// Declares service `name` of `bot` on `node`: it notes each start as
    /// `<node> <pid>` and prints `tag`.
    fn service(&self, name: &str, bot: &str, node: &str, tag: &str) {
        let cmd = format!(
            "echo \"$(basename $(dirname $HOME)) $$ {tag}\" >> {}; exec sleep 300",
            self.starts(name).display()
        );
        let owner = format!("bot:{bot}");
        self.srv.ok(&[
            "service",
            "set",
            name,
            "--owner",
            &owner,
            "--command",
            &cmd,
            "--node",
            node,
        ]);
    }

    fn starts(&self, name: &str) -> PathBuf {
        self.base.join(format!("{name}.starts"))
    }

    /// The live processes of service `name`: (node, pid, tag).
    fn live(&self, name: &str) -> Vec<(String, i32, String)> {
        std::fs::read_to_string(self.starts(name))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| {
                let mut w = l.split(' ').map(str::to_string);
                let (node, pid, tag) = (w.next()?, w.next()?.parse().ok()?, w.next()?);
                alive(pid).then_some((node, pid, tag))
            })
            .collect()
    }

    fn runs_on(&self, name: &str, node: &str, tag: &str) -> bool {
        matches!(&self.live(name)[..], [(n, _, t)] if n == node && t == tag)
    }

    fn state(&self, name: &str) -> String {
        let s = self.srv.get(&format!("/api/services/{name}"));
        s["status"]["state"].as_str().unwrap_or("").to_string()
    }

    fn open_runs(&self) -> i64 {
        let c = rusqlite::Connection::open(&self.srv.db).unwrap();
        c.busy_timeout(Duration::from_secs(10)).unwrap();
        let sql = "SELECT COUNT(*) FROM bot_runs WHERE ended_at IS NULL";
        c.query_row(sql, [], |r| r.get(0)).unwrap()
    }
}

/// What a killed node leaves running: it would outlive the test, and keep
/// every file it inherited open (a build lock).
impl Drop for Rig {
    fn drop(&mut self) {
        for f in std::fs::read_dir(&self.base)
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = f.file_name().to_string_lossy().to_string();
            if name != "runs" && !name.ends_with(".starts") {
                continue;
            }
            let pids = std::fs::read_to_string(f.path()).unwrap_or_default();
            for pid in pids.split_whitespace().filter_map(|w| w.parse().ok()) {
                let cmd = std::fs::read(format!("/proc/{pid}/cmdline"));
                if cmd.is_ok_and(|c| c == b"sleep\x00300\x00") {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
    }
}

/// A server on `base` whose bots (agent `botrun`) work until stopped.
fn serve(base: &Path, env: &[(&str, &str)]) -> Server {
    let cfg = config(base, "server");
    Server::start_with(base, &cfg, Some(TOKEN), &[], env)
}

fn config(base: &Path, name: &str) -> PathBuf {
    let dir = base.join(name);
    std::fs::create_dir_all(dir.join("home")).unwrap();
    std::fs::create_dir_all(dir.join("ws")).unwrap();
    let bot = base.join("bot.sh");
    let script = format!(
        "#!/bin/sh\necho $$ >> {}/runs\nexec sleep \"${{NAP:-300}}\"\n",
        base.display()
    );
    std::fs::write(&bot, script).unwrap();
    let cfg = dir.join("config.toml");
    std::fs::write(
        &cfg,
        format!(
            "workspace_root={:?}\nlog_dir={:?}\npoll_seconds=1\n[node_metrics]\nsample_seconds=5\n\
             [agents.botrun]\ncmd=[\"sh\",{:?},\"{{prompt}}\"]\nbot_args=[\"--bot\"]\n",
            dir.join("ws"),
            dir.join("logs"),
            bot
        ),
    )
    .unwrap();
    common::test_runtimes(&cfg);
    cfg
}

/// Whether process `pid` runs (a zombie does not).
fn alive(pid: i32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
        s.rsplit(')')
            .next()
            .is_some_and(|r| !r.trim_start().starts_with('Z'))
    })
}

fn post(srv: &Server, path: &str, body: Value) -> Value {
    ureq::post(&format!("{}{path}", srv.url))
        .set("Authorization", &format!("Bearer {TOKEN}"))
        .send_json(body)
        .unwrap_or_else(|e| match e {
            ureq::Error::Status(c, r) => panic!("{path}: {c} {}", r.into_string().unwrap()),
            e => panic!("{path}: {e}"),
        })
        .into_json()
        .unwrap()
}

/// The most the server may send an idle node in the 22 s watched, with a
/// sample every 5 s (15 s by default).
const IDLE_BYTES: usize = 4_096;

/// Each change reaches the node at once, its state comes back, and the
/// node asks for nothing: once idle it sends only its samples.
#[test]
fn service_changes_arrive_without_a_poll_and_an_idle_node_is_silent() {
    let r = Rig::new(&[]);
    let key = r.enroll("a");
    r.bot("y", "a");
    let wire = Proxy::new(&r.srv);
    let node = r.node("a", &key, &wire, &[]);
    r.service("web", "y", "a", "one");
    wait("it starts", 60, || r.runs_on("web", "a", "one"));
    wait("its state is told", 10, || r.state("web") == "running");
    r.service("web", "y", "a", "two");
    wait("its new definition runs", 20, || {
        r.runs_on("web", "a", "two")
    });
    r.srv.ok(&["service", "stop", "web"]);
    wait("it stops", 20, || r.live("web").is_empty());
    wait("told stopped", 10, || r.state("web") == "stopped");
    r.srv.ok(&["service", "start", "web"]);
    wait("it starts again", 20, || r.runs_on("web", "a", "two"));
    r.service("gone", "y", "a", "one");
    wait("the second starts", 20, || r.runs_on("gone", "a", "one"));
    r.srv.ok(&["service", "rm", "gone"]);
    wait("removed, it stops", 20, || r.live("gone").is_empty());
    // Idle, past every old poll's period.
    std::thread::sleep(Duration::from_secs(3));
    let (from, got) = (wire.mark(), wire.got());
    std::thread::sleep(Duration::from_secs(22));
    let idle = wire.requests(from);
    let got = wire.got() - got;
    let samples = idle
        .iter()
        .filter(|l| *l == "POST /api/dispatcher/admission")
        .count();
    assert_eq!(samples, idle.len(), "{idle:#?}");
    assert!((3..=6).contains(&samples), "one per sample: {idle:#?}");
    // What an idle node costs the server to send: the replies to its samples
    // and the link's own frames (docs/user/guides/development.md, rule R7).
    assert!(got <= IDLE_BYTES, "{got} bytes in 22 s: {idle:#?}");
    assert!(r.runs_on("web", "a", "two"));
    // A stopping node's last word is that its services stopped.
    let out = node.stop();
    assert!(out.status.success(), "{:?}", out.status);
    wait("its last state is told", 10, || r.state("web") == "stopped");
    wire.never_polled();
}

/// A voice message for a run at work: the node transcribes it (here: says
/// why it cannot, with no speech model) and never asks for one.
#[test]
fn a_voice_message_for_a_live_run_is_transcribed_without_a_poll() {
    let r = Rig::new(&[]);
    let key = r.enroll("a");
    r.bot("y", "a");
    let wire = Proxy::new(&r.srv);
    // No place for a speech model: nothing is downloaded.
    let env = [("XDG_CACHE_HOME", "/dev/null/none")];
    let _node = r.node("a", &key, &wire, &env);
    wait("the first run starts", 60, || r.open_runs() == 1);
    let made = r.srv.ok(&["chat", "new", "--with", "y", "--json"]);
    let chat = serde_json::from_str::<Value>(&made).unwrap()["id"].clone();
    let path = format!("/api/chats/{chat}/messages");
    let say = |body: Value| post(&r.srv, &path, body);
    say(json!({"text": "hi", "client": "headless_cli"}));
    wait("the chat's run starts", 60, || r.open_runs() == 2);
    let clip = r.base.join("v.ogg");
    std::fs::write(&clip, b"OggS").unwrap();
    let sha = r.srv.ok(&["blob", "add", clip.to_str().unwrap()]);
    let sha = sha.split_whitespace().next().unwrap();
    say(json!({"text": "", "client": "headless_cli", "attachments":
        [{"sha256": sha, "name": "voice.ogg", "mime": "audio/ogg", "size": 4}]}));
    let transcript = || -> Option<String> {
        let c = rusqlite::Connection::open(&r.srv.db).unwrap();
        c.busy_timeout(Duration::from_secs(10)).unwrap();
        let sql =
            "SELECT json_extract(flags,'$.transcript') FROM chat_messages ORDER BY id DESC LIMIT 1";
        c.query_row(sql, [], |r| r.get(0)).unwrap()
    };
    wait("its transcript is stored", 30, || transcript().is_some());
    assert_eq!(r.open_runs(), 2, "the run it was queued for goes on");
    wire.never_polled();
}

/// A run downloads only the attached docs and skills that changed since the
/// node's last run, each once, and one that is no longer attached is not in
/// the run, although the node still holds its body.
#[test]
fn a_second_run_downloads_no_unchanged_doc() {
    let r = Rig::new(&[]);
    let key = r.enroll("a");
    let put = |path: &str, body: Value| {
        let mut b = json!({"path": path, "actor": "human"});
        b.as_object_mut()
            .unwrap()
            .extend(body.as_object().unwrap().clone());
        post(&r.srv, "/api/docs", b);
    };
    let doc = |path: &str, says: &str| {
        put(
            path,
            json!({"content": format!("---\ndescription: {says}\n---\nbody\n")}),
        );
    };
    doc("n/a.md", "about a");
    doc("n/b.md", "about b");
    let skill = "---\nname: s\ndescription: about s\n---\nsteps\n";
    put(
        "n/s",
        json!({"files": [{"path": "SKILL.md", "content": skill}, {"path": "x.md", "content": "x"}]}),
    );
    for p in ["n/a.md", "n/b.md", "n/s"] {
        r.srv.ok(&["doc", "attach", p, "global"]);
    }
    r.bot("y", "a");
    let wire = Proxy::new(&r.srv);
    let _node = r.node("a", &key, &wire, &[("NAP", "0")]);
    let runs = || {
        let c = rusqlite::Connection::open(&r.srv.db).unwrap();
        c.busy_timeout(Duration::from_secs(10)).unwrap();
        let sql = "SELECT COUNT(ended_at), COUNT(*) FROM bot_runs";
        c.query_row(sql, [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))
            .unwrap()
    };
    let node = r.base.join("a");
    let prompt = || std::fs::read_to_string(node.join("logs/bots/y/system.md")).unwrap();
    // Wakes the bot and waits for its run; the bodies it downloaded.
    let run = |n: i64| {
        let from = wire.mark();
        if n > 1 {
            r.srv.ok(&["bot", "wake", "y", "--now", "--note", "x"]);
        }
        wait("the run ends", 60, || runs() == (n, n));
        wire.bodies(from)
    };
    // Its first wake is its creation's.
    assert_eq!(run(1), ["n/a.md", "n/b.md", "n/s"], "each once");
    let first = prompt();
    assert!(first.contains("about a") && first.contains("about s"));
    assert_eq!(run(2), [""; 0], "nothing changed");
    assert_eq!(prompt(), first);
    let written = |f: &str| std::fs::read_to_string(node.join("ws/.runs/bot-y/skills/s").join(f));
    assert_eq!(written("SKILL.md").unwrap(), skill);
    assert_eq!(written("x.md").unwrap(), "x");
    // One changed, one detached.
    doc("n/a.md", "new words");
    r.srv.ok(&["doc", "detach", "n/b.md", "global"]);
    assert_eq!(run(3), ["n/a.md"], "only what changed");
    let third = prompt();
    assert!(third.contains("new words") && !third.contains("about a"));
    assert!(!third.contains("n/b.md"), "{third}");
}

/// Changes made while the link is down arrive on reconnect (a service
/// stopped, one added, a bot stopped), what did not change goes on, and the
/// same holds for a server that restarts meanwhile.
#[test]
fn changes_made_while_the_link_is_down_arrive_on_reconnect() {
    let mut r = Rig::new(&[]);
    let key = r.enroll("a");
    r.bot("y", "a");
    r.bot("z", "a");
    let wire = Proxy::new(&r.srv);
    let _node = r.node("a", &key, &wire, &[]);
    for s in ["stays", "stops"] {
        r.service(s, "y", "a", "one");
    }
    wait("both services and both runs start", 60, || {
        r.runs_on("stays", "a", "one") && r.runs_on("stops", "a", "one") && r.open_runs() == 2
    });
    let kept = r.live("stays");
    wire.cut();
    r.srv.ok(&["service", "stop", "stops"]);
    r.service("new", "y", "a", "one");
    r.srv.ok(&["bot", "stop", "z"]);
    std::thread::sleep(Duration::from_secs(2));
    assert!(r.runs_on("stops", "a", "one"), "it cannot know yet");
    wire.connect(&r.srv);
    wait("the changes arrive", 30, || {
        r.live("stops").is_empty() && r.runs_on("new", "a", "one")
    });
    wait("the stop arrives", 30, || r.open_runs() == 1);
    assert_eq!(r.live("stays"), kept);
    // The server restarts with a service and a run at work, and a change.
    wire.cut();
    r.srv.ok(&["service", "stop", "new"]);
    unsafe { libc::kill(r.srv.child.id() as i32, libc::SIGTERM) };
    r.srv.child.wait().unwrap();
    r.srv = serve(&r.base, &[]);
    wire.connect(&r.srv);
    wait("the change arrives from the new server", 40, || {
        r.live("new").is_empty()
    });
    wait("and the state goes back", 20, || {
        r.state("stays") == "running" && r.state("new") == "stopped"
    });
    assert_eq!(r.live("stays"), kept, "its service was not touched");
    assert_eq!(r.open_runs(), 1, "its run goes on");
    wire.never_polled();
}

/// A moved service starts on its new node only once the old one stopped
/// it; cut off, the old node fences it before its lease lapses (never two
/// at once) and keeps a one-node bot's service.
#[test]
fn a_move_and_a_partition_never_run_a_service_twice() {
    let r = Rig::new(&[
        ("AXE_LEASE_TTL_SECONDS", "24"),
        ("AXE_REATTACH_GRACE_SECONDS", "1"),
    ]);
    let (ka, kb) = (r.enroll("a"), r.enroll("b"));
    r.bot("x", "a");
    r.bot("y", "a");
    r.srv
        .ok(&["bot", "set", "x", "--allow-node", "b", "--why", "test"]);
    let (wa, wb) = (Proxy::new(&r.srv), Proxy::new(&r.srv));
    // Longer than the server's silence on a live link (10 s).
    let fence = [("AXE_SELF_FENCE_SECONDS", "14")];
    let _a = r.node("a", &ka, &wa, &fence);
    let _b = r.node("b", &kb, &wb, &fence);
    r.service("web", "x", "a", "one");
    r.service("own", "y", "a", "one");
    wait("both start on a", 60, || {
        r.runs_on("web", "a", "one") && r.runs_on("own", "a", "one")
    });
    let own = r.live("own");
    let once = |what: &str, secs: u64, f: &dyn Fn() -> bool| {
        wait(what, secs, || {
            let live = r.live("web");
            assert!(live.len() <= 1, "{what}: {live:?}");
            f()
        });
    };
    r.service("web", "x", "b", "two");
    once("it moves to b", 30, &|| r.runs_on("web", "b", "two"));
    r.service("web", "x", "a", "three");
    once("and back", 30, &|| r.runs_on("web", "a", "three"));
    // The server has a's word that it knows: before that it refuses the move.
    wait("a says that it runs it", 30, || {
        let st = r.srv.get("/api/services/web")["status"].clone();
        st["dispatcher"] == "a" && st["state"] == "running"
    });
    // a is cut off and the service moves on.
    wa.cut();
    let cut = Instant::now();
    r.service("web", "x", "b", "four");
    once("a fences it", 25, &|| r.live("web").is_empty());
    let fenced = cut.elapsed();
    once("b gets it once the lease lapsed", 40, &|| {
        r.runs_on("web", "b", "four")
    });
    assert!(cut.elapsed() > fenced);
    assert_eq!(r.live("own"), own, "a one-node bot's service runs on");
    wa.connect(&r.srv);
    wait("a is back", 30, || r.state("own") == "running");
    std::thread::sleep(Duration::from_secs(3));
    assert!(r.runs_on("web", "b", "four"));
    assert_eq!(r.live("own"), own);
    wa.never_polled();
    wb.never_polled();
}
