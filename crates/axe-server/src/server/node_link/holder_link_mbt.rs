//! The real server beside the Holder and Link models (`axe_model::system`):
//! random sequences of what two nodes, the owner and the clock do, with
//! tasks, bots and services on the same nodes at once.
//!
//! The server code runs as it is, on a real database: the scheduler's pass,
//! the link's handshake and handlers, and the HTTP routes of the nodes. The
//! nodes are the model's. Only two things are the test's own:
//!
//! - the clock ([`clock`]): time stands still until a step moves it;
//! - the loop that carries frames over a socket (`multiplexed`): the test
//!   takes the queued frames itself, and keeps that loop's few rules (what
//!   it renews and when, what an answer does, when it gives up). So a loop
//!   that breaks one of those is not seen here, and neither is an owner's
//!   change that is not announced to the scheduler.
//!
//! After every step the leases, tasks, runs, wakes, services and keys in
//! the database must be the model's. A failing sequence is cut down and
//! printed with its seed.
//!
//! `AXE_MBT_CASES` sets the number of sequences, `AXE_MBT_SEED` (or
//! `PROPTEST_RNG_SEED`) adds a run with that seed to the pinned one, and
//! `AXE_MBT_REPORT` names a directory for the coverage report.
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axe_core::db::{self, Actor};
use axe_core::{bot, node_bind, remote, service};
use axe_model::coverage::Coverage;
use axe_model::explore::{explore, Config, Subject};
use axe_model::holder::State as Hold;
use axe_model::parts::{End, Kind, Seen, TaskState, Work};
use axe_model::system::{
    self, Ask, Call, Listed, Msg, Passed, Reply, Step, System, Tick, Told, Why, BOTS, NODES,
    QUEUES, SERVICES,
};
use axe_model::{Node, Secs};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::super::{error_response, route, write_topics, Request, Response, State};
use super::{handshake, renew, unasked, Job, Link, Slot, MUX_QUEUE};
use crate::topic::{Topic, Topics};

/// The pinned seed: what it reaches is checked, at a tenth of the sequences
/// too (pull requests). When it misses something after a change, look first
/// why that no longer happens; then raise its weight ([`System::steps`]) or
/// pick a seed that reaches it.
const SEED: u64 = 342;
const STEPS: u64 = 180;
/// When the sequences begin (seconds since 1970).
const BEGIN: i64 = 1_900_000_000;

const NODE: [&str; NODES] = ["na", "nb"];
/// Bot 0 owns the first tasks and the services, bot 1 the other task.
const BOT: [&str; BOTS] = ["ba", "bb"];
const SERVICE: [&str; SERVICES] = ["s0", "s1"];

/// The clock of the thread that runs a sequence. Every way to read the time
/// (the standard library, SQLite) ends in one of these two functions; other
/// threads get the real ones.
mod clock {
    use std::cell::Cell;

    thread_local! {
        static NOW: Cell<Option<i64>> = const { Cell::new(None) };
    }

    pub fn set(to: Option<i64>) {
        NOW.set(to);
    }

    #[no_mangle]
    extern "C" fn clock_gettime(id: libc::clockid_t, to: *mut libc::timespec) -> libc::c_int {
        let wall = matches!(id, libc::CLOCK_REALTIME | libc::CLOCK_MONOTONIC);
        match NOW.try_with(Cell::get).ok().flatten().filter(|_| wall) {
            // SAFETY: the caller gives a place for the time.
            Some(now) => unsafe {
                (*to).tv_sec = now;
                (*to).tv_nsec = 0;
                0
            },
            // SAFETY: the same call, to the kernel.
            None => unsafe { libc::syscall(libc::SYS_clock_gettime, id, to) as libc::c_int },
        }
    }

    #[no_mangle]
    extern "C" fn gettimeofday(to: *mut libc::timeval, _: *mut libc::c_void) -> libc::c_int {
        let mut t = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let r = clock_gettime(libc::CLOCK_REALTIME, &mut t);
        // SAFETY: the caller gives a place for the time.
        unsafe {
            (*to).tv_sec = t.tv_sec;
            (*to).tv_usec = t.tv_nsec / 1000;
        }
        r
    }
}

type Answer = Box<dyn FnOnce(Value) + Send>;

/// The server's side of one connection, as its loop would hold it.
struct Wire {
    link: Link,
    jobs: mpsc::Receiver<Job>,
    /// Frames the node has not answered, oldest first (`None`: a heartbeat).
    waiting: VecDeque<Option<Answer>>,
    offers: BTreeMap<(Work, i64), Answer>,
}

struct Rig {
    model: System,
    /// `None` only while it restarts.
    st: Option<Arc<State>>,
    dir: tempfile::TempDir,
    generation: [String; NODES],
    tasks: Vec<i64>,
    contexts: Vec<i64>,
    wires: [Option<Wire>; NODES],
    /// A link let in and not connected yet.
    dialled: [Option<Link>; NODES],
    /// The link before the present one.
    old: [Option<Link>; NODES],
    /// The model's runs, as the server numbers them.
    runs: BTreeMap<u64, i64>,
    /// And back: of a task or not, and the server's number.
    known: BTreeMap<(bool, i64), (Work, u64)>,
    /// The body of each request made: said again, it is the same.
    bodies: BTreeMap<u64, Value>,
    /// The last key given to each open run.
    keys: BTreeMap<u64, (Work, String)>,
    /// The claim that has each task, by its number.
    claims: BTreeMap<(usize, i64), String>,
}

/// What every sequence starts from: a database with the bots, tasks,
/// services and nodes in it.
struct Template {
    dir: tempfile::TempDir,
    generation: [String; NODES],
    tasks: Vec<i64>,
    contexts: Vec<i64>,
}

