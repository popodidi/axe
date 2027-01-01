//! The real server and the real node's program beside the Holder and Link
//! models (`axe_model::node`): random sequences of what the owner, the
//! agents, the network and the clock do, with tasks, bots and services on
//! two nodes at once.
//!
//! What is real: the server's state, its scheduler's pass, its handlers and
//! the loop of each link; and each node, a process of its own that runs the
//! program's store, link and loop (`axe_node`), with its journal and real
//! child processes. The test's own are:
//!
//! - the clock ([`test_clock`](super::test_clock)): time stands still for
//!   the server and the nodes until a step moves it. A step is over when
//!   every thread of every process sleeps, so a seed repeats;
//! - the network: each request and each message waits in the test until a
//!   step delivers it, loses it or breaks the connection;
//! - the agents and services: a small script that does nothing until told.
//!
//! A machine that sleeps or is paused is its processes stopped (SIGSTOP), and
//! its monotonic clock behind when it slept; what the server said meanwhile
//! waits in its socket.
//!
//! What this cannot see: threads of one program that race each other within
//! a step (whichever is first, it waits until all are done), the start of
//! the program as `axe node` does it before it opens its store, macOS, and
//! the parts of a node no sequence touches (updates, forms, tunnels).
//!
//! The sequences run in processes of their own, which are this test program
//! again: their clock must not reach the other tests.
//!
//! A failure names a seed and its steps. `AXE_MBT_SEED` with that seed runs
//! it again, and `AXE_MBT_TRACE` prints each step, what the nodes asked and
//! said, and what they wrote, without cutting the sequence down.
//! Nothing here waits without an end: the process that keeps a share watches
//! how far it is ([`Watch`]), and ends it with where it stands and what each
//! process waits for.
//! `AXE_MBT_CASES` and `AXE_MBT_REPORT` are those of the suite beside
//! (`holder_link_mbt`), of whose count this one runs a small part.
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axe_model::coverage::{Coverage, Declared};
use axe_model::explore::{explore, Config, Subject};
use axe_model::kept::{self, PACE};
use axe_model::node::{self, Do, Life, Pid, Saw, Whole, CUT_AFTER, GOALS, PAUSE, STOP_AFTER};
use axe_model::parts::{End, Kind, Run, Work};
use axe_model::system::{
    Ask, Listed, Msg, Passed, Process, Reply, Report, Step, MAX_RUNS, NODES, SELF_FENCE, SERVICES,
    TASKS,
};
use axe_model::task::State as TaskState;
use axe_model::{Node, Secs};
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{self, protocol::Role, Message};
use tokio_tungstenite::WebSocketStream;

use super::super::{Request, Response};
use super::server_beside::{
    alert, call, keep_leases, parsed, request, text, Beside, BEGIN, BOT, NODE, SERVICE,
};
use super::test_clock::{self as clock, Shared};
use super::{handshake, Link};

const SEED: u64 = 2000;
const SERVICE_SEED: u64 = 42098;
const STEPS: u64 = 200;

/// Set for a node's process: its folder.
const AS_NODE: &str = "AXE_TEST_NODE_DIR";
/// The clock it goes by.
const CLOCK: &str = "AXE_TEST_CLOCK";
/// And the owner's note, to declare what it ran dead.
const NOTE: &str = "AXE_TEST_NODE_NOTE";

/// Not a test of its own: a node's program, as `axe node` runs it.
#[test]
fn a_node_of_the_suite() {
    let Some(dir) = std::env::var_os(AS_NODE).map(PathBuf::from) else {
        return;
    };
    let machine = NODE.iter().position(|n| dir.ends_with(n)).unwrap();
    clock::join(&PathBuf::from(std::env::var_os(CLOCK).unwrap()), machine);
    let cfg = axe_core::config::Config::load(&dir.join("config.toml")).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    signal(libc::SIGTERM, &stop);
    let client = axe_core::client::Client::from_env("dispatcher".into());
    let note = std::env::var(NOTE).ok();
    let store = axe_node::node_link::Store::open_adopting(
        &cfg,
        client,
        Arc::clone(&stop),
        note.as_deref(),
        &[],
        note.is_none(),
    );
    let store = store.unwrap_or_else(|e| {
        eprintln!("not started: {e:#}");
        std::process::exit(REFUSED)
    });
    if note.is_some() {
        std::process::exit(0);
    }
    signal(libc::SIGUSR1, &store.draining);
    if let Err(e) = store.start_control(&cfg) {
        eprintln!("not connected: {e:#}");
        std::process::exit(1);
    }
    let mut d = axe_node::dispatch::Dispatcher::new(cfg, store);
    d.adopt(&[]).unwrap();
    let ended = d.run(false, stop);
    // It ends what still runs.
    drop(d);
    if let Err(e) = ended {
        eprintln!("ended: {e:#}");
        std::process::exit(1);
    }
    std::process::exit(0);
}

/// The exit code of a node that does not start on what is unresolved.
const REFUSED: i32 = 3;

/// `signal` sets `flag`.
fn signal(signal: libc::c_int, flag: &Arc<AtomicBool>) {
    use std::sync::atomic::AtomicPtr;
    static FLAGS: [AtomicPtr<AtomicBool>; 32] =
        [const { AtomicPtr::new(std::ptr::null_mut()) }; 32];
    extern "C" fn set(signal: libc::c_int) {
        // SAFETY: a flag below, never freed.
        if let Some(f) = unsafe { FLAGS[signal as usize].load(SeqCst).as_ref() } {
            f.store(true, SeqCst);
        }
    }
    FLAGS[signal as usize].store(Arc::into_raw(Arc::clone(flag)).cast_mut(), SeqCst);
    let set: extern "C" fn(libc::c_int) = set;
    // SAFETY: the handler only stores to an atomic.
    unsafe { libc::signal(signal, set as libc::sighandler_t) };
}

/// What each agent and service runs: it says that it is there, and does
/// what it is told. The second service does not stop when asked.
const AGENT: &str = r#"
service=
case "$1" in s0|s1) service=$1;; esac
[ "$service" = s1 ] && trap '' TERM
mkfifo "$AXE_TEST_PROCS/$$.in"
echo "$AXE_TASK|$AXE_BOT_RUN|$service|$V" > "$AXE_TEST_PROCS/$$.new"
mv "$AXE_TEST_PROCS/$$.new" "$AXE_TEST_PROCS/$$.up"
read -r how < "$AXE_TEST_PROCS/$$.in"
eval "$how"
"#;

/// A request a node made, not answered yet.
struct Held {
    s: TcpStream,
    buf: Vec<u8>,
    req: Option<Request>,
    what: What,
}

enum What {
    /// Not all of it is here.
    Unread,
    /// One the models know, by their number.
    Known(u64),
    /// Of the node's loop; it is made again when it fails.
    Loop(bool),
    /// Of the node's link.
    Register,
    Connect(Option<Box<Link>>),
    Quiet,
}

impl Held {
    /// Reads what came. `false`: the node does not wait any more.
    fn read(&mut self) -> bool {
        let mut b = [0u8; 65536];
        loop {
            match self.s.read(&mut b) {
                Ok(0) => return false,
                Ok(n) => self.buf.extend_from_slice(&b[..n]),
                Err(e) => return e.kind() == std::io::ErrorKind::WouldBlock,
            }
        }
    }

    fn whole(&self) -> Option<Request> {
        let end = self.buf.windows(4).position(|w| w == b"\r\n\r\n")?;
        let head = std::str::from_utf8(&self.buf[..end]).unwrap();
        let mut lines = head.split("\r\n");
        let mut first = lines.next()?.split(' ');
        let mut r = request(first.next()?, first.next()?, &json!(null));
        for (k, v) in lines.filter_map(|l| l.split_once(':')) {
            r.headers.insert(k.to_lowercase(), v.trim().to_string());
        }
        let len = r.headers.get("content-length");
        let len: usize = len.map_or(0, |v| v.parse().unwrap());
        r.body = self.buf.get(end + 4..end + 4 + len)?.to_vec();
        Some(r)
    }

    fn answer(mut self, r: &Response) {
        let head = format!(
            "HTTP/1.1 {} -\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\
             connection: close\r\n\r\n",
            r.status,
            r.body.len()
        );
        // It may have stopped waiting a moment ago.
        let _ = self.s.write_all(head.as_bytes());
        let _ = self.s.write_all(&r.body);
    }
}

/// The server's end of a connection: what the test holds of it.
struct ServerEnd {
    ws: WebSocketStream<tokio::io::DuplexStream>,
    stop: tokio::sync::watch::Sender<bool>,
    /// Frames on their way to the node.
    down: VecDeque<Value>,
    /// How many of them the model knows of.
    told: usize,
    over: bool,
    offers: BTreeMap<u64, (Work, i64)>,
}

struct NodeEnd {
    ws: tungstenite::WebSocket<TcpStream>,
    over: bool,
}

struct Machine {
    child: Option<Child>,
    listen: TcpListener,
    held: Vec<Held>,
    server: Option<ServerEnd>,
    node: Option<NodeEnd>,
    /// Of a connection the server ended while this machine stood still: the
    /// node's end, and what it has not read there.
    unread: Option<(NodeEnd, VecDeque<Value>)>,
    /// Frames on their way to the server; they outlive the node's end.
    up: VecDeque<Value>,
    /// How many of them the model knows of.
    told: usize,
    /// Requests by the name the node gave them: the models' number, and all
    /// it said.
    made: BTreeMap<String, (u64, Value)>,
    /// Live processes.
    procs: Vec<Pid>,
}

struct Rig {
    b: Beside<Whole>,
    clock: Shared,
    rt: tokio::runtime::Runtime,
    at: Vec<Machine>,
    /// Something was done while looking: look again.
    again: bool,
    /// The node whose requests that no step delivers are not answered.
    quiet: Option<Node>,
    /// What each thread was seen at last.
    slept: clock::Threads,
    /// The notices the server took, by the name the nodes gave them.
    notices: BTreeSet<String>,
    /// Which one of this process it is, and the step it takes.
    at_step: (u64, u64, String),
}

fn trace() -> bool {
    std::env::var_os("AXE_MBT_TRACE").is_some()
}

/// Really waits.
fn wait(micros: i64) {
    let t = libc::timespec {
        tv_sec: 0,
        tv_nsec: micros * 1000,
    };
    let none = std::ptr::null_mut::<libc::timespec>();
    // SAFETY: a plain sleep.
    unsafe { libc::syscall(libc::SYS_nanosleep, &t, none) };
}

fn kill(pid: Pid, how: libc::c_int) {
    // SAFETY: a process this test started.
    unsafe { libc::kill(pid as libc::pid_t, how) };
}

/// `pid` and all processes under it.
fn tree(pid: Pid) -> Vec<Pid> {
    let mut all = vec![pid];
    let mut i = 0;
    while i < all.len() {
        let tasks = std::fs::read_dir(format!("/proc/{}/task", all[i]));
        for t in tasks.into_iter().flatten().flatten() {
            let c = std::fs::read_to_string(t.path().join("children")).unwrap_or_default();
            all.extend(c.split_whitespace().filter_map(|p| p.parse::<Pid>().ok()));
        }
        i += 1;
    }
    all
}

fn alive(pid: Pid) -> bool {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
    let state = stat.rsplit_once(") ").and_then(|(_, s)| s.chars().next());
    !matches!(state, None | Some('Z' | 'X'))
}

/// Waits until none of `pids` is alive.
fn gone(pids: &[Pid]) {
    while pids.iter().any(|p| alive(*p)) {
        wait(100);
    }
}

impl Machine {
    /// Nothing it said on this connection arrives any more.
    fn nothing_up(&mut self) {
        self.up.clear();
        self.told = 0;
    }
}

impl Rig {
    fn new(clock: Shared) -> Rig {
        Rig::of(Whole::new(), clock)
    }

    fn of(model: Whole, clock: Shared) -> Rig {
        clock.reset(BEGIN);
        let b = Beside::new(model);
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let mut rig = Rig {
            b,
            clock,
            rt,
            at: vec![],
            again: false,
            quiet: None,
            slept: Default::default(),
            notices: BTreeSet::new(),
            at_step: (RIGS.fetch_add(1, SeqCst) + 1, 0, "it begins".into()),
        };
        rig.stands();
        std::fs::create_dir_all(rig.path("procs")).unwrap();
        std::fs::write(rig.path("agent.sh"), AGENT).unwrap();
        for n in 0..NODES {
            let listen = TcpListener::bind("127.0.0.1:0").unwrap();
            listen.set_nonblocking(true).unwrap();
            rig.at.push(Machine {
                child: None,
                listen,
                held: vec![],
                server: None,
                node: None,
                unread: None,
                up: VecDeque::new(),
                told: 0,
                made: BTreeMap::new(),
                procs: vec![],
            });
            rig.furnish(n);
        }
        rig
    }

    /// Service `s` needs no key: its node starts it without a question to
    /// the server. Before anything else happens.
    fn keyless(&mut self, s: usize) {
        self.b.model.keyless.insert(s);
        let sql = "UPDATE services SET api_token=0 WHERE name=?1";
        self.b.keyless.insert(s);
        let done = self.b.write(|c| Ok(c.execute(sql, [SERVICE[s]])?));
        assert_eq!(done.unwrap(), 1);
    }

    /// The bot that owns the services may use node `n` only, and they are
    /// there. Before anything else happens.
    fn alone_on(&mut self, n: Node) {
        self.b.model.sys.alone_on(n);
        self.b.lives_on(n).unwrap();
    }

    fn path(&self, name: &str) -> PathBuf {
        self.b.dir.path().join(name)
    }

    /// The folder of node `n`: its config, one runtime, its journal.
    fn furnish(&self, n: Node) {
        let d = self.path(NODE[n]);
        let runtime = d.join("runtimes/agent");
        for p in ["logs/.dispatcher", "home", "work", "runtimes/agent"] {
            std::fs::create_dir_all(d.join(p)).unwrap();
        }
        let config = format!(
            r#"workspace_root = {work:?}
log_dir = {logs:?}
poll_seconds = 1
drain_abort_seconds = {CUT_AFTER}
[defaults]
max_runs = {MAX_RUNS}
[pool]
total = 8
[services]
stop_grace_seconds = {STOP_AFTER}
stop_warn_seconds = 0
restart_delay_seconds = 1
restart_max_seconds = {PAUSE}
{loops}
[agents.agent]
harness = "claude-code"
cmd = ["sh", {agent:?}, "{{prompt}}"]
bot_args = ["--bot"]
"#,
            work = d.join("work"),
            logs = d.join("logs"),
            agent = self.path("agent.sh"),
            loops = match self.b.model.only_services {
                true => format!(
                    "crash_loop_restarts = {}\nstable_seconds = {}\nescalate_after_seconds = {}",
                    PACE.quick, PACE.stable, PACE.patience
                ),
                false => "crash_loop_restarts = 1".into(),
            },
        );
        std::fs::write(d.join("config.toml"), config).unwrap();
        std::fs::write(
            runtime.join("runtime.toml"),
            format!(
                "agent = \"agent\"\nprobe = []\nlogin_dir = {:?}\n",
                runtime.join("home")
            ),
        )
        .unwrap();
        let journal = json!({"id": NODE[n], "generation": self.b.generation[n],
            "pending": null, "logs": {}});
        std::fs::write(d.join("logs/.dispatcher/journal.json"), journal.to_string()).unwrap();
    }

    fn start(&mut self, n: Node, note: Option<&str>) {
        let d = self.path(NODE[n]);
        let log = std::fs::File::options()
            .create(true)
            .append(true)
            .open(d.join("node.log"))
            .unwrap();
        let at = self.at[n].listen.local_addr().unwrap();
        let mut c = Command::new(std::env::current_exe().unwrap());
        c.args([&own("a_node_of_the_suite"), "--exact", "--nocapture"]);
        c.env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", d.join("home"))
            .env("TMPDIR", d.join("home"))
            .env("DO_NOT_TRACK", "1")
            .env("AXE_CONFIG", d.join("config.toml"))
            .env("AXE_SERVER", format!("http://{at}"))
            .env("AXE_TEST_AGENT", self.path("agent.sh"))
            .env("AXE_TEST_PROCS", self.path("procs"))
            .env(CLOCK, &self.clock.file)
            .env(AS_NODE, &d);
        if let Some(note) = note {
            c.env(NOTE, note);
        }
        c.stdin(Stdio::null())
            .stdout(log.try_clone().unwrap())
            .stderr(log);
        self.at[n].child = Some(dies_with_us(&mut c).spawn().unwrap());
    }

