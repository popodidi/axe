//! The node's side of server-pushed dispatch (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3-§5, Phase 1).
//!
//! The control socket (`node_link.rs`) hands `dispatch_task` and
//! `dispatch_bot` frames to the node loop through [`Push::inbox`]; the loop
//! claims each with its fence and answers it (`ack` as status `accepted`,
//! else a `nack` status) through [`Push::outbox`], which the socket sends,
//! together with `node_telemetry` on a change of room and `reattach_runs`
//! after a reconnect (and its open task runs every [`OPEN_RUNS_EVERY`]). `cancel_run` frames for bot runs land in
//! [`Push::cancels`]. `services` frames (every service declared to the
//! node, numbered) land in [`Push::services`] and `voices` frames in
//! [`Push::voices`]; the node loop answers with `service_status` when what
//! its services do changes, after applying a push and on each new link.
//!
//! The self-fence ([`watch`]): when the socket has heard nothing from the
//! server for [`SELF_FENCE`] (a monotonic clock, store doc OD-5 option A),
//! the node kills its live bot runs and its services under a lease fence
//! before the server's leases on them lapse
//! ([`axe_core::lease::RUN_TTL`]) and the server hands them on. Task runs
//! keep running: their leases never lapse.
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use axe_core::bot::QueuedVoice;
use axe_core::service::Service;

/// How long the node runs bot runs without hearing from the server.
pub const SELF_FENCE: Duration = Duration::from_secs(45);