fn template() -> &'static Template {
    static T: OnceLock<Template> = OnceLock::new();
    T.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("axe.db")).unwrap();
        let owner = Actor::new("human");
        for name in BOT {
            let b: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
            bot::create(&mut conn, &owner, &b, remote::epoch()).unwrap();
        }
        let generation = NODE.map(|n| {
            let r = remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
            // It is not known yet: each sequence connects it.
            conn.execute("UPDATE dispatcher SET expires=0", []).unwrap();
            r["generation"].as_str().unwrap().to_string()
        });
        let tx = conn.unchecked_transaction().unwrap();
        for name in BOT {
            node_bind::set_allowed(&tx, name, &NODE.map(node_bind::of_dispatcher)).unwrap();
        }
        tx.commit().unwrap();
        let new = service::NewService {
            api_token: true,
            ..serde_json::from_value(json!({"command": "sleep 60"})).unwrap()
        };
        for (i, name) in SERVICE.iter().enumerate() {
            let d = service::Declare {
                owner: Some(format!("bot:{}", BOT[0])),
                node: Some(NODE[i % NODES].into()),
                ..Default::default()
            };
            service::declare(&mut conn, &owner, name, &new, &d, None).unwrap();
        }
        let tasks = QUEUES
            .iter()
            .map(|q| {
                let t = db::NewTask {
                    agent: None,
                    title: "work",
                    detail: "",
                    state: "pending",
                };
                db::add_task(&mut conn, &Actor::new(&format!("bot:{}", BOT[*q])), &t).unwrap()
            })
            .collect();
        let contexts = BOT
            .iter()
            .map(|b| {
                axe_core::lease::context_id(&conn, b, "background")
                    .unwrap()
                    .unwrap()
            })
            .collect();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .unwrap();
        Template {
            dir,
            generation,
            tasks,
            contexts,
        }
    })
}

/// The state `axe server` builds at its start (`super::super::run`), on the
/// database at `path`; the stores nothing here uses are shared.
fn server(path: &Path) -> Arc<State> {
    let shared = |name: &str| {
        let p: PathBuf = template().dir.path().join(name);
        Some(p.to_string_lossy().into_owned())
    };
    let mut cfg = crate::config::Config::default();
    cfg.docs.dir = shared("docs.git");
    cfg.blobs.dir = shared("blobs");
    let docs = {
        // Each open writes the shared repository: one test at a time.
        static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        crate::doc::Store::open(&cfg.docs, path).unwrap()
    };
    let conn = db::open_cached(path, 256).unwrap();
    conn.execute_batch("PRAGMA synchronous=OFF").unwrap();
    let form_page = cfg.forms.page_for(None).unwrap();
    let db = db::Db::with_writer(conn, path, db::READERS, 256).unwrap();
    let beside = |name: &str| path.with_file_name(name);
    let live = axe_core::live::Live::open(&db.write().0, remote::epoch()).unwrap();
    Arc::new(State {
        live,
        metrics: crate::metrics::Metrics::new(&[], &[]),
        config_path: beside("config.toml"),
        db_path: path.into(),
        db,
        ops_token: None,
        no_auth: true,
        local_only: None,
        changes: Default::default(),
        stop: Default::default(),
        connections: Default::default(),
        max_connections: cfg.server.max_connections,
        relay: Default::default(),
        rc: Default::default(),
        cost: Default::default(),
        admission: Default::default(),
        heard: Default::default(),
        pause: Default::default(),
        telegram: None,
        blobs: crate::blob::Store::open(&cfg.blobs, path).unwrap(),
        hosts: None,
        form_page,
        docs,
        refs: Default::default(),
        forms: crate::form::Forms::open(beside("forms.json"), remote::epoch()),
        setup: crate::setup::Dismissals::open(beside("setup.json")),
        tunnels_on: false,
        tunnel_codes: Default::default(),
        tunnel_streams: Default::default(),
        tunnel_slots: Default::default(),
        session_slots: Default::default(),
        owner_shells: Default::default(),
        tunnel_log: Default::default(),
        min_protocol: crate::version::MIN_PROTOCOL,
        node: Default::default(),
        upgrade: Default::default(),
        watch: Default::default(),
        conflicts: Default::default(),
        pair_attempts: Default::default(),
        push: super::super::scheduler::Push::new(),
        cfg,
    })
}

fn request(method: &str, path: &str, body: &Value) -> Request {
    let (path, query) = super::super::parse_target(path);
    Request {
        method: method.into(),
        target: String::new(),
        path,
        query,
        headers: Default::default(),
        raw_headers: vec![],
        body: serde_json::to_vec(body).unwrap(),
        streamed: None,
        auth: Default::default(),
    }
}

/// One of the server's routes, as a connection calls it.
fn call(st: &State, method: &str, path: &str, body: &Value) -> Response {
    let req = request(method, path, body);
    let r = route(st, &req).unwrap_or_else(|e| error_response(&e));
    if r.status < 300 {
        if let Some(t) = write_topics(st, &req, &r) {
            st.changes.bump(&t);
        }
    }
    r
}

fn parsed(r: &Response) -> Value {
    serde_json::from_slice(&r.body).unwrap_or_default()
}

fn text(r: &Response) -> String {
    format!("{} {}", r.status, String::from_utf8_lossy(&r.body))
}

/// It has room for everything: how full a node is, is not the models'.
fn room() -> Value {
    json!({"tasks_free": 50, "bots_free": null, "tasks": true, "bots": true})
}

fn kind_name(k: Kind) -> &'static str {
    match k {
        Kind::Task => "task",
        Kind::Bot => "bot",
        Kind::Service => "service",
    }
}

impl Rig {
    fn new() -> Rig {
        clock::set(Some(BEGIN));
        let t = template();
        let dir = tempfile::tempdir().unwrap();
        std::fs::copy(t.dir.path().join("axe.db"), dir.path().join("axe.db")).unwrap();
        Rig {
            model: System::new(),
            st: Some(server(&dir.path().join("axe.db"))),
            dir,
            generation: t.generation.clone(),
            tasks: t.tasks.clone(),
            contexts: t.contexts.clone(),
            wires: [None, None],
            dialled: [None, None],
            old: [None, None],
            runs: BTreeMap::new(),
            known: BTreeMap::new(),
            bodies: BTreeMap::new(),
            keys: BTreeMap::new(),
            claims: BTreeMap::new(),
        }
    }

