//! proof
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{self, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;

use super::super::{Request, State};
use super::server_beside::{call, server, template, text, BEGIN, NODE};
use super::{handshake, test_clock as clock};

const ROLE: &str = "AXE_TEST_NODE_DIR";

/// Not a test of its own: what a node's process runs (`Machine::start`).
#[test]
fn a_node_of_the_suite() {
    let Some(dir) = std::env::var_os(ROLE).map(PathBuf::from) else {
        return;
    };
    clock::join(&dir.join("../clock"));
    let cfg = axe_core::config::Config::load(&dir.join("config.toml")).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let client = axe_core::client::Client::from_env("dispatcher".into());
    let note = std::env::var("AXE_TEST_NODE_NOTE").ok();
    let store = axe_node::node_link::Store::open_adopting(
        &cfg,
        client,
        Arc::clone(&stop),
        note.as_deref(),
        &[],
        note.is_none(),
    );
    let store = match store {
        Ok(s) => s,
        Err(e) => {
            eprintln!("refused: {e:#}");
            std::process::exit(3);
        }
    };
    if note.is_some() {
        std::process::exit(0);
    }
    store.start_control(&cfg).unwrap();
    let mut d = axe_node::dispatch::Dispatcher::new(cfg, store);
    d.run(false, stop).unwrap();
    std::process::exit(0);
}

struct Http {
    s: TcpStream,
    buf: Vec<u8>,
    req: Option<Request>,
}

impl Http {
    fn poll(&mut self) {
        let mut b = [0u8; 65536];
        while let Ok(n) = self.s.read(&mut b) {
            if n == 0 {
                break;
            }
            self.buf.extend_from_slice(&b[..n]);
        }
        if self.req.is_some() {
            return;
        }
        let Some(end) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") else {
            return;
        };
        let head = String::from_utf8(self.buf[..end].to_vec()).unwrap();
        let mut lines = head.split("\r\n");
        let first: Vec<&str> = lines.next().unwrap().split(' ').collect();
        let headers: BTreeMap<String, String> = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_string()))
            .collect();
        let len: usize = headers.get("content-length").map_or(0, |v| v.parse().unwrap());
        assert!(!headers.contains_key("transfer-encoding"));
        if self.buf.len() < end + 4 + len {
            return;
        }
        let mut r = super::server_beside::request(first[0], first[1], &json!(null));
        r.headers = headers.into_iter().collect();
        r.body = self.buf[end + 4..end + 4 + len].to_vec();
        self.req = Some(r);
    }
}

type NodeWs = tungstenite::WebSocket<TcpStream>;
type ServerWs = WebSocketStream<tokio::io::DuplexStream>;

struct Rig {
    clock: clock::Shared,
    rt: tokio::runtime::Runtime,
    st: Arc<State>,
    dir: tempfile::TempDir,
    listen: Vec<TcpListener>,
    http: Vec<Vec<Http>>,
    ws: Vec<Option<(NodeWs, ServerWs)>>,
    nodes: Vec<Option<Child>>,
    seen: Vec<(i32, u64)>,
    quiets: u64,
    log: Vec<String>,
}