    // --- Rest: every thread sleeps, and nothing new came.

    fn sleep_all(&mut self) {
        let mut i = 0;
        while !self.clock.quiet(&mut self.slept) {
            wait(if i < 40 { 40 } else { 250 });
            i += 1;
        }
    }

    /// Takes in what came from the nodes and the server; whether anything
    /// did.
    fn take_in(&mut self) -> bool {
        let mut new = false;
        for m in &mut self.at {
            while let Ok((s, _)) = m.listen.accept() {
                s.set_nonblocking(true).unwrap();
                s.set_nodelay(true).unwrap();
                m.held.push(Held {
                    s,
                    buf: vec![],
                    req: None,
                    what: What::Unread,
                });
                new = true;
            }
            for h in m.held.iter_mut().filter(|h| h.req.is_none()) {
                h.read();
                h.req = h.whole();
                new |= h.req.is_some();
            }
            if let Some(e) = &mut m.server {
                while !e.over {
                    match e.ws.next().now_or_never() {
                        Some(Some(Ok(f))) if f.is_text() => {
                            e.down
                                .push_back(serde_json::from_str(f.to_text().unwrap()).unwrap());
                            new = true;
                        }
                        Some(Some(Ok(_))) => {}
                        Some(_) => (e.over, new) = (true, true),
                        None => break,
                    }
                }
            }
            if let Some(e) = &mut m.node {
                while !e.over {
                    match e.ws.read() {
                        Ok(f) if f.is_text() => {
                            m.up.push_back(serde_json::from_str(f.to_text().unwrap()).unwrap());
                            new = true;
                        }
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(e))
                            if e.kind() == std::io::ErrorKind::WouldBlock =>
                        {
                            break;
                        }
                        Err(_) => (e.over, new) = (true, true),
                    }
                }
            }
        }
        new
    }

    /// Lets everybody do what they can without time going by.
    fn rest(&mut self) {
        let (mut same, mut news) = (0, 0);
        self.sleep_all();
        while same < 3 {
            match self.take_in() {
                true => {
                    (same, news) = (0, news + 1);
                    assert!(news < 5000, "the nodes and the server never rest");
                }
                false => {
                    same += 1;
                    self.clock.nudge();
                }
            }
            self.sleep_all();
        }
    }
}

/// What a request of a node is to the models.
enum Heard {
    Ask(Work, Option<i64>, Option<Run>, Ask),
    Loop(bool),
    Register,
    Connect,
    Quiet,
}

impl Rig {
    fn silent(&self, n: Node) -> bool {
        self.b.model.nodes[n].link.silent
    }

    /// The program of node `n` is not told to go.
    fn stays(&self, n: Node) -> bool {
        self.b.model.at[n].life == Life::On
    }

    /// The model's work and run behind the server's number of a run.
    fn run(&self, task: bool, v: &Value) -> Result<(Work, Run), String> {
        let id = v["run"].as_i64().unwrap_or_default();
        let known = self.b.known.get(&(task, id)).copied();
        known.ok_or(format!("a run nobody started: {v}"))
    }

    fn understand(&self, r: &Request) -> Result<Heard, String> {
        let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
        let path: Vec<&str> = r.path.iter().map(String::as_str).collect();
        let service = |name: &Value| {
            let i = SERVICE.iter().position(|s| *name == **s);
            i.map(|i| Work(Kind::Service, i))
                .ok_or(format!("an unknown service {name}"))
        };
        match path[..] {
            ["api", "dispatcher", "register"] => return Ok(Heard::Register),
            ["api", "dispatcher", "connect"] => return Ok(Heard::Connect),
            ["api", "dispatcher", "admission" | "log-catalog" | "adopt-logs"] => {
                return Ok(Heard::Quiet)
            }
            ["api", "dispatcher", "service-token"] => {
                let w = service(&v["service"])?;
                return Ok(Heard::Ask(w, v["fence"].as_i64(), None, Ask::Key));
            }
            ["api", "dispatcher", "service-notice"] => {
                let mut about = None;
                for name in v["services"].as_array().into_iter().flatten() {
                    let w = service(name)?;
                    let number = v["fences"][name.as_str().unwrap()].as_i64();
                    about.get_or_insert(Heard::Ask(w, number, None, Ask::Notice));
                }
                return about.ok_or("a notice about nothing".into());
            }
            ["api", "dispatcher", "operation"] => {}
            _ => return Ok(Heard::Loop(false)),
        }
        let b = &v["body"];
        let number = b["fence"].as_i64();
        let task = || {
            let i = self.b.tasks.iter().position(|t| b["task"] == *t);
            i.map(|i| Work(Kind::Task, i)).ok_or("an unknown task")
        };
        let of_run = |task: bool, ask: Ask| {
            let (w, run) = self.run(task, b)?;
            Ok(Heard::Ask(w, number, Some(run), ask))
        };
        match v["op"].as_str().unwrap() {
            "claim" => Ok(Heard::Ask(task()?, number, None, Ask::Claim)),
            "bot_claim" => {
                let i = BOT.iter().position(|n| b["bot"] == **n).unwrap();
                Ok(Heard::Ask(Work(Kind::Bot, i), number, None, Ask::Claim))
            }
            "prepare" => Ok(Heard::Ask(task()?, number, None, Ask::Start)),
            "release" => Ok(Heard::Ask(task()?, number, None, Ask::GiveBack)),
            "run_token" => of_run(b["task"].is_i64(), Ask::Key),
            "drain_abort" => of_run(true, Ask::Cut),
            "finish" => {
                let end = match &b["code"] {
                    _ if b["aborted"] == true => End::Stopped,
                    _ if b["drained"] == true => End::Drained,
                    c if *c == 0 => End::Clean,
                    c if c.is_i64() && b["note"] != "dispatcher stopped" => End::Crash,
                    _ => End::NodeStopped,
                };
                of_run(true, Ask::Finish(end))
            }
            "bot_finish" => {
                let end = match b["reason"].as_str().unwrap() {
                    "exit" if b["code"] == 0 => End::Clean,
                    "exit" | "error" => End::Crash,
                    "stop" => End::Stopped,
                    "fenced" | "dispatcher_stopped" => End::NodeStopped,
                    other => return Err(format!("a bot's run ended: {other}")),
                };
                of_run(false, Ask::Finish(end))
            }
            "block" => Ok(Heard::Ask(task()?, number, None, Ask::Block)),
            "bot_started" | "started" => Ok(Heard::Loop(true)),
            "events" | "task" | "session" | "runtime_layers" | "routine_profile" => {
                Ok(Heard::Loop(false))
            }
            other => Err(format!("an unexpected request {other}: {b}")),
        }
    }

    /// Tells the model what the nodes and the server did by themselves; the
    /// new messages of the server to each node.
    fn look(&mut self) -> Result<[Vec<Msg>; NODES], String> {
        let mut down: [Vec<Msg>; NODES] = Default::default();
        let mut ended = false;
        for (n, down) in down.iter_mut().enumerate() {
            self.look_at_processes(n)?;
            self.look_at_requests(n)?;
            self.look_at_link(n)?;
            *down = self.look_at_server(n)?;
            if let Some(c) = &mut self.at[n].child {
                if let Some(how) = c.try_wait().unwrap() {
                    self.at[n].child = None;
                    self.at[n].held.clear();
                    let s = match how.code() {
                        Some(REFUSED) => Saw::Refuses,
                        Some(code @ (0 | 1)) => Saw::Exits(code == 0),
                        _ => return Err(format!("the program of node {n} broke: {how}")),
                    };
                    self.b.model.saw(n, s)?;
                    ended = true;
                }
            }
        }
        if ended {
            self.no_strays()?;
        }
        Ok(down)
    }

    /// What started just before its node ended did not outlive it.
    fn no_strays(&self) -> Result<(), String> {
        let nodes = self.at.iter().filter_map(|m| m.child.as_ref());
        let theirs: Vec<Pid> = nodes.flat_map(|c| tree(c.id().into())).collect();
        for f in std::fs::read_dir(self.path("procs")).unwrap().flatten() {
            let name = f.file_name().into_string().unwrap();
            let pid = name.strip_suffix(".up").map(|p| p.parse::<Pid>().unwrap());
            if let Some(pid) = pid.filter(|p| alive(*p) && !theirs.contains(p)) {
                return Err(format!("process {pid} outlives its node"));
            }
        }
        Ok(())
    }

    fn look_at_processes(&mut self, n: Node) -> Result<(), String> {
        // That tasks ended may be why its node ends bots, and those services.
        let mut procs = self.at[n].procs.clone();
        let runs = &self.b.model.at[n].runs;
        let kind = |p: &Pid| runs.values().find(|m| m.pid == Some(*p));
        procs.sort_by_key(|p| kind(p).map_or(Kind::Service, |m| m.work.0));
        for pid in procs {
            if !alive(pid) {
                if trace() {
                    println!("       {n} process {pid} is gone");
                }
                self.at[n].procs.retain(|p| *p != pid);
                self.b.model.saw(n, Saw::Gone(pid))?;
            }
        }
        let mut new = vec![];
        for f in std::fs::read_dir(self.path("procs")).unwrap().flatten() {
            let name = f.file_name().into_string().unwrap();
            if let Some(pid) = name.strip_suffix(".up") {
                new.push((pid.parse::<Pid>().unwrap(), f.path()));
            }
        }
        new.sort();
        for (pid, file) in new {
            // Whose it is: its node's is the one it descends from.
            let node = self.at[n].child.as_ref().map(|c| u64::from(c.id()));
            if !node.is_some_and(|c| tree(c).contains(&pid)) {
                continue;
            }
            let said = std::fs::read_to_string(&file).unwrap();
            std::fs::remove_file(&file).unwrap();
            let parts: Vec<&str> = said.trim_end().split('|').collect();
            let mut version = None;
            let (work, run) = match parts[..] {
                [task, "", "", _] => {
                    let id: i64 = task.parse().unwrap();
                    let i = self.b.tasks.iter().position(|t| *t == id).unwrap();
                    let w = Work(Kind::Task, i);
                    let mut runs = self.b.model.at[n].runs.iter();
                    let run = runs.find(|(_, m)| m.work == w && m.pid.is_none() && !m.over);
                    (w, run.map(|(r, _)| *r))
                }
                ["", run, "", _] => {
                    let id: i64 = run.parse().unwrap();
                    let (w, run) = self.run(false, &json!({ "run": id }))?;
                    (w, Some(run))
                }
                [_, _, s, v] => {
                    version = v.parse::<u32>().ok();
                    let i = SERVICE.iter().position(|n| *n == s).unwrap();
                    (Work(Kind::Service, i), None)
                }
                _ => return Err(format!("an unknown process: {said}")),
            };
            if trace() {
                println!("       {n} process {pid} is {work} {run:?}");
            }
            self.at[n].procs.push(pid);
            self.b.model.saw(n, Saw::Up(work, run, pid))?;
            if let Some(v) = version {
                self.b.model.service_up(n, work.1, pid, v)?;
            }
        }
        Ok(())
    }