    fn st(&self) -> &Arc<State> {
        self.st.as_ref().expect("the server runs")
    }

    fn work_id(&self, w: Work) -> String {
        match w.0 {
            Kind::Task => self.tasks[w.1].to_string(),
            Kind::Bot => self.contexts[w.1].to_string(),
            Kind::Service => SERVICE[w.1].to_string(),
        }
    }

    fn work(&self, kind: &str, id: &str) -> Work {
        let k = match kind {
            "task" => Kind::Task,
            "bot_context" => Kind::Bot,
            _ => Kind::Service,
        };
        system::works()
            .find(|w| w.0 == k && self.work_id(*w) == id)
            .unwrap_or_else(|| panic!("no work {kind} {id}"))
    }

    // --- Frames.

    fn told(&self, s: &Value) -> Told {
        let name = s["name"].as_str().unwrap();
        assert!(s["node"].is_null(), "a node is not told where a service is");
        Told {
            service: SERVICE.iter().position(|n| *n == name).unwrap(),
            on: s["enabled"] == true,
            number: s["fence"].as_i64(),
        }
    }

    /// A frame to a node, as the model says it.
    fn read_frame(&self, q: &Value) -> Msg {
        match q["kind"].as_str().unwrap() {
            k @ ("dispatch_task" | "dispatch_bot") => {
                let body = &q["work"];
                let work = match k {
                    "dispatch_task" => self.work("task", &body["id"].to_string()),
                    _ => {
                        let b = BOT.iter().position(|b| body["bot"] == *b).unwrap();
                        assert_eq!(body["context"], "background");
                        Work(Kind::Bot, b)
                    }
                };
                let number = q["fence_token"].as_i64().unwrap();
                Msg::Offer { work, number }
            }
            "cancel_run" => {
                let kind = q["run_kind"].as_str().unwrap();
                let run = (kind == "task", q["run"].as_i64().unwrap());
                let (work, run) = *self.known.get(&run).expect("a run it started");
                let why = match q["reason"].as_str().unwrap() {
                    "fenced" => Why::Fenced,
                    _ => Why::Asked,
                };
                Msg::Cancel { work, run, why }
            }
            "services" => {
                let list = q["services"].as_array().unwrap();
                Msg::Services {
                    seq: q["seq"].as_u64().unwrap(),
                    list: list.iter().map(|s| self.told(s)).collect(),
                }
            }
            other => panic!("an unexpected frame {other}"),
        }
    }

    /// Takes what the server queued for node `n`; its loop renews the
    /// node's leases before each frame goes out.
    fn take_frames(&mut self, n: Node) -> Vec<Msg> {
        let mut out = vec![];
        let mut queued = vec![];
        if let Some(w) = &mut self.wires[n] {
            while let Ok(job) = w.jobs.try_recv() {
                queued.push(job);
            }
        }
        for job in queued {
            let m = self.read_frame(&job.query);
            renew(self.st(), NODE[n]).unwrap();
            let w = self.wires[n].as_mut().unwrap();
            match &m {
                Msg::Offer { work, number } => {
                    w.offers.insert((*work, *number), job.reply);
                }
                _ => w.waiting.push_back(Some(job.reply)),
            }
            out.push(m);
        }
        out
    }

    /// A message of a node, as the frame it sends unasked.
    fn write_frame(&self, m: &Msg) -> Option<Value> {
        Some(match m {
            Msg::Room => json!({"kind": "node_telemetry", "telemetry": room()}),
            Msg::Runs(listed, open) => {
                let one = |l: &Listed| {
                    json!({"kind": kind_name(l.work.0), "run": self.runs[&l.run],
                        "fence": l.number})
                };
                let open: Vec<i64> = open.iter().map(|r| self.runs[r]).collect();
                json!({"kind": "reattach_runs",
                    "runs": listed.iter().map(one).collect::<Vec<_>>(), "open_tasks": open})
            }
            Msg::Report(r) => {
                let mut statuses = serde_json::Map::new();
                let mut fences = serde_json::Map::new();
                for (s, p) in &r.runs {
                    let state = if p.stopping { "stopping" } else { "running" };
                    let status = json!({"state": state, "pid": p.process,
                        "started_at": p.process.to_string()});
                    statuses.insert(SERVICE[*s].into(), status);
                    if let Some(f) = p.number {
                        fences.insert(SERVICE[*s].into(), json!(f));
                    }
                }
                for (s, f) in &r.stopped {
                    statuses.insert(SERVICE[*s].into(), json!({"state": "stopped"}));
                    if let Some(f) = f {
                        fences.insert(SERVICE[*s].into(), json!(f));
                    }
                }
                json!({"kind": "service_status", "seq": r.seq, "statuses": statuses,
                    "fences": fences})
            }
            _ => return None,
        })
    }

    /// The node answered a frame: the loop's part of it.
    fn answered(&mut self, n: Node, job: Option<Answer>, answer: Value) {
        let st = Arc::clone(self.st());
        remote::heartbeat(&st.conn(), NODE[n], &self.generation[n]).unwrap();
        if let Some(reply) = job {
            reply(answer);
        }
    }

    fn hear(&mut self, n: Node, m: &Msg) {
        match m {
            Msg::Read => {
                let job = self.wires[n].as_mut().unwrap().waiting.pop_front();
                self.answered(n, job.expect("a frame it answers"), json!({"ok": true}));
            }
            Msg::Answer { work, number, yes } => {
                let w = self.wires[n].as_mut().unwrap();
                if let Some(job) = w.offers.remove(&(*work, *number)) {
                    let status = if *yes { "accepted" } else { "busy" };
                    let answer = json!({"status": status, "telemetry": room()});
                    self.answered(n, Some(job), answer);
                }
            }
            _ => {
                let frame = self.write_frame(m).expect("an unasked frame");
                let w = self.wires[n].as_ref().unwrap();
                unasked(self.st(), &w.link, &frame).unwrap();
            }
        }
    }