/// [`SELF_FENCE`]; `$AXE_SELF_FENCE_SECONDS` overrides it (tests only).
pub fn self_fence() -> Duration {
    std::env::var("AXE_SELF_FENCE_SECONDS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v: &u64| *v > 0)
        .map_or(SELF_FENCE, Duration::from_secs)
}

/// A pushed dispatch waiting for the node loop.
#[derive(Debug, Clone)]
pub struct Dispatch {
    /// The frame's request id: the answer echoes it.
    pub rid: Value,
    /// `dispatch_task` or `dispatch_bot`.
    pub kind: String,
    pub fence: i64,
    /// A task: its `db::Ready` row; a bot: `{bot, context}`.
    pub work: Value,
    /// The socket connection it came on ([`Push::link`]): an answer on a
    /// later connection would reach the wrong request id.
    pub link: u64,
}

/// The services the server declared to this node (a `services` frame).
#[derive(Debug, Clone)]
pub struct Declared {
    /// Its number on its link: the node's next report names it.
    pub seq: u64,
    pub services: Vec<Service>,
}

/// What the control socket and the node loop share for pushed dispatch.
pub struct Push {
    pub inbox: Mutex<VecDeque<Dispatch>>,
    /// Frames for the socket to send: answers (with `rid`) and unasked frames.
    pub outbox: Mutex<Vec<Value>>,
    /// Bot runs the server cancelled (`cancel_run`): (run, reason).
    pub cancels: Mutex<Vec<(i64, String)>>,
    /// When the socket last heard from the server.
    pub heard: Mutex<Instant>,
    /// Live pushed bot runs: run id -> process group.
    pub pids: Mutex<HashMap<i64, u32>>,
    /// Bot runs the self-fence killed; the loop finishes them `fenced`.
    pub fenced: Mutex<HashSet<i64>>,
    /// The last services pushed on this link, until the node loop takes them.
    pub services: Mutex<Option<Declared>>,
    /// Voice messages pushed for live bot runs, until the node loop takes them.
    pub voices: Mutex<Vec<QueuedVoice>>,
    /// The socket connection on which the server ended the last
    /// [`Push::ask_pass`]; 0: not yet.
    pass_done: std::sync::atomic::AtomicU64,
    /// Live services under a lease fence: name -> process group. The node
    /// loop refreshes it each tick.
    pub service_pids: Mutex<HashMap<String, u32>>,
    /// Services the self-fence killed; the loop then forgets them until the
    /// server declares them again.
    pub services_fenced: Mutex<HashSet<String>>,
    /// The telemetry last queued, so only changes are sent.
    sent: Mutex<Option<Value>>,
    /// The socket connection: one more on each reconnect.
    pub link: std::sync::atomic::AtomicU64,
    /// The socket is connected.
    pub linked: AtomicBool,
    /// The node loop runs: at a stop the socket stays until the loop said
    /// its last word ([`Push::close`]).
    pub held: AtomicBool,
    /// The node loop is done: the socket sends what is queued and closes.
    pub closed: AtomicBool,
}

impl Default for Push {
    fn default() -> Push {
        Push {
            inbox: Mutex::default(),
            outbox: Mutex::default(),
            cancels: Mutex::default(),
            heard: Mutex::new(Instant::now()),
            pids: Mutex::default(),
            fenced: Mutex::default(),
            services: Mutex::default(),
            voices: Mutex::default(),
            pass_done: std::sync::atomic::AtomicU64::new(0),
            service_pids: Mutex::default(),
            services_fenced: Mutex::default(),
            sent: Mutex::default(),
            link: std::sync::atomic::AtomicU64::new(0),
            linked: AtomicBool::new(false),
            held: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        }
    }
}

impl Push {
    /// The socket connection now.
    pub fn link(&self) -> u64 {
        self.link.load(Ordering::SeqCst)
    }

    /// The server answered or asked something: it is there, and renewed
    /// the node's leases before it did.
    pub fn heard(&self) {
        *self.heard.lock().unwrap() = Instant::now();
    }

    /// How long the server has been silent.
    pub fn silent(&self) -> Duration {
        self.heard.lock().unwrap().elapsed()
    }

    /// Asks the server for one pass (`axe node --once`): with room
    /// `telemetry` it offers what is ready, then ends the pass
    /// ([`Push::pass_ended`]). The connection it asked on; `None`: there is
    /// none now.
    pub fn ask_pass(&self, telemetry: Value) -> Option<u64> {
        let link = self.link();
        self.pass_done.store(0, Ordering::SeqCst);
        let frame = json!({"kind": "node_pass", "telemetry": telemetry});
        (self.linked.load(Ordering::SeqCst) && self.send_on(link, frame)).then_some(link)
    }

    /// The server ended the pass asked for on the connection now.
    pub fn end_pass(&self) {
        self.pass_done.store(self.link(), Ordering::SeqCst);
    }

    /// Whether the pass asked for on connection `link` is over.
    pub fn pass_ended(&self, link: u64) -> bool {
        self.pass_done.load(Ordering::SeqCst) == link
    }

    /// Queues `frame` for the socket.
    pub fn send(&self, frame: Value) {
        self.outbox.lock().unwrap().push(frame);
    }

    /// [`Push::send`] on connection `link` only: `false` when the socket
    /// reconnected since.
    pub fn send_on(&self, link: u64, frame: Value) -> bool {
        let mut outbox = self.outbox.lock().unwrap();
        let same = link == self.link();
        if same {
            outbox.push(frame);
        }
        same
    }

    /// Answers dispatch `d` with `status` (`accepted`, or why not) and the
    /// node's room; dropped when the socket reconnected since `d` came (its
    /// offer lapses on the server).
    pub fn answer(&self, d: &Dispatch, status: &str, telemetry: Value) {
        let frame = json!({"rid": d.rid, "status": status, "telemetry": telemetry});
        if self.send_on(d.link, frame) {
            *self.sent.lock().unwrap() = Some(telemetry);
        }
    }

    /// Queues `node_telemetry` when the room changed since it was last told.
    pub fn telemetry(&self, telemetry: Value) {
        let mut sent = self.sent.lock().unwrap();
        if sent.as_ref() == Some(&telemetry) {
            return;
        }
        *sent = Some(telemetry.clone());
        drop(sent);
        self.send(json!({"kind": "node_telemetry", "telemetry": telemetry}));
    }

    /// The socket reconnected: offers and answers of the old connection
    /// are void, and the server hears the room again.
    pub fn reconnected(&self) {
        // Before the link counts up: the loop never takes one of the old
        // connection for one of the new.
        *self.services.lock().unwrap() = None;
        {
            // Under its lock: nothing meant for the old connection is
            // queued after this ([`Push::send_on`]).
            let mut outbox = self.outbox.lock().unwrap();
            outbox.clear();
            self.link.fetch_add(1, Ordering::SeqCst);
        }
        self.inbox.lock().unwrap().clear();
        *self.sent.lock().unwrap() = None;
        self.linked.store(true, Ordering::SeqCst);
    }

    /// The oldest frame to send. It stays queued until [`Push::pop_out`].
    pub fn next_out(&self) -> Option<Value> {
        self.outbox.lock().unwrap().first().cloned()
    }

    /// The oldest frame went out.
    pub fn pop_out(&self) {
        self.outbox.lock().unwrap().remove(0);
    }

    /// Whether the socket should end: the node loop is done, or the node
    /// stops and no loop runs.
    pub fn ending(&self, stop: &AtomicBool) -> bool {
        self.closed.load(Ordering::SeqCst)
            || (stop.load(Ordering::SeqCst) && !self.held.load(Ordering::SeqCst))
    }

    /// The node loop is done: waits until the socket sent what is queued
    /// (the last `service_status`) and closed, at most `limit`.
    pub fn close(&self, limit: Duration) {
        self.closed.store(true, Ordering::SeqCst);
        let end = Instant::now() + limit;
        while self.linked.load(Ordering::SeqCst) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

/// The `reattach_runs` frame for the open runs of a journal: each run and
/// its fence, and every open task run (`open_tasks`): the server ends this node's others (`remote::end_unreported_runs`).
pub fn reattach_frame(
    fences: &BTreeMap<String, i64>,
    open_tasks: &[i64],
    open_bots: &[i64],
) -> Value {
    let mut runs = Vec::new();
    for run in open_tasks {
        if let Some(f) = fences.get(&format!("run:{run}")) {
            runs.push(json!({"kind": "task", "run": run, "fence": f}));
        }
    }
    for run in open_bots {
        if let Some(f) = fences.get(&format!("bot_run:{run}")) {
            runs.push(json!({"kind": "bot", "run": run, "fence": f}));
        }
    }
    json!({"kind": "reattach_runs", "runs": runs, "open_tasks": open_tasks})
}

/// How often a node on a live link reports its open task runs again
/// ([`open_runs_frame`]), so a run end the server never took heals without
/// a reconnect.
pub const OPEN_RUNS_EVERY: Duration = Duration::from_secs(300);

/// [`OPEN_RUNS_EVERY`]; `$AXE_OPEN_RUNS_REPORT_SECONDS` overrides it (tests only).
pub fn open_runs_every() -> Duration {
    std::env::var("AXE_OPEN_RUNS_REPORT_SECONDS")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v: &u64| *v > 0)
        .map_or(OPEN_RUNS_EVERY, Duration::from_secs)
}

/// The periodic report from a [`reattach_frame`]: only its `open_tasks`,
/// no `runs`, so the server ends the node's task runs it no longer runs
/// (`reconciled`) and confirms or fences no lease, as it does on a
/// reconnect.
pub fn open_runs_frame(mut reattach: Value) -> Value {
    reattach["runs"] = json!([]);
    reattach
}

/// The journal key of the fence operation `op` with `body` runs under:
/// `task:<id>` before a task run exists, `run:<id>` for a task run,
/// `bot_run:<id>` for a bot run. `None` for operations that name none.
pub fn fence_key(op: &str, body: &Value) -> Option<String> {
    let task = || body["task"].as_i64().map(|t| format!("task:{t}"));
    let run = |prefix: &str| body["run"].as_i64().map(|r| format!("{prefix}:{r}"));
    match op {
        "prepare" | "note" | "release" | "block" | "pre_check_done" => task(),
        "started" | "activity" | "drain_abort" | "finish" => run("run"),
        "run_token" if body["task"].is_i64() => run("run"),
        "run_token" | "bot_started" | "bot_activity" | "bot_transcript" | "bot_finish" => {
            run("bot_run")
        }
        _ => None,
    }
}

/// Whether `e` is the server refusing a stale fence (409 `stale_fence`).
pub fn stale_fence(e: &anyhow::Error) -> bool {
    e.downcast_ref::<axe_core::client::ClientError>()
        .is_some_and(|c| c.code == Some(409) && c.message.contains("stale_fence"))
}

/// The self-fence: kills every live bot run once the socket has heard
/// nothing for [`self_fence`], and every service under a lease fence (store
/// doc ST-2 B). Runs on its own thread, so a node loop blocked on an unreachable server still fences.
pub fn watch(push: Arc<Push>, stop: Arc<AtomicBool>) {
    let limit = self_fence();
    // A node told to stop may still wait for the server's answer to a
    // request: what it runs is fenced until its loop is done.
    while !push.ending(&stop) {
        std::thread::sleep(Duration::from_millis(500));
        let silent = push.silent();
        if silent < limit {
            continue;
        }
        fence_services(&push, silent);
        let pids: Vec<(i64, u32)> = push
            .pids
            .lock()
            .unwrap()
            .iter()
            .map(|(r, p)| (*r, *p))
            .collect();
        for (run, pid) in pids {
            if !push.fenced.lock().unwrap().insert(run) {
                continue;
            }
            axe_core::warn!(
                "axe node: bot run {run}: no word from the server for {}s; fencing it",
                silent.as_secs()
            );
            // Each run is its own process group (`agent_proc::command`).
            #[cfg(unix)]
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}

/// Kills the services under a lease fence, the server silent for `silent`.
fn fence_services(push: &Push, silent: Duration) {
    let pids: Vec<(String, u32)> = push
        .service_pids
        .lock()
        .unwrap()
        .iter()
        .map(|(k, p)| (k.clone(), *p))
        .collect();
    for (name, pid) in pids {
        if !push.services_fenced.lock().unwrap().insert(name.clone()) {
            continue;
        }
        axe_core::warn!(
            "axe node: service {name}: no word from the server for {}s; fencing it",
            silent.as_secs()
        );
        // Each service is its own process group (`process_group(0)`).
        #[cfg(unix)]
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fence_keys_follow_the_work_each_operation_names() {
        let b = json!({"task": 4, "run": 9});
        assert_eq!(fence_key("prepare", &b).as_deref(), Some("task:4"));
        assert_eq!(fence_key("finish", &b).as_deref(), Some("run:9"));
        assert_eq!(fence_key("run_token", &b).as_deref(), Some("run:9"));
        let bot = json!({"run": 9});
        assert_eq!(fence_key("run_token", &bot).as_deref(), Some("bot_run:9"));
        assert_eq!(fence_key("bot_finish", &bot).as_deref(), Some("bot_run:9"));
        assert_eq!(fence_key("task", &bot), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_node_told_to_stop_fences_what_it_runs_until_its_loop_is_done() {
        use std::os::unix::process::{CommandExt, ExitStatusExt};
        let mut sleeps = [(); 2].map(|_| {
            let mut c = std::process::Command::new("sleep");
            c.arg("60").process_group(0).spawn().unwrap()
        });
        // The loop waits for an answer, the server silent for too long.
        let p = Arc::new(Push::default());
        p.held.store(true, Ordering::SeqCst);
        *p.heard.lock().unwrap() = Instant::now() - self_fence();
        p.pids.lock().unwrap().insert(1, sleeps[0].id());
        let service = ("s".to_string(), sleeps[1].id());
        p.service_pids.lock().unwrap().extend([service]);
        let watching = {
            let p = Arc::clone(&p);
            std::thread::spawn(move || watch(p, Arc::new(AtomicBool::new(true))))
        };
        let end = Instant::now() + Duration::from_secs(20);
        let mut ended = [None; 2];
        while ended.contains(&None) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
            ended = sleeps.each_mut().map(|c| c.try_wait().unwrap());
        }
        for c in &mut sleeps {
            let _ = c.kill();
            let _ = c.wait();
        }
        assert_eq!(ended.map(|e| e.and_then(|s| s.signal())), [Some(9); 2]);
        p.close(Duration::ZERO);
        watching.join().unwrap();
    }

    /// Sends what is queued; how many frames.
    fn drain(p: &Push) -> usize {
        let mut n = 0;
        while p.next_out().is_some() {
            p.pop_out();
            n += 1;
        }
        n
    }

    #[test]
    fn nothing_meant_for_an_old_link_goes_out_on_a_new_one() {
        let p = Push::default();
        let link = p.link();
        assert!(p.send_on(link, json!({"kind": "service_status"})));
        *p.services.lock().unwrap() = Some(Declared {
            seq: 1,
            services: Vec::new(),
        });
        p.reconnected();
        assert_eq!(drain(&p), 0);
        assert!(p.services.lock().unwrap().is_none());
        assert!(!p.send_on(link, json!({"kind": "service_status"})));
        assert_eq!(drain(&p), 0);
    }

    #[test]
    fn telemetry_is_sent_only_on_a_change() {
        let p = Push::default();
        p.telemetry(json!({"tasks_free": 1}));
        p.telemetry(json!({"tasks_free": 1}));
        assert_eq!(drain(&p), 1);
        p.telemetry(json!({"tasks_free": 0}));
        assert_eq!(drain(&p), 1);
        p.reconnected();
        p.telemetry(json!({"tasks_free": 0}));
        assert_eq!(drain(&p), 1);
    }

    #[test]
    fn reattach_lists_only_fenced_runs() {
        let fences = BTreeMap::from([("run:3".to_string(), 7), ("bot_run:5".to_string(), 8)]);
        let f = reattach_frame(&fences, &[3, 4], &[5, 6]);
        assert_eq!(
            f["runs"],
            json!([{"kind":"task","run":3,"fence":7},{"kind":"bot","run":5,"fence":8}])
        );
        assert_eq!(
            f["open_tasks"],
            json!([3, 4]),
            "every open task run, one without a fence too"
        );
    }

    #[test]
    fn the_periodic_report_lists_open_task_runs_only() {
        let fences = BTreeMap::from([("run:3".to_string(), 7)]);
        let f = open_runs_frame(reattach_frame(&fences, &[3, 4], &[5]));
        assert_eq!(
            f,
            json!({"kind": "reattach_runs", "runs": [], "open_tasks": [3, 4]})
        );
    }
}