    fn look_at_requests(&mut self, n: Node) -> Result<(), String> {
        let mut i = 0;
        while i < self.at[n].held.len() {
            let h = &mut self.at[n].held[i];
            if h.read() {
                i += 1;
                continue;
            }
            let h = self.at[n].held.remove(i);
            let s = match h.what {
                What::Known(id) => {
                    let calls = &self.b.model.nodes[n].calls;
                    let c = calls.iter().find(|c| c.id == id);
                    let ask = c.filter(|c| c.work.0 == Kind::Service).map(|c| c.ask);
                    if ask == Some(Ask::Key) {
                        self.no_key(n, id);
                    }
                    Saw::GivesUp(Some(ask.is_some()))
                }
                What::Loop(again) => Saw::GivesUp(Some(!again)),
                What::Register | What::Connect(_) => Saw::GivesUp(None),
                What::Quiet | What::Unread => continue,
            };
            self.b.model.saw(n, s)?;
        }
        // Two threads of a node may ask in the same instant.
        self.at[n].held.sort_by_cached_key(|h| {
            let r = h.req.as_ref()?;
            let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
            Some((r.path.join("/"), v["op"].to_string()))
        });
        for i in 0..self.at[n].held.len() {
            let h = &self.at[n].held[i];
            let Some(r) = h.req.as_ref().filter(|_| matches!(h.what, What::Unread)) else {
                continue;
            };
            let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
            if trace() {
                println!("       {n} asks {} {v}", r.path.join("/"));
            }
            let what = match self.understand(r)? {
                Heard::Ask(work, number, run, ask) => {
                    let also: Vec<(Work, Option<i64>)> = if ask == Ask::Notice {
                        v["services"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .skip(1)
                            .map(|name| {
                                let s = name.as_str().unwrap();
                                let i = SERVICE.iter().position(|n| *n == s).unwrap();
                                (Work(Kind::Service, i), v["fences"][s].as_i64())
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    let name = match ask {
                        Ask::Notice => v["key"].as_str(),
                        _ => v["operation_id"].as_str(),
                    };
                    let before = name.and_then(|k| self.at[n].made.get(k));
                    let calls = &self.b.model.nodes[n].calls;
                    // The models forget the requests of a removed node.
                    let gone = ask == Ask::Notice || self.b.model.nodes[n].removed;
                    let again = before.filter(|(id, _)| !gone || calls.iter().any(|c| c.id == *id));
                    let id = match again {
                        Some((id, said)) => {
                            if ask != Ask::Notice && *said != v {
                                return Err(format!("said again, {said} became {v}"));
                            }
                            let id = *id;
                            self.b.model.saw(n, Saw::AsksAgain(id, work, number))?;
                            id
                        }
                        None => {
                            let s = Saw::Asks {
                                work,
                                number,
                                run,
                                ask,
                            };
                            let id = self.b.model.saw(n, s)?.expect("its number");
                            let stops = v["kind"] == "stopping" && !self.stays(n);
                            if ask == Ask::Notice && self.b.model.only_services && !stops {
                                let of = name.and_then(alert).filter(|a| a.0 == work.1);
                                let (_, a) = of.ok_or(format!("an unexpected notice: {v}"))?;
                                self.b.model.service_alert(n, id, a)?;
                            }
                            if let Some(k) = name {
                                self.at[n].made.insert(k.to_string(), (id, v));
                            }
                            id
                        }
                    };
                    if ask == Ask::Notice {
                        self.b.model.notice_also(n, id, also);
                    }
                    What::Known(id)
                }
                Heard::Loop(noted) => {
                    self.b.model.saw(n, Saw::AsksOther(noted))?;
                    What::Loop(v["op"].is_string())
                }
                Heard::Register => {
                    self.b.model.saw(n, Saw::Dials)?;
                    What::Register
                }
                Heard::Connect => What::Connect(None),
                Heard::Quiet => What::Quiet,
            };
            self.at[n].held[i].what = what;
        }
        Ok(())
    }

    /// The node's word, as the model reads it.
    fn read_up(&self, n: Node, f: &Value) -> Result<Msg, String> {
        let takes = |t: &Value| match (t["tasks"] == true, t["bots"] == true) {
            (true, true) => Msg::Room,
            (_, bots) => Msg::Full { bots },
        };
        if let Some(rid) = f["rid"].as_u64() {
            let e = self.at[n].server.as_ref();
            let offer = e.and_then(|e| e.offers.get(&rid));
            return Ok(match (offer, f["status"].as_str()) {
                (Some((work, number)), Some(s)) => Msg::Answer {
                    work: *work,
                    number: *number,
                    yes: s == "accepted",
                    full: f.get("telemetry").map(|t| match takes(t) {
                        Msg::Full { bots } => (true, !bots),
                        _ => (false, false),
                    }),
                },
                (None, None) if f["ok"] == true => Msg::Read,
                _ if e.is_none() => Msg::Read,
                _ => return Err(format!("node {n} answers what nobody asked: {f}")),
            });
        }
        match f["kind"].as_str().unwrap_or_default() {
            "node_telemetry" => Ok(takes(&f["telemetry"])),
            "reattach_runs" => {
                let mut listed = vec![];
                for r in f["runs"].as_array().unwrap() {
                    let (work, run) = self.run(r["kind"] == "task", r)?;
                    let number = r["fence"].as_i64().unwrap();
                    listed.push(Listed { work, run, number });
                }
                let mut open = vec![];
                for r in f["open_tasks"].as_array().unwrap() {
                    open.push(self.run(true, &json!({ "run": r }))?.1);
                }
                Ok(Msg::Runs(listed, open))
            }
            "service_status" => {
                let mut r = Report {
                    seq: f["seq"].as_u64().unwrap(),
                    doing: self.b.say(&f["statuses"]),
                    ..Default::default()
                };
                for (name, s) in f["statuses"].as_object().unwrap() {
                    let i = SERVICE.iter().position(|n| n == name).unwrap();
                    let number = f["fences"][name].as_i64();
                    let state = s["state"].as_str().unwrap();
                    let pid = s["pid"].as_u64();
                    match (pid, state) {
                        (None, "stopped" | "backoff" | "exited" | "scheduled") => {
                            r.stopped.insert(i, number);
                        }
                        _ => {
                            let p = Process {
                                process: pid.unwrap_or(0),
                                number,
                                stopping: state == "stopping",
                            };
                            r.runs.insert(i, p);
                        }
                    }
                }
                Ok(Msg::Report(r))
            }
            _ => Err(format!("an unexpected message of node {n}: {f}")),
        }
    }

    fn look_at_link(&mut self, n: Node) -> Result<(), String> {
        while let Some(f) = self.at[n].up.get(self.at[n].told).cloned() {
            let m = self.read_up(n, &f)?;
            if trace() {
                println!("       {n} says {m:?}");
            }
            self.b.model.saw(n, Saw::Says(m))?;
            self.at[n].told += 1;
        }
        if self.at[n].node.as_ref().is_some_and(|e| e.over) {
            self.at[n].node = None;
            // The server may have given a sign of life in the same instant.
            let e = self.at[n].server.as_mut();
            let beat = e.is_some_and(|e| {
                let last = e.down.get(e.told);
                let beat = last.is_some_and(|f| f["kind"] == "heartbeat");
                e.told += usize::from(beat);
                beat
            });
            if beat {
                self.b.model.beats(n)?;
            }
            self.b.model.saw(n, Saw::HangsUp)?;
            if !self.silent(n) && self.at[n].server.is_some() {
                self.at[n].server = None;
                self.at[n].nothing_up();
                self.b.model.broken(n);
                self.again = true;
            }
        }
        Ok(())
    }

    fn look_at_server(&mut self, n: Node) -> Result<Vec<Msg>, String> {
        let mut out = vec![];
        while let Some(e) = &mut self.at[n].server {
            let Some(f) = e.down.get(e.told).cloned() else {
                break;
            };
            e.told += 1;
            let m = match f["kind"].as_str() {
                Some("heartbeat") => Msg::Beat,
                _ => self.b.read_frame(&f),
            };
            if let Msg::Offer { work, number } = m {
                let e = self.at[n].server.as_mut().unwrap();
                e.offers.insert(f["rid"].as_u64().unwrap(), (work, number));
            }
            if trace() {
                println!("       {n} is told {m:?}");
            }
            out.push(m);
        }
        if self.at[n].server.as_ref().is_some_and(|e| e.over) {
            self.b.model.hangs_up(n)?;
            self.server_left(n);
        }
        Ok(out)
    }

    /// The server's end of the connection is over: the node hears of it if
    /// anything gets through.
    fn server_left(&mut self, n: Node) {
        let last = self.at[n].server.take().map(|e| e.down);
        self.at[n].nothing_up();
        if self.silent(n) {
            return;
        }
        if let Some(end) = self.at[n].node.take() {
            self.b.model.at[n].unlinked();
            if self.b.model.at[n].frozen.is_some() {
                self.at[n].unread = Some((end, last.unwrap_or_default()));
            }
        }
    }

    /// A service got no key, whatever became of the request: it rests, and
    /// asks anew.
    fn no_key(&mut self, n: Node, id: u64) {
        let calls = &self.b.model.nodes[n].calls;
        let s = calls.iter().find(|c| c.id == id).map(|c| c.work.1);
        self.b.model.drops(n, id);
        if let Some(s) = s {
            self.b.model.no_key(n, s);
        }
    }

    /// Everybody does what they can: the messages of the server but its
    /// signs of life.
    fn settle(&mut self) -> Result<[Vec<Msg>; NODES], String> {
        let mut out: [Vec<Msg>; NODES] = Default::default();
        for _ in 0..2000 {
            self.rest();
            for (n, down) in self.look()?.into_iter().enumerate() {
                for m in down {
                    match m {
                        Msg::Beat => self.b.model.beats(n)?,
                        m => out[n].push(m),
                    }
                }
            }
            if !std::mem::take(&mut self.again) && !self.pass_on()? {
                return Ok(out);
            }
        }
        Err("requests without end".into())
    }

    /// Answers one request the models do not know.
    fn pass_on(&mut self) -> Result<bool, String> {
        for n in 0..NODES {
            let stands = self.b.model.at[n].frozen.is_some();
            if self.silent(n) || self.quiet == Some(n) || stands {
                continue;
            }
            let quiet =
                |h: &Held| matches!(h.what, What::Loop(_) | What::Quiet | What::Connect(None));
            let Some(i) = self.at[n].held.iter().position(quiet) else {
                continue;
            };
            let mut h = self.at[n].held.remove(i);
            let req = h.req.take().unwrap();
            if let What::Connect(at) = &mut h.what {
                let st = Arc::clone(self.b.st());
                match handshake(&st, &req) {
                    Ok(link) => {
                        *at = Some(Box::new(link));
                        h.req = Some(req);
                        self.at[n].held.push(h);
                    }
                    Err(e) => {
                        h.answer(&super::super::error_response(&e));
                        self.b.model.saw(n, Saw::GivesUp(None))?;
                    }
                }
                return Ok(true);
            }
            let open = self.of_open_run(n, &req);
            let r = self.serve(&req);
            if let Some(open) = open.filter(|_| r.status != 503) {
                let right = match open {
                    true => r.status == 200,
                    false => matches!(r.status, 400..=409),
                };
                if !right {
                    let v = String::from_utf8_lossy(&req.body);
                    return Err(format!("answered {}, its run open: {open}: {v}", r.status));
                }
            }
            if req.path.last().is_some_and(|p| p == "admission") && r.status == 200 {
                self.b.model.is_there(n);
            }
            if req.path.last().is_some_and(|p| p == "reconcile") && r.status == 200 {
                self.b.model.saw(n, Saw::Settles)?;
            }
            let v: Value = serde_json::from_slice(&req.body).unwrap_or_default();
            if matches!(h.what, What::Loop(_)) && !(r.status == 503 && v["op"].is_string()) {
                let noted = match v["op"] == "bot_started" {
                    true => Some(self.run(false, &v["body"])?.1),
                    false => None,
                };
                self.b.model.replied(n, None, noted);
            }
            h.answer(&r);
            return Ok(true);
        }
        Ok(false)
    }

    /// Whether `r` says that a run began which node `n` still has.
    fn of_open_run(&self, n: Node, r: &Request) -> Option<bool> {
        let v: Value = serde_json::from_slice(&r.body).ok()?;
        let task = match v["op"].as_str()? {
            "started" => true,
            "bot_started" => false,
            _ => return None,
        };
        let (w, run) = self.run(task, &v["body"]).ok()?;
        let open = self.b.model.open(w);
        Some(open.is_some_and(|o| (o.node, o.run) == (n, run)))
    }

    fn serve(&self, r: &Request) -> Response {
        let query: Vec<String> = r.query.iter().map(|(k, v)| format!("{k}={v}")).collect();
        let path = format!("/{}?{}", r.path.join("/"), query.join("&"));
        let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
        call(self.b.st(), &r.method, &path, &v)
    }

    // --- Steps.

    fn later(&mut self, secs: Secs) -> Result<(), String> {
        for _ in 0..secs {
            let end = self.clock.now() + 1;
            loop {
                let whole = self.clock.pass(end);
                if whole {
                    self.b.model.second();
                    self.stands();
                    keep_leases(self.b.st());
                }
                self.nothing_new()?;
                self.beat()?;
                if whole {
                    break;
                }
            }
            self.b.model.owes()?;
            self.b.model.check()?;
        }
        Ok(())
    }

    fn nothing_new(&mut self) -> Result<(), String> {
        let out = self.settle()?;
        match out.iter().all(Vec::is_empty) {
            true => Ok(()),
            false => Err(format!("the server says by itself: {out:?}")),
        }
    }

    /// A sign of life on a link with nothing else on it gets through.
    fn beat(&mut self) -> Result<(), String> {
        for n in 0..NODES {
            let l = &self.b.model.nodes[n].link;
            let alone = l.down.len() == 1 && l.down[0].message == Msg::Beat && l.up.is_empty();
            if alone && self.b.model.can(&Do::Carry(n)) {
                self.carry(n)?;
                self.nothing_new()?;
                while self.b.model.can(&Do::Hear(n)) {
                    self.hear(n)?;
                }
            }
        }
        Ok(())
    }

    fn carry(&mut self, n: Node) -> Result<(), String> {
        let e = self.at[n].server.as_mut().unwrap();
        let f = e.down.pop_front().unwrap();
        e.told -= 1;
        self.b.model.carried(n);
        let node = self.at[n].node.as_mut().unwrap();
        // It may just have ended the connection.
        let _ = node.ws.send(Message::text(f.to_string()));
        Ok(())
    }

    fn hear(&mut self, n: Node) -> Result<(), String> {
        let f = self.at[n].up.pop_front().unwrap();
        self.at[n].told -= 1;
        let mut want: [Vec<Msg>; NODES] = Default::default();
        for (n, m) in self.b.model.take(&Step::Hear(n)) {
            want[n].push(m);
        }
        let ws = &mut self.at[n].server.as_mut().unwrap().ws;
        ws.send(Message::text(f.to_string()))
            .now_or_never()
            .expect("room for a message")
            .map_err(|e| format!("the server does not listen: {e}"))?;
        let got = self.settle()?;
        match got == want {
            true => Ok(()),
            false => Err(format!("the server said {got:?} at once, not {want:?}")),
        }
    }

    fn arrive(&mut self, n: Node, id: u64, lost: bool) -> Result<(), String> {
        let known = |h: &Held| matches!(h.what, What::Known(i) if i == id);
        let i = self.at[n].held.iter().position(known).unwrap();
        let mut h = self.at[n].held.remove(i);
        let req = h.req.take().unwrap();
        let mut calls = self.b.model.nodes[n].calls.iter();
        let c = calls.find(|c| c.id == id).cloned();
        let r = self.serve(&req);
        // Of a node removed since; nothing of it counts.
        let Some(c) = c else {
            self.b.model.saw(n, Saw::GivesUp(Some(false)))?;
            if !lost {
                h.answer(&r);
            }
            return self.nothing_new();
        };
        let v: Value = serde_json::from_slice(&req.body).unwrap();
        // Two nodes may tell of the same crash loop in the same second.
        let key = v["key"].as_str().filter(|_| c.ask == Ask::Notice);
        if key.is_some_and(|k| self.notices.contains(k)) {
            self.b.model.told_before(n, id);
        }
        if let Some(k) = key.filter(|_| r.status == 200) {
            self.notices.insert(k.to_string());
        }
        let reply = match c.work.0 {
            Kind::Service => self.b.service_answered_as(n, &c, &r, lost)?,
            _ => self.b.answered_as(n, &c, &v, &r, lost)?,
        };
        if lost {
            drop(h);
            if c.work.0 == Kind::Service {
                if c.ask == Ask::Key {
                    self.no_key(n, id);
                }
                self.b.model.saw(n, Saw::GivesUp(Some(true)))?;
            }
        } else {
            if reply != Reply::Unknown {
                self.b.model.replied(n, Some((&c, reply)), None);
            }
            h.answer(&r);
        }
        self.nothing_new()
    }

    fn dial(&mut self, n: Node) -> Result<(), String> {
        let register = |h: &Held| matches!(h.what, What::Register);
        let i = self.at[n].held.iter().position(register).unwrap();
        let mut h = self.at[n].held.remove(i);
        let req = h.req.take().unwrap();
        let r = self.serve(&req);
        self.b.model.take(&Step::Dial(n));
        match (self.b.model.nodes[n].removed, r.status) {
            (false, 200) => {
                let g = parsed(&r)["generation"].as_str().unwrap().to_string();
                self.b.generation[n] = g;
            }
            (true, 400..=499) => {
                self.b.model.saw(n, Saw::GivesUp(None))?;
            }
            (removed, _) => {
                return Err(format!("node {n} dials (removed: {removed}): {}", text(&r)))
            }
        }
        h.answer(&r);
        self.nothing_new()
    }

    fn connect(&mut self, n: Node) -> Result<(), String> {
        let ready = |h: &Held| matches!(h.what, What::Connect(Some(_)));
        let i = self.at[n].held.iter().position(ready).unwrap();
        let mut h = self.at[n].held.remove(i);
        let What::Connect(Some(link)) = h.what else {
            unreachable!("found above")
        };
        // Removed since the server looked who it is.
        if self.b.model.nodes[n].removed {
            drop(h.s);
            self.b.model.saw(n, Saw::GivesUp(None))?;
            return self.nothing_new();
        }
        let (ours, theirs) = tokio::io::duplex(1 << 22);
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let st = Arc::clone(self.b.st());
        let accept = link.accept.clone();
        self.rt.spawn(async move {
            let ws = WebSocketStream::from_raw_socket(theirs, Role::Server, None).await;
            // Why it ended is the model's to say.
            let _ = super::run(&st, ws, &link, stopped).await;
        });
        let ws = WebSocketStream::from_raw_socket(ours, Role::Client, None);
        let end = ServerEnd {
            ws: ws.now_or_never().unwrap(),
            stop,
            down: VecDeque::new(),
            told: 0,
            over: false,
            offers: BTreeMap::new(),
        };
        // The connection before ends by itself: its place is taken.
        let old = self.at[n].server.replace(end);
        self.sleep_all();
        drop(old);
        let _ = h.s.write_all(
            format!(
                "HTTP/1.1 101 -\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\
                 sec-websocket-accept: {accept}\r\n\r\n"
            )
            .as_bytes(),
        );
        self.at[n].node = Some(NodeEnd {
            ws: tungstenite::WebSocket::from_raw_socket(h.s, Role::Server, None),
            over: false,
        });
        self.at[n].nothing_up();
        self.b.model.take(&Step::Connect(n));
        self.b.model.did(&Do::Connect(n));
        self.nothing_new()
    }

    fn pass(&mut self) -> Result<(), String> {
        super::super::scheduler::pass(self.b.st())
            .map_err(|e| format!("the pass failed: {e:#}"))?;
        let sent = self.settle()?;
        let mut seen = Passed {
            sent,
            after: true,
            ..Default::default()
        };
        for (kind, id, node, number, state, until) in self.b.leases() {
            if kind == "service" {
                let w = self.b.work(&kind, &id);
                seen.services[w.1] = Some((node, number, until, state == "running"));
            }
        }
        for (s, known) in seen.known.iter_mut().enumerate() {
            *known = match self.b.model.services[s].there {
                true => self.b.service(&self.b.st().conn(), s).1,
                false => self.b.model.services[s].seen,
            };
        }
        if self.b.model.sys.only_services {
            seen.words = Some(self.b.heard(&self.b.st().conn())?);
        }
        self.b.model.passed(&seen)
    }

    fn restart(&mut self) -> Result<(), String> {
        let ends: Vec<ServerEnd> = self.at.iter_mut().filter_map(|m| m.server.take()).collect();
        for e in &ends {
            e.stop.send(true).unwrap();
        }
        self.sleep_all();
        drop(ends);
        for m in &mut self.at {
            m.held.iter_mut().for_each(|h| {
                if let What::Connect(at) = &mut h.what {
                    *at = None;
                }
            });
        }
        // What was let in and not connected goes with the server.
        for n in 0..NODES {
            let at = |h: &Held| matches!(h.what, What::Connect(_));
            if let Some(i) = self.at[n].held.iter().position(at) {
                self.at[n].held.remove(i);
                self.b.model.saw(n, Saw::GivesUp(None))?;
            }
        }
        self.b.restart();
        self.b.model.take(&Step::Restart);
        self.b.model.did(&Do::All(Step::Restart));
        for n in 0..NODES {
            self.server_left(n);
        }
        self.nothing_new()
    }

    /// Both ends learn what happened while nothing got through.
    fn back(&mut self, n: Node) -> Result<(), String> {
        self.b.model.take(&Step::Back(n));
        match (self.at[n].server.is_some(), self.at[n].node.is_some()) {
            (false, true) => self.server_left(n),
            (true, false) => {
                self.at[n].server = None;
                self.at[n].nothing_up();
                self.b.model.broken(n);
            }
            _ => {}
        }
        self.nothing_new()
    }

    /// Tells the process of `w` on `n` what to do.
    fn tell(&self, n: Node, w: Work, how: &str) {
        let at = &self.b.model.at[n];
        let pid = match w.0 {
            Kind::Service => at.services[&w.1].pid,
            _ => {
                let mut runs = at.runs.values().filter(|m| m.work == w);
                runs.find_map(|m| m.pid).unwrap()
            }
        };
        let mut f = std::fs::File::options()
            .read(true)
            .write(true)
            .open(self.path("procs").join(format!("{pid}.in")))
            .unwrap();
        f.write_all(format!("{how}\n").as_bytes()).unwrap();
        gone(&[pid]);
    }

    fn take(&mut self, d: &Do) -> Result<(), String> {
        match *d {
            Do::All(Step::Pass) => self.pass(),
            Do::All(Step::Later(s)) => self.later(s),
            Do::All(Step::Restart) => self.restart(),
            Do::All(Step::Back(n)) => self.back(n),
            Do::All(s) => {
                self.b.owner(&s)?;
                let mut want: [Vec<Msg>; NODES] = Default::default();
                for (n, m) in self.b.model.take(&s) {
                    want[n].push(m);
                }
                self.b.model.did(d);
                let got = self.settle()?;
                match got == want {
                    true => Ok(()),
                    false => Err(format!("the server said {got:?} at once, not {want:?}")),
                }
            }
            Do::Carry(n) => {
                self.carry(n)?;
                self.nothing_new()
            }
            Do::Hear(n) => self.hear(n),
            Do::Arrive(n, id, lost) => self.arrive(n, id, lost),
            Do::Dial(n) => self.dial(n),
            Do::Connect(n) => self.connect(n),
            Do::End(n, w, end) => {
                self.b.model.did(d);
                let how = if end == End::Clean {
                    "exit 0"
                } else {
                    "exit 1"
                };
                self.tell(n, w, how);
                self.nothing_new()
            }
            Do::Fail(n, s) => {
                self.b.model.did(d);
                self.tell(n, Work(Kind::Service, s), "exit 1");
                self.nothing_new()
            }
            Do::EndsWell(n, s) => {
                self.b.model.did(d);
                self.tell(n, Work(Kind::Service, s), "exit 0");
                self.nothing_new()
            }
            Do::Break(n) => {
                (self.at[n].server, self.at[n].node) = (None, None);
                self.at[n].nothing_up();
                self.b.model.did(d);
                self.nothing_new()
            }
            Do::HalfBreak(n) => {
                self.at[n].node = None;
                self.b.model.did(d);
                self.nothing_new()
            }
            Do::Kill(n) => {
                self.kill(n);
                (self.at[n].server, self.at[n].node) = (None, None);
                self.at[n].nothing_up();
                self.b.model.did(d);
                self.nothing_new()
            }
            Do::Boot(n) => {
                self.b.model.did(d);
                self.start(n, None);
                self.nothing_new()
            }
            Do::Reconcile(n) => {
                self.start(n, Some("nothing of it is alive"));
                loop {
                    self.rest();
                    if let Some(how) = self.at[n].child.as_mut().unwrap().try_wait().unwrap() {
                        self.at[n].child = None;
                        self.at[n].held.clear();
                        self.b.model.did(d);
                        return match how.success() {
                            true => self.nothing_new(),
                            false => Err(format!("node {n} was not settled: {how}")),
                        };
                    }
                    let h = self.at[n].held.pop();
                    let mut h = h.ok_or("the node neither asks nor ends")?;
                    let r = self.serve(&h.req.take().unwrap());
                    h.answer(&r);
                }
            }
            Do::Settle(n) => {
                let path = format!("/api/nodes/{}/reconcile", NODE[n]);
                let r = call(self.b.st(), "POST", &path, &json!({"note": "it is dead"}));
                if r.status != 200 {
                    return Err(format!("node {n} was not settled: {}", text(&r)));
                }
                self.b.model.did(d);
                self.nothing_new()
            }
            Do::Leave(n) | Do::Halt(n) => {
                self.b.model.did(d);
                let how = match d {
                    Do::Leave(_) => libc::SIGUSR1,
                    _ => libc::SIGTERM,
                };
                kill(self.at[n].child.as_ref().unwrap().id().into(), how);
                self.nothing_new()
            }
            Do::Freeze(n, _) => {
                self.b.model.did(d);
                self.signal(n, libc::SIGSTOP);
                self.nothing_new()
            }
            Do::Thaw(n) => self.thaw(n),
        }
    }

    /// The program of `n` and all it runs get signal `how`.
    fn signal(&self, n: Node, how: libc::c_int) {
        let c = self.at[n].child.as_ref().unwrap();
        tree(c.id().into()).iter().for_each(|p| kill(*p, how));
    }

    /// Node `n` goes on, after so long that it may not take what waits in its
    /// socket: that is there when it looks. What it may take, it gets
    /// in steps of its own; of a connection that is over, the network lost it.
    fn thaw(&mut self, n: Node) -> Result<(), String> {
        let (since, asleep) = self.b.model.at[n].frozen.unwrap();
        if asleep {
            let slept = self.b.model.now - since;
            self.clock.slept(n, slept as i64);
        }
        let deaf = self.b.model.deaf(n);
        let silent = self.silent(n);
        let m = &mut self.at[n];
        let put = |end: &mut NodeEnd, all: &VecDeque<Value>| {
            for f in all.iter().filter(|_| deaf) {
                let _ = end.ws.send(Message::text(f.to_string()));
            }
        };
        if let Some((mut end, all)) = m.unread.take() {
            put(&mut end, &all);
        }
        if let (Some(s), Some(end), false) = (&m.server, &mut m.node, silent) {
            put(end, &s.down);
        }
        self.b.model.did(&Do::Thaw(n));
        self.signal(n, libc::SIGCONT);
        self.nothing_new()
    }

    fn kill(&mut self, n: Node) {
        self.at[n].unread = None;
        if let Some(mut c) = self.at[n].child.take() {
            // Its program first, so it cannot say a last word.
            let all = tree(c.id().into());
            all.iter().for_each(|p| kill(*p, libc::SIGSTOP));
            all.iter().for_each(|p| kill(*p, libc::SIGKILL));
            c.wait().unwrap();
            gone(&all);
        }
        self.at[n].procs.clear();
        self.at[n].held.clear();
        self.at[n].made.clear();
    }

    /// The requests that wait, as steps.
    fn requests(&self) -> [Vec<Do>; NODES] {
        let mut out: [Vec<Do>; NODES] = Default::default();
        for (n, out) in out.iter_mut().enumerate() {
            for h in &self.at[n].held {
                match &h.what {
                    What::Known(id) => out.push(Do::Arrive(n, *id, false)),
                    What::Register => out.push(Do::Dial(n)),
                    What::Connect(Some(_)) => out.push(Do::Connect(n)),
                    _ => {}
                }
            }
        }
        out
    }

    fn checked(&mut self, d: &Do) -> Result<(), String> {
        let before = self.b.model.shape();
        self.take(d)?;
        let changed = before != self.b.model.shape();
        self.b.model.cov.step(&d.kind(), changed);
        self.b.compare()?;
        self.b.forget_keys();
        for (n, p) in self.b.model.nodes.iter().enumerate() {
            let waits = self.at[n].server.is_some();
            if p.removed && waits != p.link.open() {
                return Err(format!("the server waits for removed node {n}: {waits}"));
            }
        }
        self.b.model.owes()?;
        self.b.model.check()
    }

    /// The next step on the way to calm.
    fn calm(&self) -> Option<Do> {
        let m = &self.b.model;
        let mut list = vec![];
        for (n, waits) in self.requests().into_iter().enumerate() {
            list.extend([Do::Thaw(n), Do::All(Step::Back(n))]);
            if !m.nodes[n].removed {
                list.extend([Do::Reconcile(n), Do::Boot(n)]);
            }
            list.extend(waits.into_iter().filter(|_| !m.nodes[n].removed));
            list.extend([Do::Hear(n), Do::Carry(n), Do::All(Step::Drain(n, false))]);
            // A node that goes waits for its runs.
            if m.at[n].life != Life::On {
                let runs = m.at[n].runs.values();
                list.extend(runs.map(|r| Do::End(n, r.work, End::Clean)));
            }
        }
        for t in 0..self.b.tasks.len() {
            list.push(Do::All(Step::Protect(t, false)));
        }
        list.into_iter().find(|d| m.can(d))
    }
}

impl Rig {
    /// Writes down how far it is, for the process that watches.
    fn stands(&self) {
        let Some(file) = std::env::var_os(KEPT) else {
            return;
        };
        let (rig, step, what) = &self.at_step;
        let now = self.b.model.now;
        let mut text = format!("sequence {rig} it ran, step {step}, at {now} s: {what}\n");
        for (n, m) in self.at.iter().enumerate() {
            for r in m.held.iter().filter_map(|h| h.req.as_ref()) {
                let v: Value = serde_json::from_slice(&r.body).unwrap_or_default();
                let op = v["op"].as_str().unwrap_or_default();
                text += &format!("by then node {n} waited for {} {op}\n", r.path.join("/"));
            }
        }
        std::fs::write(file, text).unwrap();
    }

    /// `e`, with what the nodes wrote.
    fn explain(&self, e: String) -> String {
        let log = |n: &str| std::fs::read_to_string(self.path(n).join("node.log"));
        let logs = NODE.map(|n| format!("-- node {n} wrote:\n{}", log(n).unwrap_or_default()));
        match trace() {
            true => format!("{e}\n{}", logs.join("\n")),
            false => e,
        }
    }
}

impl Subject for Rig {
    type Step = Do;

    fn steps(&self) -> Vec<(u64, Do)> {
        self.b.model.steps(&self.requests())
    }

    fn can(&self, d: &Do) -> bool {
        let there = match d {
            Do::Arrive(n, id, _) => self.requests()[*n].contains(&Do::Arrive(*n, *id, false)),
            Do::Dial(n) | Do::Connect(n) => self.requests()[*n].contains(d),
            _ => true,
        };
        there && self.b.model.can(d)
    }

    fn step(&mut self, d: &Do) -> Result<(), String> {
        if trace() {
            println!("{:>4} {d}", self.b.model.now);
        }
        self.at_step.1 += 1;
        self.at_step.2 = d.to_string();
        self.stands();
        self.checked(d).map_err(|e| self.explain(e))
    }

    fn end(&mut self) -> Result<(), String> {
        let said = |e: String| format!("then, with every node back and all said: {e}");
        // Some things take a hold's time to come right; then they stay so.
        let mut right = 0;
        for _ in 0..40 {
            for _ in 0..300 {
                let Some(d) = self.calm() else { break };
                self.step(&d).map_err(|e| said(format!("{d}: {e}")))?;
            }
            right = match self.b.model.agree() {
                Ok(()) => right + 1,
                Err(_) => 0,
            };
            if right == 4 {
                return Ok(());
            }
            for s in [Step::Pass, Step::Later(6)] {
                self.step(&Do::All(s))
                    .map_err(|e| said(format!("{s}: {e}")))?;
            }
        }
        self.b
            .model
            .agree()
            .map_err(said)
            .map_err(|e| self.explain(e))
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        for n in 0..NODES {
            self.kill(n);
        }
        for m in &mut self.at {
            m.server = None;
        }
    }
}

fn own(test: &str) -> String {
    let (_, path) = module_path!().split_once("::").unwrap();
    format!("{path}::{test}")
}

fn number(var: &str) -> Option<u64> {
    std::env::var(var).ok().and_then(|v| v.parse().ok())
}

// --- The processes that run sequences.

/// Set for a process that runs a share of the suite: `<seed> <cases>`, or
/// the name of one of [`STORIES`].
const SHARE: &str = "AXE_TEST_NODE_SHARE";
/// After that, of one with services only.
const SERVICES_ONLY: &str = " services";
/// Where it writes what it reached.
const REACHED: &str = "AXE_TEST_NODE_REACHED";

/// Set for the process that runs it, under the one that keeps it: the file
/// it writes to how far it is.
const KEPT: &str = "AXE_TEST_NODE_KEPT";

/// How many sequences this process began, those to cut one down too.
static RIGS: AtomicU64 = AtomicU64::new(0);

/// Not a test of its own: a share of the sequences, with a clock of its own.
#[test]
fn a_share_of_the_suite() {
    let Ok(share) = std::env::var(SHARE) else {
        return;
    };
    if std::env::var_os(KEPT).is_none() {
        keep();
    }
    let dir = tempfile::tempdir().unwrap();
    let clock = Shared::create(&dir.path().join("clock"), BEGIN);
    let mut all = Coverage::default();
    let story = STORIES.iter().find(|(name, _)| *name == share);
    let svc_story = SERVICE_STORIES.iter().find(|(name, _)| *name == share);
    let failed = match (story, svc_story, share.split_once(' ')) {
        (Some((_, story)), _, _) => {
            let mut rig = Rig::new(clock);
            let r = story(&mut rig).map_err(|e| rig.explain(e));
            let r = r.and_then(|()| rig.end());
            all.merge(&rig.b.model.cov);
            r.err()
        }
        (_, Some((_, story)), _) => {
            let mut rig = Rig::of(Whole::of_services(), clock);
            let r = story(&mut rig).map_err(|e| rig.explain(e));
            let r = r.and_then(|()| rig.end());
            all.merge(&rig.b.model.cov);
            r.err()
        }
        (_, _, Some((seed, cases))) => {
            let (cases, services) = match cases.strip_suffix(SERVICES_ONLY) {
                Some(cases) => (cases, true),
                None => (cases, false),
            };
            let seed: u64 = seed.parse().unwrap();
            let config = Config {
                seed,
                cases: cases.parse().unwrap(),
                part: (0, 1),
                steps: STEPS,
                tries: if trace() { 0 } else { 40 },
            };
            // The processes begin at different goals, and go round.
            let from = seed % PROCESSES * GOALS.len() as u64 / PROCESSES;
            let mut goals = GOALS.into_iter().cycle().skip(from as usize);
            let mut stories = (seed % PROCESSES..).step_by(PROCESSES as usize);
            let new = || {
                if services {
                    let mut rig = Rig::of(Whole::of_services(), clock.clone());
                    rig.b.model.goal = goals.next();
                    rig.b.model.story = stories.next().unwrap_or(0) as usize;
                    (0..SERVICES).for_each(|s| rig.keyless(s));
                    if rig.b.model.begins_alone() {
                        rig.alone_on(0);
                    }
                    return rig;
                }
                let mut rig = Rig::new(clock.clone());
                rig.b.model.goal = goals.next();
                // One of the services, by the process.
                rig.keyless(seed as usize % SERVICES);
                if seed / 2 % 2 == 1 {
                    rig.alone_on(0);
                }
                rig
            };
            let r = explore(config, new, |r: Rig| all.merge(&r.b.model.cov));
            r.err().map(|f| f.to_string())
        }
        _ => panic!("no such share: {share}"),
    };
    if let Some(why) = failed {
        panic!("the nodes, the server and the models disagree\n{why}");
    }
    if let Some(file) = std::env::var_os(REACHED) {
        std::fs::write(file, all.text()).unwrap();
    }
}

/// `c` is killed when the thread that starts it ends.
fn dies_with_us(c: &mut Command) -> &mut Command {
    use std::os::unix::process::CommandExt;
    let set = || match unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) } {
        0 => Ok(()),
        _ => Err(std::io::Error::last_os_error()),
    };
    // SAFETY: one plain call of the kernel.
    unsafe { c.pre_exec(set) }
}

/// How long a share may stand still: many times what a second of its clock
/// takes. See [`Watch::stuck`].
const STILL: Duration = Duration::from_secs(60);
/// Whatever the reason.
const AT_MOST: Duration = Duration::from_secs(300);

/// Whether the share under this process gets on.
struct Watch {
    file: PathBuf,
    said: String,
    since: Instant,
    looked: Instant,
    /// How long of that a thread waited for the disk.
    disk: Duration,
    /// What each thread had by then.
    had: BTreeMap<Pid, (Duration, Duration)>,
}

impl Watch {
    fn new(file: PathBuf) -> Watch {
        Watch {
            file,
            said: String::new(),
            since: Instant::now(),
            looked: Instant::now(),
            disk: Duration::ZERO,
            had: BTreeMap::new(),
        }
    }

    /// The threads of every process under this one: how long each had a
    /// processor, and how long it waited for one.
    fn threads() -> BTreeMap<Pid, (Duration, Duration)> {
        let all = tree(std::process::id().into());
        let tasks = all[1..].iter().map(|p| format!("/proc/{p}/task"));
        let tasks = tasks.flat_map(std::fs::read_dir).flatten().flatten();
        let had = tasks.filter_map(|t| {
            let s = std::fs::read_to_string(t.path().join("schedstat")).ok()?;
            let mut n = s.split_whitespace().map(|n| n.parse().ok());
            let (ran, waited) = (n.next()??, n.next()??);
            let tid = t.file_name().to_str()?.parse().ok()?;
            Some((
                tid,
                (Duration::from_nanos(ran), Duration::from_nanos(waited)),
            ))
        });
        had.collect()
    }

    /// Whether a thread under this process waits for the disk.
    fn on_disk() -> bool {
        let all = tree(std::process::id().into());
        let tasks = all[1..].iter().map(|p| format!("/proc/{p}/task"));
        let mut tasks = tasks.flat_map(std::fs::read_dir).flatten().flatten();
        tasks.any(|t| {
            let stat = std::fs::read_to_string(t.path().join("stat")).unwrap_or_default();
            stat.rsplit_once(") ").is_some_and(|s| s.1.starts_with('D'))
        })
    }

    /// Why the share is stuck, if it is. A slow machine is no reason: what
    /// counts is the time in which none of its threads waited for a
    /// processor or for the disk, or the time they had a processor.
    fn stuck(&mut self) -> Option<String> {
        let (on_disk, now) = (Watch::on_disk(), Instant::now());
        if on_disk {
            self.disk += now - self.looked;
        }
        self.looked = now;
        let said = std::fs::read_to_string(&self.file).unwrap_or_default();
        if said != self.said {
            (self.said, self.since, self.had) = (said, Instant::now(), Watch::threads());
            self.disk = Duration::ZERO;
            return None;
        }
        let still = self.since.elapsed();
        if still < STILL {
            return None;
        }
        let (mut ran, mut waited) = (Duration::ZERO, Duration::ZERO);
        for (tid, now) in Watch::threads() {
            let had = self.had.get(&tid).copied().unwrap_or_default();
            ran += now.0.saturating_sub(had.0);
            waited += now.1.saturating_sub(had.1);
        }
        let slow = waited + self.disk;
        let stuck = ran >= STILL || still.saturating_sub(slow) >= STILL || still >= AT_MOST;
        stuck.then(|| {
            format!(
                "it stands still for {still:.0?} (its threads ran for {ran:.1?}, and waited \
                 {waited:.1?} for a processor and {:.1?} for the disk)\n{}{}",
                self.disk,
                self.said,
                waits()
            )
        })
    }
}

/// What each thread of every process under this one waits for.
fn waits() -> String {
    let mut out = String::new();
    for p in &tree(std::process::id().into())[1..] {
        let read = |f: &str| std::fs::read(format!("/proc/{p}/{f}")).unwrap_or_default();
        let env = String::from_utf8_lossy(&read("environ")).into_owned();
        let var = |k: &str| {
            let mut all = env.split('\0').filter_map(|v| v.split_once('='));
            all.find(|v| v.0 == k).map(|v| v.1.to_string())
        };
        let args = String::from_utf8_lossy(&read("cmdline")).replace('\0', " ");
        let what = match var(AS_NODE).as_deref().and_then(|d| d.rsplit('/').next()) {
            // An agent has the variables of its node.
            Some(n) if args.contains("a_node_of_the_suite") => format!("node {n}"),
            None if var(KEPT).is_some() => "the test and the server".into(),
            _ => args,
        };
        out += &format!("process {p}, {what}:\n");
        let tasks = std::fs::read_dir(format!("/proc/{p}/task"));
        for t in tasks.into_iter().flatten().flatten() {
            let read = |f: &str| std::fs::read_to_string(t.path().join(f)).unwrap_or_default();
            let stat = read("stat");
            let state = stat.rsplit_once(") ").and_then(|s| s.1.chars().next());
            out += &format!(
                "  {}: {} in {}, system call {}\n",
                read("comm").trim(),
                state.unwrap_or('?'),
                read("wchan"),
                read("syscall").split(' ').next().unwrap_or_default().trim(),
            );
        }
    }
    out
}

/// Runs this program again as the share, and ends as it does. An agent whose
/// node is gone falls to this process: it takes in every one that ended, and
/// leaves none behind, however the share ended and also when it is itself
/// told to end, or its parent is gone. It ends a share that is stuck.
fn keep() -> ! {
    let stop = Arc::new(AtomicBool::new(false));
    for s in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        signal(s, &stop);
    }
    // SAFETY: plain calls of the kernel.
    unsafe {
        assert_eq!(libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0), 0);
        assert_eq!(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM), 0);
    }
    let at = std::env::temp_dir().join(format!("share-{}", std::process::id()));
    let mut c = Command::new(std::env::current_exe().unwrap());
    c.args([&own("a_share_of_the_suite"), "--exact", "--nocapture"]);
    let share = dies_with_us(c.env(KEPT, &at)).spawn().unwrap().id();
    let mut watch = Watch::new(at);
    let mut code = None;
    let (mut looks, mut late) = (0, 0);
    loop {
        let mut how = 0;
        // SAFETY: a place for a number. Nobody else here waits for a child.
        match unsafe { libc::waitpid(-1, &mut how, libc::WNOHANG) } {
            // None is left.
            -1 => {
                let _ = std::fs::remove_file(&watch.file);
                std::process::exit(code.unwrap_or(1))
            }
            0 => {
                looks += 1;
                // One that the kernel does not let go of.
                let ends = code.is_some() || stop.load(SeqCst);
                late += u32::from(ends);
                if late > 12_000 {
                    println!("still there:\n{}", waits());
                    std::process::exit(1);
                }
                if !ends && looks % 200 == 0 {
                    if let Some(why) = watch.stuck() {
                        let share = std::env::var(SHARE).unwrap();
                        let seed = share.split_once(' ').filter(|s| s.0.parse::<u64>().is_ok());
                        match seed {
                            Some((seed, _)) => println!("seed {seed}: {why}"),
                            None => println!("{share}: {why}"),
                        }
                        code = Some(1);
                    }
                }
                if code.is_some() || stop.load(SeqCst) {
                    let all = tree(std::process::id().into());
                    all[1..].iter().for_each(|p| kill(*p, libc::SIGKILL));
                }
                wait(5000);
            }
            pid if pid as u32 == share && code.is_none() => {
                code = Some(match libc::WIFEXITED(how) {
                    true => libc::WEXITSTATUS(how),
                    false => 1,
                });
            }
            _ => {}
        }
    }
}