    /// The link of `n` ended (`run`, after its loop).
    fn hang_up(&mut self, n: Node) {
        if let Some(w) = self.wires[n].take() {
            let st = self.st();
            let mut relay = st.relay.lock().unwrap();
            if relay
                .get(NODE[n])
                .is_some_and(|s| s.connection == w.link.connection)
            {
                relay.remove(NODE[n]);
                drop(relay);
                st.push.disconnected(NODE[n], &w.link.connection);
                st.live.disconnected(&st.conn(), NODE[n]).unwrap();
                st.changes.bump(&Topics::of([Topic::Node]));
            }
        }
        self.old[n] = None;
    }

    // --- Requests.

    fn body(&self, n: Node, c: &Call) -> Value {
        let run = c.run.map(|r| self.runs[&r]);
        let number = c.number;
        let bot = c.work.0 == Kind::Bot;
        let claim = || {
            let key = (c.work.1, number.unwrap_or_default());
            self.claims.get(&key).cloned().unwrap_or("none".into())
        };
        let (op, mut b) = match c.ask {
            Ask::Claim if bot => (
                "bot_claim",
                json!({"bot": BOT[c.work.1], "context": "background", "agent": "x",
                    "claim": format!("dispatch:{}", c.id)}),
            ),
            Ask::Claim => (
                "claim",
                json!({"task": self.tasks[c.work.1], "claim": format!("dispatch:{}", c.id)}),
            ),
            Ask::Start => (
                "prepare",
                json!({"task": self.tasks[c.work.1], "claim": claim(), "agent": "x",
                    "mode": "fresh", "log": "/unused", "event": {}}),
            ),
            Ask::Key if bot => ("run_token", json!({ "run": run })),
            Ask::Key => (
                "run_token",
                json!({"run": run, "task": self.tasks[c.work.1]}),
            ),
            Ask::Activity => (
                if bot { "bot_activity" } else { "activity" },
                json!({"run": run, "activity": c.id.to_string()}),
            ),
            Ask::Cut => ("drain_abort", json!({ "run": run })),
            Ask::Finish(end) if bot => {
                let (code, reason) = match end {
                    End::Clean => (Some(0), "exit"),
                    End::Stopped => (None, "stop"),
                    End::NodeStopped => (None, "dispatcher_stopped"),
                    other => panic!("a bot's run does not end with {other:?} here"),
                };
                (
                    "bot_finish",
                    json!({"run": run, "code": code, "reason": reason}),
                )
            }
            Ask::Finish(end) => {
                let mut b = json!({"run": run, "code": 0, "resumed": false, "event": {},
                    "note": "session exited"});
                match end {
                    End::Clean => {}
                    End::ResumeCrash => (b["code"], b["resumed"]) = (json!(1), json!(true)),
                    End::Crash => b["code"] = json!(1),
                    End::Outage { again } => {
                        b["code"] = json!(1);
                        b["api_error"] = json!({"class": axe_core::failure::QUOTA_EXHAUSTED,
                            "retry_at": BEGIN + again as i64});
                    }
                    End::Drained => (b["code"], b["drained"]) = (json!(null), json!(true)),
                    End::Stopped => (b["code"], b["aborted"]) = (json!(null), json!(true)),
                    End::NodeStopped => {
                        (b["code"], b["note"]) = (json!(null), json!("dispatcher stopped"));
                    }
                    End::Settled => (b["code"], b["settled"]) = (json!(null), json!(true)),
                }
                ("finish", b)
            }
            Ask::GiveBack => (
                "release",
                json!({"task": self.tasks[c.work.1], "claim": claim(), "wait": 1,
                    "note": "no runtime"}),
            ),
            Ask::Notice => unreachable!("not an operation"),
        };
        b["fence"] = json!(number);
        json!({"dispatcher": NODE[n], "generation": self.generation[n],
            "operation_id": format!("op-{}", c.id), "op": op, "body": b})
    }

    fn arrive(&mut self, n: Node, id: u64, lost: bool) -> Result<(), String> {
        let c = self.model.nodes[n]
            .calls
            .iter()
            .find(|c| c.id == id)
            .unwrap()
            .clone();
        if c.work.0 == Kind::Service {
            return self.service_arrive(n, &c, lost);
        }
        let body = match self.bodies.get(&id) {
            Some(b) => b.clone(),
            None => self.body(n, &c),
        };
        self.bodies.insert(id, body.clone());
        let r = call(self.st(), "POST", "/api/dispatcher/operation", &body);
        let v = parsed(&r);
        let stale = v["error"]
            .as_str()
            .is_some_and(|e| e.contains("stale_fence"));
        // The server's numbers of the runs are bound below.
        let mut run = None;
        let got = match r.status {
            503 => Reply::Unknown,
            409 if stale => Reply::Stale,
            200 => match c.ask {
                Ask::Claim if c.work.0 == Kind::Bot => match v["run"].as_i64() {
                    Some(r) => {
                        run = Some(r);
                        // Said again when the run's hold is over, what
                        // number it names is not looked at.
                        let holds = self.model.hold[&c.work].counts(n, c.number.unwrap());
                        if holds && v["fence"].as_i64() != c.number {
                            return Err(format!("run {r} is not told {:?}: {v}", c.number));
                        }
                        Reply::Claimed(Some(0))
                    }
                    None => Reply::NotClaimed,
                },
                Ask::Claim if v.get("Claimed").is_some() => {
                    let claim = body["body"]["claim"].as_str().unwrap();
                    let key = (c.work.1, c.number.unwrap());
                    self.claims.insert(key, claim.to_string());
                    Reply::Claimed(None)
                }
                Ask::Claim => Reply::NotClaimed,
                Ask::Start => {
                    run = v.as_i64();
                    Reply::Started(0)
                }
                Ask::Cut | Ask::GiveBack => Reply::Said(v == true),
                Ask::Finish(_) => Reply::Said(v == true),
                Ask::Key => {
                    let secret = v["token"].as_str().unwrap().to_string();
                    self.keys.insert(c.run.unwrap(), (c.work, secret));
                    Reply::Done
                }
                _ => Reply::Done,
            },
            _ => refused(&r)?,
        };
        let want = self.model.arrive(n, id, lost, got == Reply::Unknown)?;
        let (want, new) = match want {
            Reply::Claimed(Some(r)) => (Reply::Claimed(Some(0)), Some(r)),
            Reply::Started(r) => (Reply::Started(0), Some(r)),
            w => (w, None),
        };
        if want != got {
            return Err(format!(
                "request {id} ({:?} of {}) was answered {got:?} ({}), not {want:?}",
                c.ask,
                c.work,
                text(&r)
            ));
        }
        if let Some(new) = new {
            let run = run.expect("its run");
            let task = c.work.0 == Kind::Task;
            self.known.insert((task, run), (c.work, new));
            let before = self.runs.insert(new, run);
            if before.is_some_and(|b| b != run) {
                return Err(format!(
                    "said again, request {id} got run {run}, not {before:?}"
                ));
            }
        }
        Ok(())
    }