fn real_sleep(us: i64) {
    let t = libc::timespec { tv_sec: 0, tv_nsec: us * 1000 };
    unsafe { libc::syscall(libc::SYS_nanosleep, &t, std::ptr::null_mut::<libc::timespec>()) };
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let clock = clock::Shared::create(&dir.path().join("clock"), BEGIN);
        let t = template();
        std::fs::copy(t.dir.path().join("axe.db"), dir.path().join("axe.db")).unwrap();
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let listen: Vec<_> = NODE.iter().map(|_| {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.set_nonblocking(true).unwrap();
            l
        }).collect();
        Rig { clock, rt, st: server(&dir.path().join("axe.db")), dir, listen,
            http: vec![vec![], vec![]], ws: vec![None, None], nodes: vec![None, None], seen: vec![], quiets: 0, log: vec![] }
    }
    fn start(&mut self, n: usize) {
        let d = self.dir.path().join(NODE[n]);
        std::fs::create_dir_all(d.join("logs/.dispatcher")).unwrap();
        std::fs::create_dir_all(d.join("home")).unwrap();
        std::fs::create_dir_all(d.join("ws")).unwrap();
        let procs = self.dir.path().join("procs");
        std::fs::create_dir_all(&procs).unwrap();
        let agent = self.dir.path().join("agent.sh");
        std::fs::write(&agent, format!("P={}\nmkfifo $P/$$.in\necho \"$AXE_TASK|$AXE_BOT_RUN\" > $P/$$.tmp; mv $P/$$.tmp $P/$$.up\nread how < $P/$$.in\neval \"$how\"\n", procs.display())).unwrap();
        std::fs::write(d.join("config.toml"), format!(
"workspace_root={:?}\nlog_dir={:?}\npoll_seconds=1\n[pool]\ntotal=8\n[agents.fixture]\nharness=\"claude-code\"\ncmd=[\"sh\",{:?},\"{{prompt}}\"]\nbot_args=[\"--bot\"]\n",
            d.join("ws"), d.join("logs"), agent)).unwrap();
        let r = d.join("runtimes/fixture");
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(r.join("runtime.toml"), format!("agent = \"fixture\"\nprobe = []\nlogin_dir = {:?}\n", r.join("home"))).unwrap();
        std::fs::write(d.join("logs/.dispatcher/journal.json"), json!({"id": NODE[n], "generation": template().generation[n], "pending": null, "logs": {}}).to_string()).unwrap();
        let out = std::fs::File::create(d.join("out.log")).unwrap();
        let mut c = Command::new(std::env::current_exe().unwrap());
        c.args(["--exact", "server::node_link::real_node_mbt::a_node_of_the_suite", "--nocapture", "--test-threads=1"]);
        c.env_clear().env("PATH", std::env::var("PATH").unwrap()).env("HOME", d.join("home")).env("DO_NOT_TRACK", "1")
            .env("AXE_CONFIG", d.join("config.toml"))
            .env("AXE_SERVER", format!("http://{}", self.listen[n].local_addr().unwrap())).env(ROLE, &d)
            .stdin(Stdio::null()).stdout(out.try_clone().unwrap()).stderr(out);
        self.nodes[n] = Some(c.spawn().unwrap());
    }
    fn quiet(&mut self) {
        let mut n = 0;
        while !self.clock.quiet(&mut self.seen) {
            n += 1;
            real_sleep(if n < 20 { 50 } else { 300 });
            assert!(n < 100_000, "never quiet");
        }
        self.quiets += 1;
    }
    /// takes in; true: something new
    fn pump(&mut self) -> bool {
        let mut new = false;
        for n in 0..2 {
            while let Ok((s, _)) = self.listen[n].accept() {
                s.set_nonblocking(true).unwrap();
                s.set_nodelay(true).unwrap();
                self.http[n].push(Http { s, buf: vec![], req: None });
                new = true;
            }
            let mut i = 0;
            while i < self.http[n].len() {
                let h = &mut self.http[n][i];
                let l = h.buf.len();
                h.poll();
                new |= h.buf.len() != l;
                if h.req.is_none() { i += 1; continue; }
                let mut h = self.http[n].remove(i);
                let r = h.req.take().unwrap();
                new = true;
                let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
                self.log.push(format!("{} {n} {} /{} {}", self.clock.now() - BEGIN, r.method, r.path.join("/"), v["op"].as_str().unwrap_or("")));
                if r.path.last().is_some_and(|p| p == "connect") {
                    self.connect(n, h, r);
                    continue;
                }
                let st = Arc::clone(&self.st);
                let resp = call(&st, &r.method, &format!("/{}", r.path.join("/")), &v);
                if resp.status >= 300 { self.log.push(format!("   -> {}", text(&resp))); }
                let head = format!("HTTP/1.1 {} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", resp.status, resp.body.len());
                h.s.write_all(head.as_bytes()).unwrap();
                h.s.write_all(&resp.body).unwrap();
            }
            if let Some((node, srv)) = &mut self.ws[n] {
                while let Some(Some(Ok(m))) = srv.next().now_or_never() {
                    self.log.push(format!("{} {n} <- {}", self.clock.now() - BEGIN, m.to_text().unwrap().chars().take(150).collect::<String>()));
                    node.send(m).unwrap();
                    new = true;
                }
                while let Ok(m) = node.read() {
                    self.log.push(format!("{} {n} -> {}", self.clock.now() - BEGIN, m.to_text().unwrap().chars().take(150).collect::<String>()));
                    srv.send(m).now_or_never().unwrap().unwrap();
                    new = true;
                }
            }
        }
        new
    }
    fn connect(&mut self, n: usize, mut h: Http, r: Request) {
        let link = handshake(&self.st, &r).unwrap();
        let head = format!("HTTP/1.1 101 X\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {}\r\n\r\n", link.accept);
        h.s.write_all(head.as_bytes()).unwrap();
        let (a, b) = tokio::io::duplex(1 << 22);
        let st = Arc::clone(&self.st);
        self.rt.spawn(async move {
            let ws = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
            let (_tx, rx) = tokio::sync::watch::channel(false);
            let _ = super::run(&st, ws, &link, rx).await;
        });
        let srv = WebSocketStream::from_raw_socket(a, Role::Client, None).now_or_never().unwrap();
        self.ws[n] = Some((tungstenite::WebSocket::from_raw_socket(h.s, Role::Server, None), srv));
    }
    fn settle(&mut self) {
        let mut idle = 0;
        self.quiet();
        while idle < 3 {
            if self.pump() { idle = 0; } else { idle += 1; self.clock.nudge(); }
            self.quiet();
        }
    }
    fn second(&mut self) {
        let end = self.clock.now() + 1;
        loop {
            let done = self.clock.pass(end);
            self.settle();
            if done { break; }
        }
    }
}

#[test]
fn proof() {
    if std::env::var_os("PROOF").is_none() { return; }
    let t0 = std::process::Command::new("date").arg("+%s.%N").output().unwrap().stdout;
    let mut r = Rig::new();
    r.start(0);
    r.start(1);
    r.settle();
    for i in 0..30 {
        r.second();
        if i % 2 == 0 {
            super::super::scheduler::pass(&r.st).unwrap();
            r.settle();
        }
    }
    println!("{}", r.log.join("\n"));
    let t1 = std::process::Command::new("date").arg("+%s.%N").output().unwrap().stdout;
    println!("quiets {} from {} to {}", r.quiets, String::from_utf8_lossy(&t0), String::from_utf8_lossy(&t1));
    for n in 0..2 {
        println!("--- {n}\n{}", std::fs::read_to_string(r.dir.path().join(NODE[n]).join("out.log")).unwrap());
        unsafe { libc::kill(r.nodes[n].as_ref().unwrap().id() as i32, libc::SIGKILL) };
    }
    let _ = Path::new("");
    let _ = Duration::ZERO;
}