/// Runs each share in a process of its own, all at once; what they reached.
fn run(shares: &[String]) -> Coverage {
    let dir = tempfile::tempdir().unwrap();
    let file = |i: usize| dir.path().join(i.to_string());
    let started: Vec<Child> = shares
        .iter()
        .enumerate()
        .map(|(i, share)| {
            let out = std::fs::File::create(file(i)).unwrap();
            // All it writes goes with this folder.
            let tmp = dir.path().join(format!("t{i}"));
            std::fs::create_dir(&tmp).unwrap();
            let mut c = Command::new(std::env::current_exe().unwrap());
            c.args([&own("a_share_of_the_suite"), "--exact", "--nocapture"])
                .env(SHARE, share)
                .env("TMPDIR", tmp)
                .env(REACHED, file(i).with_extension("reached"))
                .stdin(Stdio::null())
                .stdout(out.try_clone().unwrap())
                .stderr(out);
            c.spawn().unwrap()
        })
        .collect();
    let ended: Vec<bool> = started
        .into_iter()
        .map(|mut c| c.wait().unwrap().success())
        .collect();
    let mut all = Coverage::default();
    for (i, ok) in ended.into_iter().enumerate() {
        let out = std::fs::read_to_string(file(i)).unwrap_or_default();
        assert!(ok, "{}: {out}", shares[i]);
        let reached = std::fs::read_to_string(file(i).with_extension("reached"));
        let reached = reached.expect("a share that ran says what it reached");
        all.merge(&Coverage::read(&reached).unwrap());
    }
    all
}