    fn service_arrive(&mut self, n: Node, c: &Call, lost: bool) -> Result<(), String> {
        let name = SERVICE[c.work.1];
        let r = match c.ask {
            Ask::Key => call(
                self.st(),
                "POST",
                "/api/dispatcher/service-token",
                &json!({"id": NODE[n], "generation": self.generation[n], "service": name,
                    "fence": c.number}),
            ),
            _ => {
                let fences: BTreeMap<&str, i64> = c.number.iter().map(|f| (name, *f)).collect();
                call(
                    self.st(),
                    "POST",
                    "/api/dispatcher/service-notice",
                    &json!({"bot": BOT[0], "kind": "crash_loop", "services": [name],
                        "text": "it fails", "key": format!("k{}", c.id), "id": NODE[n],
                        "fences": fences}),
                )
            }
        };
        let got = match r.status {
            200 => Reply::Done,
            _ if text(&r).contains("stale_fence") => Reply::Stale,
            _ => refused(&r)?,
        };
        let want = self.model.arrive(n, c.id, lost, false)?;
        match want == got {
            true => Ok(()),
            false => Err(format!(
                "request {} ({:?} of {}) was answered {}, not {want:?}",
                c.id,
                c.ask,
                c.work,
                text(&r)
            )),
        }
    }

    // --- Steps.

    fn pass(&mut self) -> Result<(), String> {
        super::super::scheduler::pass(self.st()).map_err(|e| format!("the pass failed: {e:#}"))?;
        let mut seen = Passed::default();
        for (kind, id, node, number, _, until) in self.leases() {
            if kind == "service" {
                let w = self.work(&kind, &id);
                seen.services[w.1] = Some((node, number, until));
            }
        }
        for (s, known) in seen.known.iter_mut().enumerate() {
            *known = self.service(&self.st().conn(), s).1;
        }
        for (n, sent) in seen.sent.iter_mut().enumerate() {
            *sent = self.take_frames(n);
        }
        self.model.passed(&seen)
    }

    fn later(&mut self, secs: Secs) {
        for _ in 0..secs {
            for t in self.model.second() {
                match t {
                    Tick::Second => {
                        let now = BEGIN + self.model.now as i64;
                        clock::set(Some(now));
                        // Housekeeping's part of the node leases.
                        let st = self.st();
                        if st.live.due(now) {
                            st.live.tick(&st.conn(), now, 300).unwrap();
                        }
                    }
                    Tick::Beat { node, answered } => {
                        renew(self.st(), NODE[node]).unwrap();
                        match answered {
                            true => self.answered(node, None, json!({})),
                            false => {
                                let w = self.wires[node].as_mut().unwrap();
                                w.waiting.push_back(None);
                            }
                        }
                    }
                    Tick::Cut { node } => self.hang_up(node),
                    Tick::Unanswered { node, work, number } => {
                        let w = self.wires[node].as_mut().unwrap();
                        let job = w.offers.remove(&(work, number)).unwrap();
                        job(json!({"status": "timeout"}));
                    }
                }
            }
        }
    }

    fn dial(&mut self, n: Node) {
        let st = Arc::clone(self.st());
        let me = json!({"id": NODE[n], "generation": self.generation[n], "relay_ids": true,
            "protocol": crate::version::PROTOCOL});
        let r = call(&st, "POST", "/api/dispatcher/register", &me);
        let removed = self.model.nodes[n].removed;
        match removed {
            true => assert!(text(&r).contains("was removed"), "{}", text(&r)),
            false => assert_eq!(r.status, 200, "{}", text(&r)),
        }
        let path = format!(
            "/api/dispatcher/connect?id={}&generation={}&instance=i",
            NODE[n], self.generation[n]
        );
        let mut req = request("GET", &path, &json!({}));
        for (k, v) in [
            ("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="),
            ("sec-websocket-version", "13"),
            ("upgrade", "websocket"),
        ] {
            req.headers.insert(k.into(), v.into());
        }
        let link = handshake(&st, &req);
        self.dialled[n] = match removed {
            true => {
                let why = format!("{:#}", link.err().expect("a removed node is let in"));
                assert!(why.contains("stale dispatcher ownership"), "{why}");
                None
            }
            false => Some(link.unwrap()),
        };
    }

