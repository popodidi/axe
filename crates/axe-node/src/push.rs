//! The node's side of server-pushed dispatch (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §3-§5, Phase 1).
//!
//! The control socket (`node_link.rs`) hands `dispatch_task` and
//! `dispatch_bot` frames to the node loop through [`Push::inbox`]; the loop
//! claims each with its fence and answers it (`ack` as status `accepted`,
//! else a `nack` status) through [`Push::outbox`], which the socket sends,
//! together with `node_telemetry` on a change of room and `reattach_runs`
//! after a reconnect (and its open task runs every [`OPEN_RUNS_EVERY`]). `cancel_run` frames for bot runs land in
//! [`Push::cancels`].
//!
//! The self-fence ([`watch`]): when the socket has heard nothing from the
//! server for [`SELF_FENCE`] (a monotonic clock, store doc OD-5 option A),
//! the node kills its live bot runs before the server's lease on them
//! lapses ([`axe_core::lease::RUN_TTL`]) and the server hands their wakes
//! to the next dispatch. Task runs keep running: their leases never lapse.
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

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

/// What the control socket and the node loop share for pushed dispatch.
pub struct Push {
    /// The server pushes work to this node (its register reply said so):
    /// the node loop stops pulling.
    pub on: AtomicBool,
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
    /// When the server last answered a services sync.
    pub services_synced: Mutex<Instant>,
    /// Live services under a lease fence: name -> process group. The node
    /// loop refreshes it each tick.
    pub service_pids: Mutex<HashMap<String, u32>>,
    /// Services the self-fence killed since the last sync; the loop then
    /// forgets them until the server declares them again.
    pub services_fenced: Mutex<HashSet<String>>,
    /// The telemetry last queued, so only changes are sent.
    sent: Mutex<Option<Value>>,
    /// The socket connection: one more on each reconnect.
    pub link: std::sync::atomic::AtomicU64,
}

impl Default for Push {
    fn default() -> Push {
        Push {
            on: AtomicBool::new(false),
            inbox: Mutex::default(),
            outbox: Mutex::default(),
            cancels: Mutex::default(),
            heard: Mutex::new(Instant::now()),
            pids: Mutex::default(),
            fenced: Mutex::default(),
            services_synced: Mutex::new(Instant::now()),
            service_pids: Mutex::default(),
            services_fenced: Mutex::default(),
            sent: Mutex::default(),
            link: std::sync::atomic::AtomicU64::new(0),
        }
    }
}

impl Push {
    pub fn on(&self) -> bool {
        self.on.load(Ordering::SeqCst)
    }

    /// The server answered or asked something: it is there.
    pub fn heard(&self) {
        *self.heard.lock().unwrap() = Instant::now();
    }

    /// Queues `frame` for the socket.
    pub fn send(&self, frame: Value) {
        self.outbox.lock().unwrap().push(frame);
    }

    /// Answers dispatch `d` with `status` (`accepted`, or why not) and the
    /// node's room; dropped when the socket reconnected since `d` came (its
    /// offer lapses on the server).
    pub fn answer(&self, d: &Dispatch, status: &str, telemetry: Value) {
        if d.link != self.link.load(Ordering::SeqCst) {
            return;
        }
        *self.sent.lock().unwrap() = Some(telemetry.clone());
        self.send(json!({"rid": d.rid, "status": status, "telemetry": telemetry}));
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
        self.link.fetch_add(1, Ordering::SeqCst);
        self.inbox.lock().unwrap().clear();
        self.outbox.lock().unwrap().clear();
        *self.sent.lock().unwrap() = None;
    }

    /// Takes the frames to send.
    pub fn take_outbox(&self) -> Vec<Value> {
        std::mem::take(&mut *self.outbox.lock().unwrap())
    }
}

/// The `reattach_runs` frame for the open runs of a journal: each pushed
/// run (one with a fence) and its fence, and every open task run, pushed or
/// pulled (`open_tasks`): the server ends this node's others (`remote::end_unreported_runs`).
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

/// The self-fence: while the server pushes to this node, kills every live
/// bot run once the socket has heard nothing for [`self_fence`]; in any
/// mode, kills every service under a lease fence once no services sync has
/// been answered for as long (store doc ST-2 B). Runs on its own thread, so
/// a node loop blocked on an unreachable server still fences.
pub fn watch(push: Arc<Push>, stop: Arc<AtomicBool>) {
    let limit = self_fence();
    while !stop.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(500));
        fence_services(&push, limit);
        if !push.on() {
            continue;
        }
        let silent = push.heard.lock().unwrap().elapsed();
        if silent < limit {
            continue;
        }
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

/// Kills the fenced services once no services sync was answered for `limit`.
fn fence_services(push: &Push, limit: Duration) {
    let silent = push.services_synced.lock().unwrap().elapsed();
    if silent < limit {
        return;
    }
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
            "axe node: service {name}: no services sync for {}s; fencing it",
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
        assert_eq!(fence_key("ready", &bot), None);
    }

    #[test]
    fn telemetry_is_sent_only_on_a_change() {
        let p = Push::default();
        p.telemetry(json!({"tasks_free": 1}));
        p.telemetry(json!({"tasks_free": 1}));
        assert_eq!(p.take_outbox().len(), 1);
        p.telemetry(json!({"tasks_free": 0}));
        assert_eq!(p.take_outbox().len(), 1);
        p.reconnected();
        p.telemetry(json!({"tasks_free": 0}));
        assert_eq!(p.take_outbox().len(), 1);
    }

    #[test]
    fn reattach_lists_only_pushed_runs() {
        let fences = BTreeMap::from([("run:3".to_string(), 7), ("bot_run:5".to_string(), 8)]);
        let f = reattach_frame(&fences, &[3, 4], &[5, 6]);
        assert_eq!(
            f["runs"],
            json!([{"kind":"task","run":3,"fence":7},{"kind":"bot","run":5,"fence":8}])
        );
        assert_eq!(
            f["open_tasks"],
            json!([3, 4]),
            "every open task run, pulled too"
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