/// The sequences are shared out: each process begins with its own seed.
const PROCESSES: u64 = 4;

/// Services only, and all that can be done to them: nearly as many.
fn of_services(seed: u64) -> Coverage {
    let cases = number("AXE_MBT_CASES").unwrap_or(600);
    let each = 6 + cases / 30;
    let share = |i| format!("{} {each}{SERVICES_ONLY}", seed.wrapping_add(i));
    let shares: Vec<String> = (0..PROCESSES).map(share).collect();
    let reached = run(&shares);
    let title = format!("Service, with the real node (seed {seed})");
    told(
        &reached,
        &title,
        &format!("real-service-{seed}.md"),
        &kept::declared(),
    );
    reached
}

fn told(reached: &Coverage, title: &str, file: &str, declared: &Declared) {
    let report = reached.report(title, declared);
    if let Some(dir) = std::env::var_os("AXE_MBT_REPORT").map(PathBuf::from) {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(file), &report).unwrap();
    }
    println!("{report}");
}

fn sequences(seed: u64) -> Coverage {
    let cases = number("AXE_MBT_CASES").unwrap_or(600);
    // One takes as long as many of the suite beside, whose count this is.
    // Six for 60: every goal comes up twice at least ([`GOALS`]).
    let each = 4 + cases / 30;
    let shares: Vec<String> = (0..PROCESSES)
        .map(|i| format!("{} {each}", seed.wrapping_add(i)))
        .collect();
    let reached = run(&shares);
    let title = format!("Holder and Link, with the real node (seed {seed})");
    told(
        &reached,
        &title,
        &format!("real-node-{seed}.md"),
        &node::declared(),
    );
    reached
}

/// The pinned seed: every declared fault must really have hit a task, a bot
/// and a service.
#[test]
fn real_nodes_and_the_server_agree_on_who_runs_what() {
    let missing = sequences(SEED).missing(&node::declared());
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// The pinned seed of the services alone: what their owner asked for is what
/// real processes do, through every declared fault.
#[test]
fn real_nodes_keep_their_services_as_asked() {
    let missing = of_services(SERVICE_SEED).missing(&kept::declared());
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn real_nodes_keep_services_with_another_seed_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SERVICE_SEED) {
        of_services(seed);
    }
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn real_nodes_agree_with_another_seed_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        sequences(seed);
    }
}

// --- Sequences with a name.

type Story = fn(&mut Rig) -> Result<(), String>;

const STORIES: &[(&str, Story)] = &[
    ("abort while the network is down", abort_while_cut_off),
    (
        "a claim answered too late, offered again",
        late_claim_offered,
    ),
    (
        "a claim answered too late, nothing offered",
        late_claim_alone,
    ),
    ("a start answered after the outage", late_start),
    (
        "a start answered after the outage, its key too late",
        late_key,
    ),
    (
        "a list of services that a new connection makes void",
        list_of_an_old_connection,
    ),
    ("told to stop while cut off", stopped_while_cut_off),
    (
        "a service that crashed goes to the other node",
        crashed_and_moved,
    ),
    (
        "a service that crashed goes from a node that drains",
        crashed_on_a_draining_node,
    ),
    (
        "a service that does not stop, cut off",
        stubborn_service_cut_off,
    ),
    (
        "a service that rests, its node back after a long outage",
        rests_through_an_outage,
    ),
    (
        "a service that starts beside one whose key does not come",
        started_beside_a_question,
    ),
    (
        "a list of services in the socket of a node that stood still",
        list_in_the_socket,
    ),
    ("a node that wakes and hears nobody", wakes_cut_off),
    (
        "a service's first number, and its node falls asleep",
        first_number_then_asleep,
    ),
    (
        "a service's first number, and its node falls asleep when it said so",
        first_number_said_then_asleep,
    ),
    (
        "a service's first number, and its node is cut off before it looks",
        |rig| told_while_it_waits(rig, false),
    ),
    (
        "a service's node changes, and is cut off before it looks",
        |rig| told_while_it_waits(rig, true),
    ),
    (
        "a node that wakes, connected before it looks",
        wakes_connected,
    ),
    ("a node that sleeps for a moment", naps),
    (
        "a task waits for its bot's only node, and the bot gets one more",
        allowed_while_it_waits,
    ),
    (
        "a bot on one node, its node long cut off and asleep",
        alone_through_an_outage,
    ),
    (
        "a bot on one node that is away, its service moved",
        moved_while_away,
    ),
    (
        "a bot on one node that is away and removed, its service moved",
        moved_off_a_removed_node,
    ),
    (
        "a bot on one node that died, its service moved",
        moved_off_a_dead_node,
    ),
    (
        "a bot on one node, its service moved before anybody knows that it is away",
        moved_before_it_is_missed,
    ),
    ("a removed node that is cut off", removed_while_cut_off),
    ("a removed node, the only one of its bot", removed_alone),
    ("a removed node that is connected", removed_while_connected),
    ("told to stop after a long outage", stopped_after_an_outage),
    ("told to stop, its last request lost", stopped_unheard),
    ("told to stop, its last answer lost", stopped_unanswered),
    ("told to stop between two requests", stopped_between),
    ("told to stop, its last request refused", stopped_refused),
    ("a dead node is settled", settled_dead),
    ("a node is settled and lives", settled_alive),
    ("a task that ran too often", ran_too_often),
    (
        "an update beside a step that must not be cut",
        update_and_protected,
    ),
];

const SERVICE_STORIES: &[(&str, Story)] = &[(
    "told to stop after one of its services is deleted",
    stopped_after_service_deleted,
)];

#[test]
fn the_named_sequences_hold() {
    let names: Vec<String> = STORIES
        .iter()
        .chain(SERVICE_STORIES)
        .map(|s| s.0.to_string())
        .collect();
    run(&names);
}

impl Rig {
    /// Delivers everything but what `held` names, until nothing waits.
    fn flow(&mut self, held: impl Fn(&Whole, &Do) -> bool) -> Result<(), String> {
        for _ in 0..300 {
            let mut next: Vec<Do> = self.requests().concat();
            next.extend((0..NODES).flat_map(|n| [Do::Hear(n), Do::Carry(n)]));
            let next = next
                .into_iter()
                .find(|d| self.can(d) && !held(&self.b.model, d));
            let Some(d) = next else { return Ok(()) };
            self.step(&d)?;
        }
        Err("messages without end".into())
    }