    /// What `run` does before its loop.
    fn connect(&mut self, n: Node) {
        let st = Arc::clone(self.st());
        let link = self.dialled[n].take().expect("it dialled");
        let (sender, jobs) = mpsc::channel(MUX_QUEUE);
        {
            let mut relay = st.relay.lock().unwrap();
            let slot = Slot {
                connection: link.connection.clone(),
                instance: link.instance.clone(),
                sender,
            };
            relay.insert(link.id.clone(), slot);
            let scope = link.scope.clone();
            st.push
                .connected(&link.id, &link.connection, &link.generation, scope);
        }
        st.changes.bump(&Topics::of([Topic::Node]));
        let wire = Wire {
            link,
            jobs,
            waiting: VecDeque::new(),
            offers: BTreeMap::new(),
        };
        self.old[n] = self.wires[n].replace(wire).map(|w| w.link);
    }

    /// `f` on the database, as one of the server's own writes.
    fn write<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        let st = self.st();
        let out = f(&mut st.conn());
        st.changes.bump(&Topics::all());
        out
    }

    fn put(&self, t: usize, to: TaskState, agent: bool) -> anyhow::Result<()> {
        let now = self.model.now;
        let c = db::Changes {
            state: Some(to.name().into()),
            not_before: match to {
                TaskState::Pending(at) if at > now => Some(format!("+{}s", at - now)),
                _ => None,
            },
            ..Default::default()
        };
        let actor = Actor::new(if agent { "agent" } else { "human" });
        self.write(|conn| {
            let tx = conn.unchecked_transaction()?;
            db::apply_changes(&tx, &actor, self.tasks[t], &c, None)?;
            Ok(tx.commit()?)
        })
    }

    fn owner(&mut self, step: &Step) -> Result<(), String> {
        let human = Actor::new("human");
        let now = remote::epoch();
        let ok = |r: Response| match r.status {
            200..=299 => Ok(()),
            _ => Err(text(&r)),
        };
        let done: Result<(), String> = match *step {
            Step::Put(t, to, agent) => {
                let open = self.model.tasks[t].open;
                let may = to == TaskState::Escalated || open.is_none_or(|o| !o.stopping);
                match self.put(t, to, agent) {
                    Err(e) if !may && format!("{e:#}").contains("task must remain escalated") => {
                        Ok(())
                    }
                    Ok(()) if !may => Err("moved on although its run is being aborted".into()),
                    r => r.map_err(|e| format!("{e:#}")),
                }
            }
            Step::Protect(t, on) => {
                let agent = Actor::new("agent");
                let r = self.write(|c| remote::protect(c, self.tasks[t], !on, None, &agent));
                match (self.model.protects(t, on), r) {
                    (true, Ok(_)) => Ok(()),
                    (false, Err(e)) if format!("{e:#}").contains("is being aborted") => Ok(()),
                    (may, r) => Err(format!("allowed: {may}, answered {r:?}")),
                }
            }
            Step::Abort(t) => {
                let run = self.runs[&self.model.tasks[t].open.unwrap().run];
                self.write(|c| remote::abort(c, self.tasks[t], run, &human))
                    .map(|_| ())
                    .map_err(|e| format!("{e:#}"))
            }
            Step::Wake(b) => self
                .write(|c| bot::add_wake(c, &human, BOT[b], now, "wake", None, now))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::StopBot(b) => self
                .write(|c| bot::change_in(c, &human, BOT[b], "stop", Some("background")))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::Move(s, n) => self
                .write(|c| {
                    let spec = service::get(c, SERVICE[s])?.spec;
                    let d = service::Declare {
                        node: Some(NODE[n].into()),
                        ..Default::default()
                    };
                    service::declare(c, &human, SERVICE[s], &spec, &d, None)
                })
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::Turn(s, on) => self
                .write(|c| service::set_enabled(c, &human, SERVICE[s], on, None))
                .map(|_| ())
                .map_err(|e| format!("{e:#}")),
            Step::Drain(n, on) => {
                let verb = if on { "drain" } else { "undrain" };
                let path = format!("/api/nodes/{}/{verb}", NODE[n]);
                ok(call(self.st(), "POST", &path, &json!({})))
            }
            Step::Remove(n, force) => {
                let path = format!("/api/nodes/{}", NODE[n]);
                let body = json!({"force": force, "note": "gone"});
                let r = call(self.st(), "DELETE", &path, &body);
                match (self.model.removes(n, force), r.status) {
                    (true, 200..=299) => {
                        // Its loop ends when its slot is gone.
                        if self.st().relay.lock().unwrap().contains_key(NODE[n]) {
                            return Err("the removed node keeps its connection".into());
                        }
                        self.wires[n] = None;
                        self.old[n] = None;
                        Ok(())
                    }
                    (false, 409) => Ok(()),
                    (may, _) => Err(format!("allowed: {may}, answered {}", text(&r))),
                }
            }
            _ => Ok(()),
        };
        done.map_err(|e| format!("{step}: {e}"))
    }

    fn take(&mut self, step: &Step) -> Result<(), String> {
        match *step {
            Step::Pass => return self.pass(),
            Step::Later(s) => {
                self.later(s);
                return Ok(());
            }
            Step::Arrive(n, id, lost) => return self.arrive(n, id, lost),
            Step::Restart => {
                self.wires = [None, None];
                self.dialled = [None, None];
                self.old = [None, None];
                let old = self.st.take().unwrap();
                assert_eq!(Arc::strong_count(&old), 1, "the old server is gone");
                drop(old);
                self.st = Some(server(&self.dir.path().join("axe.db")));
            }
            Step::Crash(n) => self.hang_up(n),
            Step::Dial(n) => self.dial(n),
            Step::Connect(n) => self.connect(n),
            Step::Hear(n) => {
                let m = self.model.nodes[n].link.up[0].message.clone();
                self.hear(n, &m);
            }
            Step::HearOld(n) => {
                let m = self.model.nodes[n].old.clone().unwrap();
                let frame = self.write_frame(&m).expect("an unasked frame");
                unasked(self.st(), self.old[n].as_ref().unwrap(), &frame).unwrap();
            }
            _ => self.owner(step)?,
        }
        let mut want: [Vec<Msg>; NODES] = Default::default();
        for (n, m) in self.model.take(step) {
            want[n].push(m);
        }
        for (n, want) in want.iter().enumerate() {
            let got = self.take_frames(n);
            if got != *want {
                return Err(format!("node {n} was told {got:?} at once, not {want:?}"));
            }
        }
        Ok(())
    }

    // --- The database, beside the model.

    /// (kind, work, node, number, state, until).
    fn leases(&self) -> Vec<(String, String, Node, i64, String, Secs)> {
        let conn = self.st().conn();
        let mut q = conn
            .prepare_cached(
                "SELECT work_kind, work_id, node_id, fence_token, state, expires_at
                   FROM work_leases",
            )
            .unwrap();
        let rows = q.query_map([], |r| {
            let node: String = r.get(2)?;
            let until: i64 = r.get(5)?;
            Ok((
                r.get(0)?,
                r.get(1)?,
                NODE.iter().position(|n| *n == node).unwrap(),
                r.get(3)?,
                r.get(4)?,
                (until - BEGIN) as Secs,
            ))
        });
        rows.unwrap().map(Result::unwrap).collect()
    }

    /// Whether service `s` is on, and what its node last said of it.
    fn service(&self, conn: &Connection, s: usize) -> (bool, Option<Seen>) {
        let (on, status): (bool, String) = conn
            .query_row(
                "SELECT enabled, status FROM services WHERE name=?1",
                [SERVICE[s]],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let st: service::Status = serde_json::from_str(&status).unwrap_or_default();
        let seen = st.dispatcher.map(|d| {
            assert_eq!(st.state == "stopped", st.pid.is_none(), "{status}");
            Seen {
                node: NODE.iter().position(|n| *n == d).unwrap(),
                process: st.pid.map(u64::from),
                stopping: st.state == "stopping",
            }
        });
        (on, seen)
    }

    fn compare(&self) -> Result<(), String> {
        let same = |what: String, got: String, want: String| match got == want {
            true => Ok(()),
            false => Err(format!("{what} is {got}, not {want}")),
        };
        let leases = self.leases();
        for (w, h) in &self.model.hold {
            let id = self.work_id(*w);
            let got = leases
                .iter()
                .find(|l| self.work(&l.0, &l.1) == *w && l.1 == id)
                .map(|(_, _, n, f, s, until)| (*n, *f, s.as_str(), *until));
            let want = match h.state {
                Hold::Free => None,
                Hold::Offered {
                    node,
                    number,
                    until,
                } => Some((node, number, "dispatching", until)),
                Hold::Held {
                    node,
                    number,
                    until,
                    ..
                } => Some((node, number, "running", until)),
            };
            same(
                format!("the hold of {w} (node, number, state, until)"),
                format!("{got:?}"),
                format!("{want:?}"),
            )?;
        }
        let conn = self.st().conn();
        let one = |sql: &str, id: &dyn rusqlite::ToSql| -> Option<i64> {
            conn.prepare_cached(sql)
                .unwrap()
                .query_row([id], |r| r.get(0))
                .optional()
                .unwrap()
                .flatten()
        };
        for (t, m) in self.model.tasks.iter().enumerate() {
            let id = self.tasks[t];
            let state: String = conn
                .query_row("SELECT state FROM tasks WHERE id=?1", [id], |r| r.get(0))
                .unwrap();
            let at = one(
                "SELECT CAST(strftime('%s', not_before) AS INTEGER) FROM tasks WHERE id=?1",
                &id,
            );
            let run = one(
                "SELECT id FROM runs WHERE task_id=?1 AND ended_at IS NULL",
                &id,
            );
            let claim: Option<String> = conn
                .prepare_cached(
                    "SELECT c.dispatcher FROM tasks t
                       JOIN dispatch_claims c ON c.claim=t.claimed_by WHERE t.id=?1",
                )
                .unwrap()
                .query_row([id], |r| r.get(0))
                .optional()
                .unwrap();
            same(
                format!("the state of task {t}"),
                state,
                m.state.name().into(),
            )?;
            let awake = match m.state {
                TaskState::Pending(want) => match at {
                    Some(at) => at - BEGIN == want as i64,
                    None => want <= self.model.now,
                },
                _ => at.is_none(),
            };
            if !awake {
                return Err(format!("task {t} waits until {at:?}, not {:?}", m.state));
            }
            same(
                format!("the open run of task {t}"),
                format!("{run:?}"),
                format!("{:?}", m.open.map(|o| self.runs[&o.run])),
            )?;
            same(
                format!("the node that claimed task {t}"),
                format!("{claim:?}"),
                format!("{:?}", m.claim.map(|(n, _)| NODE[n])),
            )?;
        }
        for (b, m) in self.model.bots.iter().enumerate() {
            let run = one(
                "SELECT live_run_id FROM bot_contexts WHERE id=?1",
                &self.contexts[b],
            );
            let wakes = one(
                "SELECT COUNT(*) FROM bot_wakes WHERE context_id=?1 AND run_id IS NULL",
                &self.contexts[b],
            );
            same(
                format!("the open run of bot {b}"),
                format!("{run:?}"),
                format!("{:?}", m.open.map(|o| self.runs[&o.run])),
            )?;
            same(
                format!("whether a wake waits for bot {b}"),
                (wakes > Some(0)).to_string(),
                m.woken.to_string(),
            )?;
        }
        for (s, m) in self.model.services.iter().enumerate() {
            let (on, seen) = self.service(&conn, s);
            same(
                format!("what the server knows of service {s}"),
                format!("{on} {seen:?}"),
                format!("{} {:?}", m.on, m.seen),
            )?;
            let keys = one(
                "SELECT COUNT(*) FROM tokens WHERE context_id=?1 AND revoked_at IS NULL",
                &format!("service:{}", SERVICE[s]),
            );
            same(
                format!("the number of live keys of service {s}"),
                format!("{keys:?}"),
                format!("{:?}", Some(i64::from(m.key.is_some()))),
            )?;
        }
        for (s, m) in self.model.services.iter().enumerate() {
            let on: Option<String> = conn
                .prepare_cached(
                    "SELECT node FROM tokens WHERE context_id=?1 AND revoked_at IS NULL",
                )
                .unwrap()
                .query_row([format!("service:{}", SERVICE[s])], |r| r.get(0))
                .optional()
                .unwrap();
            same(
                format!("the node of the key of service {s}"),
                format!("{on:?}"),
                format!("{:?}", m.key.map(|n| format!("node:{}", NODE[n]))),
            )?;
        }
        for run in &self.model.undone {
            let run = self.runs[run];
            let kept = one("SELECT COUNT(*) FROM bot_wakes WHERE run_id=?1", &run);
            same(
                format!("the number of wakes kept by the lost run {run}"),
                format!("{kept:?}"),
                "Some(0)".into(),
            )?;
        }
        for run in &self.model.fenced {
            let run = self.runs[run];
            let how: Option<String> = conn
                .query_row("SELECT stop_reason FROM bot_runs WHERE id=?1", [run], |r| {
                    r.get(0)
                })
                .unwrap();
            same(
                format!("how run {run} ended"),
                format!("{how:?}"),
                "Some(\"fenced\")".into(),
            )?;
        }
        for (run, (w, secret)) in &self.keys {
            let open = self.model.open(*w).is_some_and(|o| o.run == *run);
            let works = axe_core::iam::resolve(&conn, secret, remote::epoch()).unwrap();
            same(
                format!("whether the key of run {run} of {w} works"),
                works.is_some().to_string(),
                open.to_string(),
            )?;
        }
        Ok(())
    }

    fn checked(&mut self, step: &Step) -> Result<(), String> {
        let before = self.model.shape();
        self.take(step)?;
        let changed = before != self.model.shape();
        self.model.cov.step(&step.kind(), changed);
        self.compare()?;
        // A key that stopped working is not looked at again.
        let model = &self.model;
        self.keys
            .retain(|run, (w, _)| model.open(*w).is_some_and(|o| o.run == *run));
        self.model.check()
    }
}

impl Subject for Rig {
    type Step = Step;

    fn steps(&self) -> Vec<(u64, Step)> {
        self.model.steps()
    }

    fn can(&self, step: &Step) -> bool {
        self.model.can(step)
    }

    fn step(&mut self, step: &Step) -> Result<(), String> {
        self.checked(step)
    }

    fn end(&mut self) -> Result<(), String> {
        let said = |e: String| format!("then, with every node back and all said: {e}");
        for _ in 0..4 {
            for _ in 0..500 {
                let Some(s) = self.model.calm() else { break };
                self.checked(&s).map_err(|e| said(format!("{s}: {e}")))?;
            }
            // Long enough for the server to look at everything by itself.
            for s in [Step::Pass, Step::Later(6), Step::Pass] {
                self.checked(&s).map_err(|e| said(format!("{s}: {e}")))?;
            }
        }
        self.model.calmed().map_err(said)
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        clock::set(None);
    }
}

/// What the server says when it refuses a request for the reasons the model
/// knows. Any other failure is not a refusal.
fn refused(r: &Response) -> Result<Reply, String> {
    const WHY: [&str; 4] = [
        "task no longer claimed",
        "claim does not belong to dispatcher",
        "is stopped",
        " runs on ",
    ];
    let said = text(r);
    match matches!(r.status, 400..=409) && WHY.iter().any(|w| said.contains(w)) {
        true => Ok(Reply::Refused),
        false => Err(format!("it failed: {} {said}", r.status)),
    }
}