    fn boot(&mut self) -> Result<(), String> {
        (0..NODES).try_for_each(|n| self.step(&Do::Boot(n)))
    }

    /// `secs` go by, with a pass and all delivered each second.
    fn live(&mut self, secs: Secs) -> Result<(), String> {
        for _ in 0..secs {
            self.step(&Do::All(Step::Later(1)))?;
            self.step(&Do::All(Step::Pass))?;
            self.flow(|_, _| false)?;
        }
        Ok(())
    }

    fn all(&mut self, s: Step) -> Result<(), String> {
        let d = Do::All(s);
        match self.can(&d) {
            true => self.step(&d),
            false => Err(format!("cannot be: {d}")),
        }
    }

    /// Lets everything go on until a node asks the server to do `ask` for
    /// `w`: the node, and its request.
    fn until_asked(&mut self, w: Work, ask: Ask) -> Result<(Node, u64), String> {
        for _ in 0..20 {
            self.all(Step::Later(1))?;
            self.all(Step::Pass)?;
            self.flow(|m, d| m.asks(d, w, ask))?;
            let mut waits = self.requests().concat().into_iter();
            if let Some(Do::Arrive(n, id, _)) = waits.find(|d| self.b.model.asks(d, w, ask)) {
                return Ok((n, id));
            }
        }
        Err(format!("nobody asks: {ask:?} of {w}"))
    }

    /// Whether request `id` of node `n` says that a run ended.
    fn finishes(&self, n: Node, id: u64) -> bool {
        let mut calls = self.b.model.nodes[n].calls.iter();
        calls.any(|c| c.id == id && matches!(c.ask, Ask::Finish(_)))
    }

    /// The process of the open run of `w`, and its node.
    fn runs(&self, w: Work) -> Option<(Node, Pid)> {
        let o = self.b.model.open(w)?;
        Some((o.node, self.b.model.at[o.node].runs.get(&o.run)?.pid?))
    }
}

macro_rules! is {
    ($what:expr) => {
        if !$what {
            return Err(format!("not so: {}", stringify!($what)));
        }
    };
}

/// The network drops under a task; its owner aborts it, tries to resume it
/// and is refused; the network comes back.
fn abort_while_cut_off(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    let resume = |rig: &mut Rig| {
        let now = rig.b.model.now;
        rig.all(Step::Put(0, TaskState::Pending(now), false))
    };
    rig.boot()?;
    rig.live(6)?;
    let (n, pid) = rig.runs(t).ok_or("the task does not run")?;

    // The network drops: in progress, still held, and the agent keeps
    // running.
    rig.all(Step::Silent(n))?;
    for _ in 0..7 {
        rig.all(Step::Later(15))?;
        rig.all(Step::Pass)?;
    }
    is!(!rig.b.model.nodes[n].link.connected());
    is!(rig.b.model.tasks[0].state == TaskState::InProgress);
    is!(rig.b.model.hold[&t].node() == Some(n));
    is!(rig.runs(t) == Some((n, pid)) && alive(pid));

    // Its owner aborts: escalated, the abort waits, the node knows nothing.
    rig.all(Step::Abort(0))?;
    rig.all(Step::Pass)?;
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    is!(rig.b.model.tasks[0].open.is_some_and(|o| o.stopping));
    is!(rig.runs(t) == Some((n, pid)) && alive(pid));

    // Someone resumes: refused.
    resume(rig)?;
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);

    // The network is back: the node stops the agent and says so, the run is
    // over and the hold given up. Then it can be resumed.
    rig.all(Step::Back(n))?;
    rig.live(25)?;
    is!(!alive(pid));
    is!(rig.b.model.tasks[0].open.is_none());
    is!(rig.b.model.hold[&t].node().is_none());
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    resume(rig)?;
    is!(rig.b.model.tasks[0].state != TaskState::Escalated);
    rig.live(15)?;
    is!(rig.runs(t).is_some_and(|(_, p)| p != pid && alive(p)));
    Ok(())
}

/// The answer to a bot's claim is lost, and its hold runs out before the
/// node can ask again. `offered`: the server offers the node the bot anew
/// before that.
fn late_claim(rig: &mut Rig, offered: bool) -> Result<(), String> {
    let b = Work(Kind::Bot, 0);
    rig.boot()?;
    let (n, id) = rig.until_asked(b, Ask::Claim)?;
    rig.step(&Do::Arrive(n, id, true))?;
    is!(rig.b.model.open(b).is_some());
    rig.all(Step::Silent(n))?;
    for _ in 0..5 {
        rig.all(Step::Later(15))?;
        rig.all(Step::Pass)?;
    }
    is!(rig.b.model.open(b).is_none());
    rig.all(Step::Back(n))?;
    for _ in 0..if offered { 20 } else { 0 } {
        rig.all(Step::Later(1))?;
        rig.all(Step::Pass)?;
        rig.flow(|m, d| m.asks(d, b, Ask::Claim))?;
    }
    rig.live(40)?;
    Ok(())
}

fn late_claim_offered(rig: &mut Rig) -> Result<(), String> {
    late_claim(rig, true)
}

fn late_claim_alone(rig: &mut Rig) -> Result<(), String> {
    late_claim(rig, false)
}

/// The answer to the start of a task's run is lost, and comes after a long
/// outage. The list of its runs that the node made before that is still on
/// its way: the node.
fn started_late(rig: &mut Rig) -> Result<Node, String> {
    let t = Work(Kind::Task, 0);
    rig.boot()?;
    let (n, id) = rig.until_asked(t, Ask::Start)?;
    rig.step(&Do::Arrive(n, id, true))?;
    rig.all(Step::Silent(n))?;
    for _ in 0..10 {
        rig.all(Step::Later(15))?;
        rig.all(Step::Pass)?;
    }
    rig.all(Step::Back(n))?;
    for _ in 0..12 {
        rig.all(Step::Later(1))?;
        rig.flow(|m, d| *d == Do::Hear(n) || m.asks(d, t, Ask::Key))?;
    }
    // The node knows the run by now, and its list does not name it.
    let run = rig.b.model.tasks[0].open.map(|o| o.run);
    is!(run.is_some_and(|r| rig.b.model.at[n].runs.contains_key(&r)));
    let first = rig.b.model.nodes[n].link.up.front();
    is!(first.is_some_and(|m| matches!(&m.message, Msg::Runs(_, open) if open.is_empty())));
    Ok(n)
}

/// The agent starts before the server hears that list: its run goes on, for
/// both.
fn late_start(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    let n = started_late(rig)?;
    rig.flow(|_, d| *d == Do::Hear(n))?;
    let (_, pid) = rig.runs(t).ok_or("the task does not run")?;
    rig.live(30)?;
    is!(rig.runs(t) == Some((n, pid)) && alive(pid));
    is!(rig.b.model.tasks[0].state == TaskState::InProgress);
    // It says how it ended, and the server takes that.
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.live(6)?;
    is!(rig.b.model.tasks[0].open.is_none());
    is!(rig.b.model.hold[&t].node().is_none());
    Ok(())
}

/// The server hears that list first: the run is over, and no agent starts.
/// Resumed, the task runs once.
fn late_key(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    let n = started_late(rig)?;
    rig.step(&Do::Hear(n))?;
    is!(rig.b.model.tasks[0].open.is_none());
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    let started = |rig: &Rig| {
        let mut runs = rig.b.model.at.iter().flat_map(|m| m.runs.values());
        runs.any(|m| m.work == t && m.pid.is_some())
    };
    for _ in 0..15 {
        rig.live(1)?;
        is!(!started(rig));
    }
    let now = rig.b.model.now;
    rig.all(Step::Put(0, TaskState::Pending(now), false))?;
    rig.live(15)?;
    is!(rig.runs(t).is_some_and(|(_, p)| alive(p)));
    Ok(())
}

/// A node's loop waits for an answer while a list of its services comes, and
/// the connection is a new one when it looks: that list counts no more.
fn list_of_an_old_connection(rig: &mut Rig) -> Result<(), String> {
    // One that stops at once when asked.
    let s = 0;
    rig.boot()?;
    rig.live(6)?;
    let t = Work(Kind::Task, 0);
    let (n, _) = rig.runs(t).ok_or("the task does not run")?;
    if rig.can(&Do::All(Step::Move(s, n))) {
        rig.all(Step::Move(s, n))?;
        rig.live(20)?;
    }
    is!(rig.b.model.at[n].services.contains_key(&s));
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.all(Step::Later(1))?;
    is!(rig.b.model.at[n].busy);
    rig.all(Step::Turn(s, false))?;
    rig.all(Step::Pass)?;
    rig.step(&Do::Carry(n))?;
    rig.step(&Do::Break(n))?;
    // The answer comes on the new connection, before its first list.
    let waits = |d: &Do| matches!(d, Do::Arrive(at, ..) | Do::Carry(at) if *at == n);
    for _ in 0..15 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| waits(d))?;
    }
    is!(rig.b.model.at[n].busy && rig.b.model.at[n].linked.is_some());
    rig.flow(|_, d| *d == Do::Carry(n))?;
    for _ in 0..3 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| *d == Do::Carry(n))?;
    }
    is!(rig.b.model.at[n].services.contains_key(&s));
    rig.live(15)?;
    is!(!rig.b.model.at[n].services.contains_key(&s));
    Ok(())
}

/// A service crashed and its owner moves it to the other node, and its own
/// node starts it again before it hears of that: the other one waits.
fn crashed_and_moved(rig: &mut Rig) -> Result<(), String> {
    let s = 1;
    rig.boot()?;
    rig.live(6)?;
    let runs = |rig: &Rig, n: Node| rig.b.model.at[n].services.get(&s).map(|p| p.pid);
    let on = (0..NODES).find(|n| runs(rig, *n).is_some());
    let n = on.ok_or("the service does not run")?;
    // The word of the crash is the last the server hears of that node.
    rig.step(&Do::Fail(n, s))?;
    rig.all(Step::Later(1))?;
    rig.flow(|_, _| false)?;
    is!(runs(rig, n).is_none());
    let link = |d: &Do| matches!(d, Do::Hear(at) | Do::Carry(at) if *at == n);
    for _ in 0..PAUSE {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| link(d))?;
    }
    let again = runs(rig, n).ok_or("it does not start again")?;
    rig.all(Step::Move(s, 1 - n))?;
    rig.all(Step::Pass)?;
    rig.flow(|_, d| link(d))?;
    is!(rig.b.model.hold[&Work(Kind::Service, s)].node() == Some(n));
    is!(alive(again) && runs(rig, 1 - n).is_none());
    rig.live(20)?;
    is!(!alive(again) && runs(rig, 1 - n).is_some());
    Ok(())
}

/// The same on a node that drains to exit, and waits for a task: it takes no
/// new list, but does not start what it lost.
fn crashed_on_a_draining_node(rig: &mut Rig) -> Result<(), String> {
    let s = 1;
    rig.boot()?;
    rig.live(6)?;
    let mut tasks = (0..TASKS).filter_map(|t| Some((t, rig.runs(Work(Kind::Task, t))?.0)));
    let (t, n) = tasks.next().ok_or("no task runs")?;
    if rig.can(&Do::All(Step::Move(s, n))) {
        rig.all(Step::Move(s, n))?;
        rig.live(20)?;
    }
    let runs = |rig: &Rig, n: Node| rig.b.model.at[n].services.get(&s).map(|p| p.pid);
    is!(runs(rig, n).is_some());
    rig.all(Step::Protect(t, true))?;
    rig.step(&Do::Leave(n))?;
    rig.live(2)?;
    // After the second crash it pauses for longer.
    rig.step(&Do::Fail(n, s))?;
    rig.live(PAUSE)?;
    is!(runs(rig, n).is_some());
    rig.step(&Do::Fail(n, s))?;
    rig.live(1)?;
    is!(runs(rig, n).is_none());
    rig.all(Step::Move(s, 1 - n))?;
    rig.live(30)?;
    is!(runs(rig, n).is_none() && runs(rig, 1 - n).is_some());
    is!(rig.runs(Work(Kind::Task, t)).is_some_and(|r| r.0 == n));
    Ok(())
}

/// A node waits for an answer, is told to stop and hears nothing more: what
/// may be given to the other node ends before that can be.
fn stopped_while_cut_off(rig: &mut Rig) -> Result<(), String> {
    rig.boot()?;
    rig.live(6)?;
    let (n, bot) = rig.runs(Work(Kind::Bot, 0)).ok_or("the bot does not run")?;
    let served: Vec<Pid> = rig.b.model.at[n].services.values().map(|p| p.pid).collect();
    is!(!served.is_empty());
    // An agent ends, and the loop says so in vain.
    let other = (0..TASKS)
        .map(|t| Work(Kind::Task, t))
        .find(|t| rig.runs(*t).is_some_and(|(at, _)| at == n));
    let t = other.ok_or("no task runs beside it")?;
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.all(Step::Later(1))?;
    is!(rig.b.model.at[n].busy);
    rig.step(&Do::Halt(n))?;
    rig.all(Step::Silent(n))?;
    rig.all(Step::Later(47))?;
    is!(!alive(bot));
    is!(!served.into_iter().any(alive));
    Ok(())
}

/// The server took a node's bot runs away while nothing got through, and the
/// node is told to stop once it is back: it says of every other run that it
/// ended, and starts again.
fn stopped_after_an_outage(rig: &mut Rig) -> Result<(), String> {
    rig.boot()?;
    rig.live(6)?;
    let (n, _) = rig.runs(Work(Kind::Bot, 0)).ok_or("the bot does not run")?;
    let mut tasks = (0..TASKS).map(|t| Work(Kind::Task, t));
    let mut here = tasks
        .by_ref()
        .filter(|t| rig.runs(*t).is_some_and(|r| r.0 == n));
    let (ends, other) = (here.next(), here.next());
    let (ends, other) = ends.zip(other).ok_or("no two tasks run beside it")?;
    rig.step(&Do::End(n, ends, End::Clean))?;
    rig.all(Step::Later(1))?;
    is!(rig.b.model.at[n].busy);
    rig.all(Step::Silent(n))?;
    for _ in 0..5 {
        rig.all(Step::Later(15))?;
        rig.all(Step::Pass)?;
    }
    is!(rig
        .b
        .model
        .open(Work(Kind::Bot, 0))
        .is_none_or(|o| o.node != n));
    is!(rig.b.model.open(other).is_some());
    // Its link is up again before its loop has its answer.
    rig.all(Step::Back(n))?;
    for _ in 0..25 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| matches!(d, Do::Arrive(at, ..) if *at == n))?;
    }
    is!(rig.b.model.at[n].busy && rig.b.model.nodes[n].link.connected());
    rig.step(&Do::Halt(n))?;
    for _ in 0..10 {
        rig.flow(|_, _| false)?;
        rig.all(Step::Later(1))?;
    }
    is!(rig.b.model.at[n].life == Life::Off);
    is!(rig.b.model.open(other).is_none());
    rig.step(&Do::Boot(n))?;
    rig.live(5)?;
    is!(rig.b.model.at[n].life == Life::On);
    Ok(())
}

/// A node is told to stop, and the server does not hear how its runs ended
/// (`heard`: it hears of the first, and the node does not get the answer).
/// The node ended them all, so it starts again without its owner's word.
fn stopped_open(rig: &mut Rig, heard: bool) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    rig.boot()?;
    rig.live(6)?;
    let (n, pid) = rig.runs(t).ok_or("the task does not run")?;
    if !heard {
        rig.all(Step::Silent(n))?;
    }
    rig.step(&Do::Halt(n))?;
    for _ in 0..90 {
        let ends = |d: &Do| matches!(*d, Do::Arrive(at, id, _) if at == n && rig.finishes(n, id));
        let last = rig.requests()[n].iter().copied().find(|d| ends(d));
        if let Some(Do::Arrive(_, id, _)) = last.filter(|_| heard) {
            rig.step(&Do::Arrive(n, id, true))?;
            rig.all(Step::Silent(n))?;
        }
        if rig.b.model.at[n].life == Life::Off {
            break;
        }
        rig.all(Step::Later(1))?;
    }
    is!(rig.b.model.at[n].life == Life::Off && !alive(pid));
    is!(rig.b.model.sys.unresolved(n));
    rig.all(Step::Back(n))?;
    rig.step(&Do::Boot(n))?;
    rig.live(5)?;
    is!(rig.b.model.at[n].life == Life::On);
    is!(rig.b.model.tasks[0].open.is_none());
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    let now = rig.b.model.now;
    rig.all(Step::Put(0, TaskState::Pending(now), false))?;
    rig.live(15)?;
    is!(rig.runs(t).is_some_and(|(_, p)| alive(p)));
    Ok(())
}

fn stopped_unheard(rig: &mut Rig) -> Result<(), String> {
    stopped_open(rig, false)
}

fn stopped_unanswered(rig: &mut Rig) -> Result<(), String> {
    stopped_open(rig, true)
}

/// A node has claimed a task and asks for what it needs to start it, and is
/// told to stop when the server is gone: nothing in its books is open.
fn stopped_between(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    rig.boot()?;
    rig.live(6)?;
    let tasks = (0..TASKS).map(|t| Work(Kind::Task, t));
    let all = tasks.chain((0..BOT.len()).map(|b| Work(Kind::Bot, b)));
    for (w, (n, _)) in all
        .filter_map(|w| Some((w, rig.runs(w)?)))
        .collect::<Vec<_>>()
    {
        rig.step(&Do::End(n, w, End::Clean))?;
    }
    rig.live(3)?;
    let now = rig.b.model.now;
    rig.all(Step::Put(0, TaskState::Pending(now), false))?;
    let (n, id) = rig.until_asked(t, Ask::Claim)?;
    // The answer comes, and what the node asks next is lost.
    rig.quiet = Some(n);
    rig.step(&Do::Arrive(n, id, false))?;
    is!(rig.b.model.at[n].busy && !rig.b.model.at[n].unresolved());
    rig.all(Step::Silent(n))?;
    rig.quiet = None;
    rig.step(&Do::Halt(n))?;
    for _ in 0..90 {
        if rig.b.model.at[n].life == Life::Off {
            break;
        }
        rig.all(Step::Later(1))?;
    }
    is!(rig.b.model.at[n].life == Life::Off && rig.b.model.sys.unresolved(n));
    rig.all(Step::Back(n))?;
    rig.step(&Do::Boot(n))?;
    rig.live(5)?;
    is!(rig.b.model.at[n].life == Life::On);
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    Ok(())
}

/// A node starts a task its owner takes back, and is told to stop before
/// the server refuses it: it was answered, so nothing is left to settle.
fn stopped_refused(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    rig.boot()?;
    let (n, id) = rig.until_asked(t, Ask::Start)?;
    let now = rig.b.model.now;
    rig.all(Step::Put(0, TaskState::Pending(now), false))?;
    rig.step(&Do::Halt(n))?;
    rig.step(&Do::Arrive(n, id, false))?;
    rig.live(30)?;
    is!(rig.b.model.at[n].life == Life::Off && !rig.b.model.sys.unresolved(n));
    rig.step(&Do::Boot(n))?;
    rig.live(5)?;
    is!(rig.b.model.at[n].life == Life::On);
    Ok(())
}

/// A node dies and its owner settles it: the keys of its services end.
fn settled_dead(rig: &mut Rig) -> Result<(), String> {
    rig.boot()?;
    rig.live(6)?;
    let keyed = |rig: &Rig, n: Node| rig.b.model.services.iter().any(|s| s.key == Some(n));
    let (n, _) = rig
        .runs(Work(Kind::Task, 0))
        .ok_or("the task does not run")?;
    if !keyed(rig, n) {
        rig.all(Step::Move(0, n))?;
        rig.live(20)?;
    }
    is!(keyed(rig, n));
    rig.step(&Do::Kill(n))?;
    is!(keyed(rig, n));
    rig.step(&Do::Reconcile(n))?;
    is!(!keyed(rig, n));
    Ok(())
}

/// The owner takes a node for dead that is only cut off. Once it is back it
/// is told that its runs are over, and hears more before its loop, which
/// waits for an answer, gets to that: it ends them all the same.
fn settled_alive(rig: &mut Rig) -> Result<(), String> {
    rig.boot()?;
    rig.live(6)?;
    let on = |rig: &Rig, n: Node| -> Vec<(Work, Pid)> {
        let tasks = (0..TASKS).map(|t| Work(Kind::Task, t));
        let runs = tasks.filter_map(|t| Some((t, rig.runs(t)?)));
        runs.filter(|r| r.1 .0 == n)
            .map(|r| (r.0, r.1 .1))
            .collect()
    };
    let n = (0..NODES).find(|n| on(rig, *n).len() > 1);
    let n = n.ok_or("no node runs two tasks")?;
    // Its loop has nothing to say while it is cut off.
    for b in 0..BOT.len() {
        let b = Work(Kind::Bot, b);
        if rig.runs(b).is_some_and(|r| r.0 == n) {
            rig.step(&Do::End(n, b, End::Clean))?;
        }
    }
    rig.live(3)?;
    let (ends, (stays, pid)) = (on(rig, n)[0].0, on(rig, n)[1]);
    rig.all(Step::Silent(n))?;
    for _ in 0..7 {
        rig.all(Step::Later(15))?;
        rig.all(Step::Pass)?;
    }
    rig.step(&Do::Settle(n))?;
    is!(rig.b.model.tasks[stays.1].state == TaskState::Escalated && alive(pid));

    rig.all(Step::Back(n))?;
    let finish =
        |rig: &Rig, d: &Do| matches!(*d, Do::Arrive(at, id, _) if at == n && rig.finishes(n, id));
    let mut waits = false;
    for _ in 0..40 {
        rig.all(Step::Later(1))?;
        for _ in 0..50 {
            let mut next = rig.requests().concat();
            next.extend((0..NODES).flat_map(|n| [Do::Hear(n), Do::Carry(n)]));
            // It is connected: before it is told, its loop begins to wait.
            let told = |d: &Do| *d == Do::Carry(n) && !waits;
            let next = next
                .into_iter()
                .find(|d| rig.can(d) && !finish(rig, d) && !told(d));
            let Some(d) = next else { break };
            rig.step(&d)?;
        }
        if !waits && rig.b.model.nodes[n].link.connected() {
            rig.step(&Do::End(n, ends, End::Clean))?;
            waits = true;
        }
    }
    is!(waits && rig.b.model.at[n].busy && alive(pid));
    rig.live(10)?;
    is!(!alive(pid));
    Ok(())
}

/// A task's runs fail and its owner has it run again, until it has had as
/// many as it may: then it goes back to its owner without one. A run that
/// ended well and put the task off does not count.
fn ran_too_often(rig: &mut Rig) -> Result<(), String> {
    let t = Work(Kind::Task, 0);
    rig.boot()?;
    rig.live(6)?;
    let (n, _) = rig.runs(t).ok_or("the task does not run")?;
    let now = rig.b.model.now;
    rig.all(Step::Put(0, TaskState::Pending(now + 30), false))?;
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.live(3)?;
    is!(rig.b.model.tasks[0].runs == 0);
    rig.live(40)?;
    for i in 1..=MAX_RUNS {
        is!(rig.b.model.tasks[0].runs == i);
        let (n, _) = rig.runs(t).ok_or("the task does not run")?;
        rig.step(&Do::End(n, t, End::Crash))?;
        rig.live(3)?;
        is!(rig.b.model.tasks[0].state == TaskState::Escalated);
        let now = rig.b.model.now;
        rig.all(Step::Put(0, TaskState::Pending(now), false))?;
        rig.live(10)?;
    }
    is!(rig.runs(t).is_none());
    is!(rig.b.model.tasks[0].state == TaskState::Escalated);
    is!(rig.b.model.hold[&t].node().is_none());
    Ok(())
}

/// The owner turns off a service that does not stop when asked, and the
/// node's loop waits for an answer in a network that is down.
fn stubborn_service_cut_off(rig: &mut Rig) -> Result<(), String> {
    let s = 1;
    rig.boot()?;
    rig.live(6)?;
    let t = Work(Kind::Task, 0);
    let (n, _) = rig.runs(t).ok_or("the task does not run")?;
    if rig.can(&Do::All(Step::Move(s, n))) {
        rig.all(Step::Move(s, n))?;
        rig.live(20)?;
    }
    let runs = rig.b.model.at[n].services.get(&s);
    let pid = runs.ok_or("the service does not run beside it")?.pid;
    rig.all(Step::Turn(s, false))?;
    rig.all(Step::Pass)?;
    rig.step(&Do::Carry(n))?;
    is!(alive(pid));
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.all(Step::Later(1))?;
    is!(rig.b.model.at[n].busy);
    rig.all(Step::Silent(n))?;
    rig.all(Step::Later(47))?;
    is!(!alive(pid));
    Ok(())
}

/// A service without a key crashed, and rests while its node's loop waits for
/// an answer in a network that is down. The other node gets the service, and
/// the network comes back before the loop goes on: its old number is void.
fn rests_through_an_outage(rig: &mut Rig) -> Result<(), String> {
    let s = 0;
    rig.keyless(s);
    rig.boot()?;
    rig.live(6)?;
    let t = Work(Kind::Task, 0);
    let (n, _) = rig.runs(t).ok_or("the task does not run")?;
    // It is all the node has by a number.
    if rig.can(&Do::All(Step::Move(s, n))) {
        rig.all(Step::Move(s, n))?;
    }
    if rig.can(&Do::All(Step::Move(1, 1 - n))) {
        rig.all(Step::Move(1, 1 - n))?;
    }
    rig.live(20)?;
    let runs = |rig: &Rig, n: Node| rig.b.model.at[n].services.contains_key(&s);
    is!(runs(rig, n) && !rig.b.model.at[n].services.contains_key(&1));

    // Its loop saw the crash, and waits when the service is due again.
    rig.step(&Do::Fail(n, s))?;
    rig.all(Step::Later(1))?;
    rig.flow(|_, _| false)?;
    is!(!runs(rig, n) && !rig.b.model.at[n].busy);
    rig.step(&Do::End(n, t, End::Clean))?;
    rig.all(Step::Later(1))?;
    is!(rig.b.model.at[n].busy && !runs(rig, n));
    rig.all(Step::Silent(n))?;
    rig.all(Step::Move(s, 1 - n))?;
    let here = |d: &Do| matches!(d, Do::Arrive(at, ..) | Do::Carry(at) if *at == n);
    for _ in 0..80 {
        rig.all(Step::Later(1))?;
        rig.all(Step::Pass)?;
        rig.flow(|_, d| here(d))?;
    }
    is!(runs(rig, 1 - n) && rig.b.model.at[n].busy);

    // It is connected again; its loop has the answer before the new list.
    rig.all(Step::Back(n))?;
    for _ in 0..15 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| here(d))?;
    }
    is!(rig.b.model.at[n].linked.is_some() && rig.b.model.at[n].busy);
    rig.flow(|_, d| *d == Do::Carry(n))?;
    for _ in 0..3 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| *d == Do::Carry(n))?;
        is!(!runs(rig, n) && runs(rig, 1 - n));
    }
    // Given back, it runs here again.
    rig.live(10)?;
    rig.all(Step::Move(s, n))?;
    rig.live(20)?;
    is!(runs(rig, n) && !runs(rig, 1 - n));
    Ok(())
}

/// The server is not heard any more, but still answers. Two services crash; the
/// one without a key starts, and in the same round its node asks for the key
/// of the other: what it just started ends when the node was long unheard, as
/// all it runs by a number, whatever its loop waits for.
fn started_beside_a_question(rig: &mut Rig) -> Result<(), String> {
    let key = |m: &Whole, d: &Do| m.asks(d, Work(Kind::Service, 1), Ask::Key);
    rig.keyless(0);
    rig.boot()?;
    rig.live(6)?;
    let n = 0;
    if rig.can(&Do::All(Step::Move(1, n))) {
        rig.all(Step::Move(1, n))?;
    }
    rig.live(20)?;
    let crash = |rig: &mut Rig| (0..SERVICES).try_for_each(|s| rig.step(&Do::Fail(n, s)));
    let runs = |rig: &Rig, s: usize| rig.b.model.at[n].services.contains_key(&s);
    is!(runs(rig, 0) && runs(rig, 1));
    // Their bot hears of the first crash only.
    crash(rig)?;
    rig.live(6)?;
    is!(runs(rig, 0) && runs(rig, 1));

    rig.step(&Do::Break(n))?;
    let unheard = |rig: &Rig| rig.b.model.now - rig.b.model.at[n].heard;
    let on = |rig: &mut Rig| {
        rig.all(Step::Later(1))?;
        rig.flow(|m, d| *d == Do::Dial(n) || key(m, d))
    };
    while unheard(rig) < SELF_FENCE - 5 {
        on(rig)?;
    }
    crash(rig)?;
    while !runs(rig, 0) {
        is!(unheard(rig) < SELF_FENCE);
        on(rig)?;
    }
    is!(rig.requests()[n].iter().any(|d| key(&rig.b.model, d)));
    while unheard(rig) < SELF_FENCE + 2 {
        on(rig)?;
    }
    is!(!runs(rig, 0) && !runs(rig, 1));
    rig.live(30)?;
    is!(runs(rig, 0) && runs(rig, 1));
    Ok(())
}

impl Rig {
    /// `secs` go by, with all that is done but on node `n`, which stands
    /// still.
    fn beside(&mut self, n: Node, secs: Secs) -> Result<(), String> {
        is!(self.b.model.at[n].frozen.is_some());
        self.live(secs)
    }

    fn serves(&self, n: Node, s: usize) -> bool {
        self.b.model.at[n].services.contains_key(&s)
    }

    /// Both services run on node `n`.
    fn both_on(&mut self, n: Node) -> Result<(), String> {
        for s in 0..SERVICES {
            if self.can(&Do::All(Step::Move(s, n))) {
                self.all(Step::Move(s, n))?;
            }
        }
        self.live(20)?;
        is!(self.serves(n, 0) && self.serves(n, 1));
        Ok(())
    }
}

/// A service without a key crashed, and its node stands still before it runs
/// again, with a new list on its way. The other node gets the service. The
/// node goes on, and finds the list in its socket: its old number is void.
fn list_in_the_socket(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.keyless(s);
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    rig.step(&Do::Fail(n, s))?;
    rig.all(Step::Later(1))?;
    rig.flow(|_, _| false)?;
    is!(!rig.serves(n, s));
    rig.step(&Do::Freeze(n, false))?;
    rig.all(Step::Turn(1, false))?;
    rig.all(Step::Pass)?;
    let list = |m: &Whole| {
        let mut down = m.nodes[n].link.down.iter();
        down.any(|m| matches!(m.message, Msg::Services { .. }))
    };
    is!(list(&rig.b.model));
    // The server gives the connection up, and only then the owner acts: the
    // list there still names the service.
    rig.beside(n, 25)?;
    is!(!rig.b.model.nodes[n].link.connected());
    rig.all(Step::Move(s, 1 - n))?;
    rig.beside(n, 80)?;
    is!(rig.serves(1 - n, s));
    rig.step(&Do::Thaw(n))?;
    for _ in 0..3 {
        rig.all(Step::Later(1))?;
        is!(!rig.serves(n, s) && rig.serves(1 - n, s));
    }
    // Given back, it runs here again.
    rig.live(20)?;
    rig.all(Step::Move(s, n))?;
    rig.live(20)?;
    is!(rig.serves(n, s) && !rig.serves(1 - n, s));
    Ok(())
}

/// A node falls asleep with a service that runs, and the other node gets that.
/// It wakes where nothing gets through: nobody tells it, and it knows by its
/// clock.
fn wakes_cut_off(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    for b in 0..BOT.len() {
        let b = Work(Kind::Bot, b);
        if let Some((at, _)) = rig.runs(b) {
            rig.step(&Do::End(at, b, End::Clean))?;
        }
    }
    rig.live(3)?;
    rig.step(&Do::Freeze(n, true))?;
    rig.all(Step::Silent(n))?;
    rig.all(Step::Move(s, 1 - n))?;
    rig.beside(n, 80)?;
    is!(rig.serves(n, s) && rig.serves(1 - n, s));
    rig.step(&Do::Thaw(n))?;
    rig.all(Step::Later(1))?;
    is!(!rig.serves(n, s) && !rig.serves(n, 1));
    rig.all(Step::Back(n))?;
    rig.live(30)?;
    is!(!rig.serves(n, s) && rig.serves(n, 1) && rig.serves(1 - n, s));
    Ok(())
}