/// The loop of a link (`multiplexed`) is not run here; the test takes its
/// place. At least the two agree on how long they wait.
#[test]
fn the_loop_waits_as_long_as_the_model() {
    assert_eq!(super::IDLE.as_secs(), system::PATIENCE);
    assert_eq!(axe_core::lease::DISPATCH_TTL as u64, system::PATIENCE);
    assert_eq!(axe_core::lease::RUN_TTL as u64, system::GRACE);
}

fn number(var: &str) -> Option<u64> {
    std::env::var(var).ok().and_then(|v| v.parse().ok())
}

/// The sequences of one seed; what they reached, or the one that failed.
fn run(seed: u64, cases: u64) -> Coverage {
    let mut all = Coverage::default();
    let config = Config {
        seed,
        cases,
        steps: STEPS,
    };
    clock::set(Some(BEGIN));
    let r = explore(config, Rig::new, |rig: Rig| all.merge(&rig.model.cov));
    clock::set(None);
    if let Err(f) = r {
        panic!("the server and the model disagree\n{f}");
    }
    all
}

fn cases() -> u64 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(600)
}

/// The report on what `seed` reached, printed and (`AXE_MBT_REPORT`) kept.
fn report(seed: u64, reached: &Coverage) {
    let title = format!("Holder and Link, on the server (seed {seed})");
    let report = reached.report(&title, &system::declared());
    if let Ok(dir) = std::env::var("AXE_MBT_REPORT") {
        std::fs::create_dir_all(&dir).unwrap();
        let file = format!("holder-link-{seed}.md");
        std::fs::write(Path::new(&dir).join(file), &report).unwrap();
    }
    println!("{report}");
}

/// The pinned seed: every declared state, transition, guard, fault and join
/// must really have happened.
#[test]
fn a_task_a_bot_and_a_service_are_each_held_by_one_node() {
    let reached = run(SEED, cases());
    report(SEED, &reached);
    let missing = reached.missing(&system::declared());
    assert!(missing.is_empty(), "never happened: {missing:#?}");
}

/// Another seed whenever one is given: it only has to agree.
#[test]
fn another_seed_agrees_too() {
    let seed = number("AXE_MBT_SEED").or_else(|| number("PROPTEST_RNG_SEED"));
    if let Some(seed) = seed.filter(|s| *s != SEED) {
        report(seed, &run(seed, cases()));
    }
}