/// A bot may use one node, and its owner lets it use another: a service that
/// runs gets its first number, in one list with another service, whose key
/// does not come. Then its node falls asleep. When it wakes its loop still
/// waits for that key, and the service ends at once. The server never heard
/// that the node has the number, so the service goes nowhere else.
fn first_number_then_asleep(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    let key = |m: &Whole, d: &Do| m.asks(d, Work(Kind::Service, 1), Ask::Key);
    rig.alone_on(n);
    rig.boot()?;
    rig.live(20)?;
    is!(rig.serves(n, s) && rig.b.model.at[n].services[&s].number.is_none());
    rig.all(Step::Turn(1, false))?;
    rig.live(20)?;
    is!(!rig.serves(n, 1));
    rig.all(Step::Turn(1, true))?;
    rig.all(Step::Allow)?;
    rig.all(Step::Pass)?;
    rig.flow(key)?;
    is!(rig.requests()[n].iter().any(|d| key(&rig.b.model, d)));
    is!(rig.b.model.at[n].services[&s].number.is_some());
    rig.step(&Do::Freeze(n, true))?;
    rig.beside(n, 80)?;
    is!(!rig.moves(s, 1 - n)?);
    rig.beside(n, 10)?;
    is!(!rig.serves(1 - n, s));
    rig.step(&Do::Thaw(n))?;
    rig.all(Step::Later(1))?;
    is!(!rig.serves(n, s));
    rig.live(30)?;
    is!(rig.serves(n, s) && rig.serves(n, 1));
    is!(rig.moves(s, 1 - n)?);
    rig.goes_over(s, 1 - n)
}

/// The same, and the server heard that the node has the number before it fell
/// asleep: the other node runs the service meanwhile, and the first one ends it
/// as soon as it wakes.
fn first_number_said_then_asleep(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.alone_on(n);
    rig.boot()?;
    rig.live(20)?;
    is!(rig.serves(n, s) && rig.b.model.at[n].services[&s].number.is_none());
    rig.all(Step::Allow)?;
    rig.live(20)?;
    is!(rig.b.model.at[n].services[&s].number.is_some());
    rig.step(&Do::Freeze(n, true))?;
    rig.beside(n, 80)?;
    is!(rig.moves(s, 1 - n)?);
    rig.beside(n, 20)?;
    is!(rig.serves(1 - n, s));
    rig.step(&Do::Thaw(n))?;
    rig.all(Step::Later(1))?;
    is!(!rig.serves(n, s) && rig.serves(1 - n, s));
    Ok(())
}

/// A bot may use one node, and its owner lets it use another. The node gets
/// the list that says so while its loop waits for an answer, and is cut off:
/// a service with its first number in that list, or not in it any more, ends by
/// itself. The server never heard that the node has the list, so the other node
/// runs the service only once that one is back.
fn told_while_it_waits(rig: &mut Rig, gone: bool) -> Result<(), String> {
    let n = 0;
    let key = |m: &Whole, d: &Do| m.asks(d, Work(Kind::Service, 1), Ask::Key);
    rig.keyless(0);
    rig.alone_on(n);
    rig.boot()?;
    rig.live(20)?;
    let pid = rig.b.model.at[n].services[&0].pid;
    rig.step(&Do::Fail(n, 1))?;
    for _ in 0..5 {
        rig.all(Step::Later(1))?;
        rig.flow(key)?;
    }
    rig.all(Step::Allow)?;
    if gone {
        rig.all(Step::Move(0, 1 - n))?;
    }
    rig.all(Step::Pass)?;
    rig.flow(key)?;
    is!(rig.requests()[n].iter().any(|d| key(&rig.b.model, d)));
    is!(rig.b.model.at[n].services[&0].number.is_none());
    rig.all(Step::Silent(n))?;
    rig.all(Step::Later(40))?;
    is!(alive(pid) != gone);
    rig.all(Step::Later(6))?;
    is!(!alive(pid));
    rig.live(20)?;
    is!(gone || !rig.moves(0, 1 - n)?);
    rig.live(60)?;
    is!(!rig.serves(1 - n, 0));
    rig.all(Step::Back(n))?;
    // Connected again, it has no new list yet: the old one starts nothing.
    for _ in 0..8 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, d| *d == Do::Carry(n))?;
    }
    is!(rig.b.model.at[n].linked.is_some() && !rig.serves(n, 0));
    rig.live(30)?;
    is!(rig.serves(n, 0) != gone && rig.serves(1 - n, 0) == gone && rig.serves(n, 1));
    Ok(())
}

/// A node falls asleep while it asks to be let in, and its loop waits for the
/// key of a service. The server answers the moment it wakes, before it looked
/// how long it heard nothing: what it ran ends all the same.
fn wakes_connected(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    let waits = |m: &Whole, d: &Do| {
        let key = m.asks(d, Work(Kind::Service, 1), Ask::Key);
        key || *d == Do::Connect(n)
    };
    let asks = |rig: &Rig| {
        let mut all = rig.requests()[n].clone().into_iter();
        all.any(|d| rig.b.model.asks(&d, Work(Kind::Service, 1), Ask::Key))
    };
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    rig.step(&Do::Fail(n, 1))?;
    rig.step(&Do::Break(n))?;
    for _ in 0..8 {
        rig.all(Step::Later(1))?;
        rig.flow(waits)?;
    }
    is!(asks(rig) && rig.requests()[n].contains(&Do::Connect(n)) && rig.serves(n, s));
    let bot = |rig: &Rig| {
        let mut all = rig.b.model.at[n].runs.values();
        all.find(|m| m.work.0 == Kind::Bot && m.pid.is_some())?.pid
    };
    let pid = bot(rig).ok_or("no bot runs beside it")?;
    rig.step(&Do::Freeze(n, true))?;
    rig.all(Step::Move(s, 1 - n))?;
    rig.beside(n, 80)?;
    is!(rig.serves(1 - n, s));
    rig.step(&Do::Thaw(n))?;
    rig.step(&Do::Connect(n))?;
    is!(!alive(pid) && !rig.serves(n, s));
    rig.all(Step::Later(1))?;
    is!(asks(rig) && !rig.serves(n, s) && rig.serves(1 - n, s));
    rig.live(30)?;
    is!(rig.serves(n, 1) && !rig.serves(n, s));
    Ok(())
}

/// A bot may use one node only, which is cut off for minutes and asleep for
/// some: its services go on as they are.
fn alone_through_an_outage(rig: &mut Rig) -> Result<(), String> {
    let n = 0;
    rig.alone_on(n);
    rig.boot()?;
    rig.live(20)?;
    let pids = |rig: &Rig| -> Vec<Pid> {
        let all = rig.b.model.at[n].services.values();
        all.map(|p| p.pid).collect()
    };
    let before = pids(rig);
    is!(before.len() == SERVICES);
    rig.all(Step::Silent(n))?;
    rig.live(100)?;
    rig.step(&Do::Freeze(n, true))?;
    rig.beside(n, 100)?;
    rig.step(&Do::Thaw(n))?;
    rig.live(20)?;
    is!(pids(rig) == before);
    rig.all(Step::Back(n))?;
    rig.live(30)?;
    is!(pids(rig) == before && before.iter().all(|p| alive(*p)));
    Ok(())
}

impl Rig {
    /// A bot's only node `n` runs its services, and the owner lets it use
    /// every node once that one is `away`. That node does not know.
    fn only_node_away(
        &mut self,
        n: Node,
        away: impl Fn(&mut Rig) -> Result<(), String>,
    ) -> Result<(), String> {
        self.alone_on(n);
        self.boot()?;
        self.live(20)?;
        is!(self.serves(n, 0) && self.serves(n, 1));
        away(self)?;
        self.all(Step::Allow)
    }

    /// The owner moves service `s` to `to`; whether it is let go.
    fn moves(&mut self, s: usize, to: Node) -> Result<bool, String> {
        self.all(Step::Move(s, to))?;
        Ok(self.b.model.sys.services[s].on_node == Some(to))
    }

    /// The service runs on the other node within some seconds.
    fn goes_over(&mut self, s: usize, to: Node) -> Result<(), String> {
        self.live(20)?;
        is!(self.serves(to, s) && !self.serves(1 - to, s));
        Ok(())
    }
}

/// A bot's only node is cut off, then the owner lets the bot use another one.
/// Its service does not go there, however long that takes: the first node runs
/// it on. Once it is back, the service moves.
fn moved_while_away(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.only_node_away(n, |rig| {
        rig.all(Step::Silent(n))?;
        rig.live(30)
    })?;
    is!(!rig.moves(s, 1 - n)?);
    rig.live(100)?;
    is!(!rig.moves(s, 1 - n)? && rig.serves(n, s) && !rig.serves(1 - n, s));
    rig.all(Step::Back(n))?;
    rig.live(30)?;
    is!(rig.moves(s, 1 - n)?);
    rig.goes_over(s, 1 - n)
}

/// The same, and the owner removes the first node: nothing waits for it any
/// more.
fn moved_off_a_removed_node(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.only_node_away(n, |rig| {
        rig.all(Step::Silent(n))?;
        rig.live(100)
    })?;
    is!(!rig.moves(s, 1 - n)?);
    rig.all(Step::Remove(n, true))?;
    is!(rig.moves(s, 1 - n)?);
    rig.live(20)?;
    is!(rig.serves(1 - n, s));
    Ok(())
}

/// The same with a node that died: the server cannot know, and the owner says
/// that nothing runs there.
fn moved_off_a_dead_node(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.only_node_away(n, |rig| {
        rig.step(&Do::Kill(n))?;
        rig.live(100)
    })?;
    is!(!rig.moves(s, 1 - n)?);
    rig.all(Step::MoveSure(s, 1 - n))?;
    rig.goes_over(s, 1 - n)
}

/// A bot's only node is cut off, and the owner moves its service before the
/// server misses that node. Nobody starts it until the node is back.
fn moved_before_it_is_missed(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.only_node_away(n, |rig| rig.all(Step::Silent(n)))?;
    is!(rig.moves(s, 1 - n)?);
    rig.live(150)?;
    is!(rig.serves(n, s) && !rig.serves(1 - n, s));
    rig.all(Step::Back(n))?;
    rig.live(30)?;
    rig.goes_over(s, 1 - n)
}

/// The owner removes a node that is cut off, and puts its service on the other
/// one: that waits until the removed node must have stopped it.
fn removed_while_cut_off(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    rig.all(Step::Silent(n))?;
    rig.live(1)?;
    rig.all(Step::Remove(n, true))?;
    rig.all(Step::Move(s, 1 - n))?;
    let from = rig.b.model.now;
    while !rig.serves(1 - n, s) {
        rig.live(1)?;
        is!(rig.b.model.now < from + 70);
    }
    println!("cut off: {} s", rig.b.model.now - from);
    is!(!rig.serves(n, s));
    Ok(())
}

/// The owner removes a node that is connected, and puts its service on the
/// other one: that waits only until the removed node said that it stopped.
fn removed_while_connected(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    rig.all(Step::Remove(n, true))?;
    rig.all(Step::Move(s, 1 - n))?;
    let from = rig.b.model.now;
    while !rig.serves(1 - n, s) {
        rig.live(1)?;
        is!(rig.b.model.now < from + 15);
    }
    println!("connected: {} s", rig.b.model.now - from);
    is!(!rig.serves(n, s));
    Ok(())
}

/// The bot may use only the node the owner removes. That one stops its service
/// because it is told to: it would not by itself.
fn removed_alone(rig: &mut Rig) -> Result<(), String> {
    let (n, s) = (0, 0);
    rig.alone_on(n);
    rig.boot()?;
    rig.live(20)?;
    is!(rig.serves(n, s));
    rig.all(Step::Remove(n, true))?;
    rig.all(Step::Allow)?;
    rig.all(Step::Move(s, 1 - n))?;
    let from = rig.b.model.now;
    while !rig.serves(1 - n, s) {
        rig.live(1)?;
        is!(rig.b.model.now < from + 15);
    }
    is!(!rig.serves(n, s));
    Ok(())
}

/// A bot may use one node, which answers too late for a task it was offered:
/// the task waits before that node gets it again. In the same second the
/// owner lets the bot use another node, which gets it at once.
fn allowed_while_it_waits(rig: &mut Rig) -> Result<(), String> {
    let (n, t) = (0, Work(Kind::Task, 0));
    rig.alone_on(n);
    rig.boot()?;
    for _ in 0..3 {
        rig.all(Step::Later(1))?;
        rig.flow(|_, _| false)?;
    }
    is!(rig.b.model.nodes.iter().all(|p| p.link.connected()));
    rig.all(Step::Pass)?;
    is!(rig.b.model.hold[&t].node() == Some(n));
    // All gets through but its claim, until the offer is over.
    for _ in 0..10 {
        rig.flow(|m, d| m.asks(d, t, Ask::Claim))?;
        rig.all(Step::Later(1))?;
        rig.all(Step::Pass)?;
    }
    is!(rig.b.model.nodes[n].link.connected());
    is!(rig.b.model.hold[&t].node().is_none());
    rig.all(Step::Allow)?;
    rig.all(Step::Pass)?;
    is!(rig.b.model.hold[&t].node() == Some(1 - n));
    rig.live(10)?;
    is!(rig.runs(t).is_some());
    Ok(())
}

/// A node that was asleep for less than its holds last goes on with all it
/// runs.
fn naps(rig: &mut Rig) -> Result<(), String> {
    let n = 0;
    rig.boot()?;
    rig.live(6)?;
    rig.both_on(n)?;
    let pids = |rig: &Rig| -> Vec<Pid> {
        let all = rig.b.model.at[n].services.values();
        all.map(|p| p.pid).collect()
    };
    let had = pids(rig);
    for asleep in [true, false] {
        rig.step(&Do::Freeze(n, asleep))?;
        rig.beside(n, 30)?;
        rig.step(&Do::Thaw(n))?;
        rig.live(30)?;
        is!(pids(rig) == had);
    }
    Ok(())
}

/// The node's program goes for an update while two tasks run, one of them
/// in a step that must not be cut: that one lives until it says so.
fn update_and_protected(rig: &mut Rig) -> Result<(), String> {
    rig.boot()?;
    rig.live(6)?;
    let runs = |rig: &Rig, t: usize| rig.runs(Work(Kind::Task, t));
    let (n, kept) = runs(rig, 0).ok_or("the task does not run")?;
    let mut others = (1..TASKS).filter_map(|t| runs(rig, t));
    let other = others.find(|(at, _)| *at == n).ok_or("only one runs")?.1;
    rig.all(Step::Protect(0, true))?;
    rig.step(&Do::Leave(n))?;
    rig.live(CUT_AFTER + 15)?;
    is!(alive(kept) && !alive(other));
    is!(rig.b.model.at[n].life != Life::Off);
    rig.all(Step::Protect(0, false))?;
    rig.live(15)?;
    is!(!alive(kept));
    Ok(())
}

/// A node running two services of one bot is told to stop after the owner
/// deletes one of them, before the node hears of the deletion: its batched
/// stopping notice names both services and is refused by the server.
fn stopped_after_service_deleted(rig: &mut Rig) -> Result<(), String> {
    let n = 0;
    rig.alone_on(n);
    rig.boot()?;
    rig.all(Step::Declare(0, 0, n))?;
    rig.all(Step::Declare(1, 0, n))?;
    rig.live(20)?;
    is!(rig.serves(n, 0) && rig.serves(n, 1));
    rig.all(Step::Delete(1))?;
    rig.step(&Do::Halt(n))?;
    rig.live(10)?;
    is!(rig.b.model.at[n].life == Life::Off);
    Ok(())
}
