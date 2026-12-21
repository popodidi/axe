//! Model-based test of work leases and fencing for pushed dispatch (store
//! doc harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §4, Phase
//! 1): random interleavings of offers to two nodes, acks and nacks, pushed
//! claims at the current or a stale fence, pulled claims, fenced run
//! operations, finishes, wakes, renewals, reattaches and sweeps across a
//! moving clock run against the real SQLite implementation (`lease.rs`, the
//! node operations of `remote.rs`) beside a reference model of the leases.
//! Every step checks:
//!
//! - the leases in the database are the model's: one per unit of work (I1,
//!   I2), each with the node, fence and state the model predicts;
//! - every fence issued is larger than every fence before it (I3);
//! - an operation naming a stale fence is refused with `stale_fence` and
//!   changes nothing; one naming the current fence goes through (I3);
//! - work a node holds live (a task claim, a bot run) is never leased to
//!   the other node, and a pulled claim never takes leased work (I4);
//! - a sweep drops offers and acknowledged leases past their expiry, keeps
//!   a task lease whose claim or open run lives whatever the clock (an
//!   agent moves its task on before its process exits), and fences a bot
//!   run past its lease only once the reattach grace is over: the run ends
//!   `fenced` and its wakes return to the queue.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 500).
use std::collections::BTreeMap;

use axe_core::db::{self, Actor, NewTask};
use axe_core::lease::{self, Attached};
use axe_core::{bot, remote};
use proptest::prelude::*;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

const NODES: [&str; 2] = ["na", "nb"];
const BOT: &str = "bb";
/// Units of work: tasks 0 and 1, and the bot's background context.
const ITEMS: usize = 3;
const BOT_ITEM: usize = 2;

#[derive(Debug, Clone)]
enum Action {
    Offer {
        node: usize,
        item: usize,
    },
    Ack {
        item: usize,
    },
    Nack {
        item: usize,
    },
    /// A pushed claim at the current fence (`stale` false) or a stale one.
    Claim {
        node: usize,
        item: usize,
        stale: bool,
    },
    /// A pulled claim (no fence).
    Pull {
        node: usize,
        item: usize,
    },
    /// A task's `prepare`, at the current or a stale fence.
    Prepare {
        item: usize,
        stale: bool,
    },
    /// A run's activity at the current or a stale fence.
    Activity {
        item: usize,
        stale: bool,
    },
    Finish {
        item: usize,
    },
    /// The agent of a task's open run moves the task on (`axe task wait`):
    /// the claim ends while the process still runs.
    MoveOn {
        item: usize,
    },
    Wake,
    Renew {
        node: usize,
    },
    Reattach {
        node: usize,
        stale: bool,
    },
    Advance(i64),
    Sweep {
        expire_runs: bool,
    },
}

fn action() -> impl Strategy<Value = Action> {
    let node = 0..NODES.len();
    let item = 0..ITEMS;
    prop_oneof![
        4 => (node.clone(), item.clone()).prop_map(|(node, item)| Action::Offer { node, item }),
        2 => item.clone().prop_map(|item| Action::Ack { item }),
        1 => item.clone().prop_map(|item| Action::Nack { item }),
        4 => (node.clone(), item.clone(), any::<bool>())
            .prop_map(|(node, item, stale)| Action::Claim { node, item, stale }),
        1 => (node.clone(), item.clone()).prop_map(|(node, item)| Action::Pull { node, item }),
        2 => (0..2usize, any::<bool>()).prop_map(|(item, stale)| Action::Prepare { item, stale }),
        2 => (item.clone(), any::<bool>()).prop_map(|(item, stale)| Action::Activity { item, stale }),
        2 => item.clone().prop_map(|item| Action::Finish { item }),
        2 => (0..2usize).prop_map(|item| Action::MoveOn { item }),
        2 => Just(Action::Wake),
        1 => node.clone().prop_map(|node| Action::Renew { node }),
        1 => (node.clone(), any::<bool>()).prop_map(|(node, stale)| Action::Reattach { node, stale }),
        3 => (1..40i64).prop_map(Action::Advance),
        3 => any::<bool>().prop_map(|expire_runs| Action::Sweep { expire_runs }),
    ]
}

/// A lease as the model holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Held {
    node: String,
    fence: i64,
    state: String,
}

/// Work a node holds live: a claimed task (maybe with a prepared run) or a
/// bot run, and whether it came by push (at a fence).
#[derive(Debug, Clone)]
struct Live {
    node: String,
    claim: String,
    run: Option<i64>,
    pushed: bool,
    /// A task still claimed (in progress); false once its agent moved it on.
    claimed: bool,
}

struct Rig {
    conn: Connection,
    gens: BTreeMap<String, String>,
    tasks: [i64; 2],
    ctx: i64,
    now: i64,
    leases: BTreeMap<usize, Held>,
    live: BTreeMap<usize, Live>,
    max_fence: i64,
    seq: u64,
    /// Wall-clock time spent before each node operation (zero but in the
    /// regression test that puts a second boundary inside an operation).
    gap: std::time::Duration,
    _dir: tempfile::TempDir,
}

fn ok(v: Result<Value, anyhow::Error>) -> Value {
    v.unwrap_or_else(|e| panic!("operation failed: {e:#}"))
}

fn is_stale(e: &anyhow::Error) -> bool {
    e.downcast_ref::<lease::StaleFence>().is_some()
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("l.db")).unwrap();
        let who = Actor::new("human");
        for name in ["own", BOT] {
            let nb: bot::NewBot = serde_json::from_value(json!({ "name": name })).unwrap();
            bot::create(&mut conn, &who, &nb, remote::epoch()).unwrap();
        }
        let mut gens = BTreeMap::new();
        for n in NODES {
            let r = remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
            gens.insert(n.to_string(), r["generation"].as_str().unwrap().to_string());
        }
        let mut tasks = [0; 2];
        for t in &mut tasks {
            *t = db::add_task(
                &mut conn,
                &Actor::new("bot:own"),
                &NewTask {
                    agent: None,
                    title: "lease task",
                    detail: "",
                    state: "pending",
                },
            )
            .unwrap();
        }
        let ctx = lease::context_id(&conn, BOT, "background")
            .unwrap()
            .unwrap();
        Rig {
            conn,
            gens,
            tasks,
            ctx,
            now: remote::epoch(),
            leases: BTreeMap::new(),
            live: BTreeMap::new(),
            max_fence: 0,
            seq: 0,
            gap: std::time::Duration::ZERO,
            _dir: dir,
        }
    }

    fn kind(item: usize) -> &'static str {
        match item {
            BOT_ITEM => lease::BOT,
            _ => lease::TASK,
        }
    }

    fn work(&self, item: usize) -> String {
        match item {
            BOT_ITEM => self.ctx.to_string(),
            t => self.tasks[t].to_string(),
        }
    }

    fn op(&mut self, node: &str, op: &str, body: Value) -> Result<Value, anyhow::Error> {
        self.seq += 1;
        std::thread::sleep(self.gap);
        remote::operation(
            &self.conn,
            &json!({"dispatcher": node, "generation": self.gens[node],
                "operation_id": format!("op-{}", self.seq), "op": op, "body": body}),
        )
    }

    /// Whether `item` could be claimed now (the task or bot primitives').
    fn ready(&self, item: usize) -> bool {
        match item {
            BOT_ITEM => !bot::ready_contexts_ms(&self.conn, BOT, remote::epoch_ms())
                .unwrap()
                .is_empty(),
            // A named claim takes any pending awake task, not only an
            // owner's head (`db::claim_in`).
            t => self
                .conn
                .query_row(
                    "SELECT state='pending' AND (not_before IS NULL
                       OR julianday(not_before) <= julianday('now')) FROM tasks WHERE id=?1",
                    [self.tasks[t]],
                    |r| r.get(0),
                )
                .unwrap(),
        }
    }

    /// The wake time of `item` if it is a pending task asleep now: the wall
    /// clock may pass it before the claim that follows reads the clock.
    fn wake(&self, item: usize) -> Option<String> {
        match item {
            BOT_ITEM => None,
            t => self
                .conn
                .query_row(
                    "SELECT not_before FROM tasks WHERE id=?1 AND state='pending'
                       AND julianday(not_before) > julianday('now')",
                    [self.tasks[t]],
                    |r| r.get(0),
                )
                .optional()
                .unwrap(),
        }
    }

    /// Whether a claim between the readiness read (`ready`, `wake`) and now
    /// may have found `item` ready: it was, or its wake time has passed.
    fn ready_by_now(&self, ready: bool, wake: &Option<String>) -> bool {
        ready
            || wake.as_ref().is_some_and(|w| {
                self.conn
                    .query_row("SELECT julianday(?1) <= julianday('now')", [w], |r| {
                        r.get(0)
                    })
                    .unwrap()
            })
    }

    fn fence(&self, item: usize, stale: bool) -> i64 {
        let cur = self.leases.get(&item).map_or(0, |l| l.fence);
        match stale {
            true => cur - 1,
            false => cur,
        }
    }

    fn apply(&mut self, a: &Action) {
        self.now = self.now.max(remote::epoch());
        match a.clone() {
            Action::Offer { node, item } => {
                // The scheduler offers only ready work (`lease::ready`).
                if !self.ready(item) {
                    return;
                }
                let n = NODES[node];
                let got = lease::offer(
                    &self.conn,
                    Rig::kind(item),
                    &self.work(item),
                    n,
                    &self.gens[n],
                    self.now,
                    lease::DISPATCH_TTL,
                )
                .unwrap();
                match self.leases.get(&item) {
                    Some(_) => assert_eq!(got, None, "offered leased work {item}"),
                    None => {
                        let f = got.expect("an unleased offer must take a lease");
                        assert!(f > self.max_fence, "fence {f} not above {}", self.max_fence);
                        self.max_fence = f;
                        self.leases.insert(
                            item,
                            Held {
                                node: n.into(),
                                fence: f,
                                state: "dispatching".into(),
                            },
                        );
                    }
                }
            }
            Action::Ack { item } => {
                let f = self.fence(item, false);
                let acked = lease::ack(
                    &self.conn,
                    Rig::kind(item),
                    &self.work(item),
                    f,
                    self.now,
                    lease::RUN_TTL,
                )
                .unwrap();
                let want = self
                    .leases
                    .get(&item)
                    .is_some_and(|l| l.state == "dispatching");
                assert_eq!(acked, want);
                if let Some(l) = self.leases.get_mut(&item) {
                    l.state = "running".into();
                }
            }
            Action::Nack { item } => {
                let f = self.fence(item, false);
                let gone = lease::nack(&self.conn, Rig::kind(item), &self.work(item), f).unwrap();
                let want = self
                    .leases
                    .get(&item)
                    .is_some_and(|l| l.state == "dispatching");
                assert_eq!(gone, want);
                if want {
                    self.leases.remove(&item);
                }
            }
            Action::Claim { node, item, stale } => {
                // A node does not claim work its own run still holds.
                if self.live.get(&item).is_some_and(|l| !l.claimed) {
                    return;
                }
                let n = NODES[node];
                let f = self.fence(item, stale);
                let matches = self
                    .leases
                    .get(&item)
                    .is_some_and(|l| l.node == n && l.fence == f);
                let (ready, wake) = (self.ready(item), self.wake(item));
                let claim = format!("c{}", self.seq);
                let got = match item {
                    BOT_ITEM => ok(self.op(
                        n,
                        "bot_claim",
                        json!({"bot": BOT, "context": "background", "claim": claim,
                            "agent": "x", "fence": f}),
                    )),
                    t => ok(self.op(
                        n,
                        "claim",
                        json!({"task": self.tasks[t], "claim": claim, "fence": f}),
                    )),
                };
                let claimed = match item {
                    BOT_ITEM => got["run"].as_i64(),
                    _ => got.get("Claimed").map(|_| 0),
                };
                // The claim reads the clock after the model: a task whose
                // wake time passes in between may go either way.
                let late = self.ready_by_now(ready, &wake);
                assert!(
                    [matches && ready, matches && late].contains(&claimed.is_some()),
                    "claim of {item} at {f} by {n}: lease {:?}, ready {ready} (by now {late}): {got}",
                    self.leases.get(&item)
                );
                match claimed {
                    Some(run) => {
                        self.leases.get_mut(&item).unwrap().state = "running".into();
                        if item == BOT_ITEM {
                            assert_eq!(got["fence"], json!(f), "claimed run carries its fence");
                        }
                        self.live.insert(
                            item,
                            Live {
                                node: n.into(),
                                claim,
                                run: (item == BOT_ITEM).then_some(run),
                                pushed: true,
                                claimed: true,
                            },
                        );
                    }
                    // The lease was this node's but the work was not ready:
                    // the claim gives it back, unless this node's claim or
                    // open run still backs it (a repeated claim).
                    None if matches => {
                        let backed = item != BOT_ITEM
                            && self
                                .live
                                .get(&item)
                                .is_some_and(|l| l.node == n && (l.claimed || l.run.is_some()));
                        match backed {
                            true => self.leases.get_mut(&item).unwrap().state = "running".into(),
                            false => {
                                self.leases.remove(&item);
                            }
                        }
                    }
                    None => {}
                }
            }
            Action::Pull { node, item } => {
                if self.live.get(&item).is_some_and(|l| !l.claimed) {
                    return;
                }
                let n = NODES[node];
                let claim = format!("p{}", self.seq);
                let elsewhere = self.leases.get(&item).is_some_and(|l| l.node != n);
                let (ready, wake) = (self.ready(item), self.wake(item));
                let got = match item {
                    BOT_ITEM => ok(self.op(
                        n,
                        "bot_claim",
                        json!({"bot": BOT, "claim": claim, "agent": "x"}),
                    )),
                    t => ok(self.op(n, "claim", json!({"task": self.tasks[t], "claim": claim}))),
                };
                let claimed = match item {
                    BOT_ITEM => got["run"].as_i64(),
                    _ => got.get("Claimed").map(|_| 0),
                };
                let late = self.ready_by_now(ready, &wake);
                assert!(
                    [ready && !elsewhere, late && !elsewhere].contains(&claimed.is_some()),
                    "pull of {item} by {n}: lease {:?}, ready {ready} (by now {late}): {got}",
                    self.leases.get(&item)
                );
                if let Some(run) = claimed {
                    self.live.insert(
                        item,
                        Live {
                            node: n.into(),
                            claim,
                            run: (item == BOT_ITEM).then_some(run),
                            pushed: false,
                            claimed: true,
                        },
                    );
                }
            }
            Action::Prepare { item, stale } => {
                let Some(l) = self.live.get(&item).cloned() else {
                    return;
                };
                if l.run.is_some() || !l.pushed || !l.claimed {
                    return;
                }
                let f = self.fence(item, stale);
                let fine = self
                    .leases
                    .get(&item)
                    .is_some_and(|h| h.node == l.node && h.fence == f);
                let r = self.op(
                    &l.node,
                    "prepare",
                    json!({"task": self.tasks[item], "claim": l.claim, "agent": "x",
                        "mode": "fresh", "log": "/unused", "event": {}, "fence": f}),
                );
                match (fine, r) {
                    (true, Ok(run)) => self.live.get_mut(&item).unwrap().run = run.as_i64(),
                    (false, Err(e)) => assert!(is_stale(&e), "{e:#}"),
                    (want, got) => panic!("prepare at {f} (current {want}): {got:?}"),
                }
            }
            Action::Activity { item, stale } => {
                let Some(l) = self.live.get(&item).cloned() else {
                    return;
                };
                let (Some(run), true) = (l.run, l.pushed) else {
                    return;
                };
                let f = self.fence(item, stale);
                let fine = self
                    .leases
                    .get(&item)
                    .is_some_and(|h| h.node == l.node && h.fence == f);
                let op = if item == BOT_ITEM {
                    "bot_activity"
                } else {
                    "activity"
                };
                let r = self.op(
                    &l.node,
                    op,
                    json!({"run": run, "activity": "x", "fence": f}),
                );
                match (fine, r) {
                    (true, Ok(_)) => {}
                    (false, Err(e)) => assert!(is_stale(&e), "{e:#}"),
                    (want, got) => panic!("{op} at {f} (current {want}): {got:?}"),
                }
            }
            Action::Finish { item } => {
                let Some(l) = self.live.get(&item).cloned() else {
                    return;
                };
                let f = l.pushed.then(|| self.fence(item, false));
                let fine = !l.pushed
                    || self
                        .leases
                        .get(&item)
                        .is_some_and(|h| h.node == l.node && Some(h.fence) == f);
                let mut body = match (item, l.run) {
                    (BOT_ITEM, Some(run)) => {
                        json!({"run": run, "code": 0, "reason": "exit"})
                    }
                    (_, Some(run)) => json!({"run": run, "code": 0, "resumed": false,
                        "note": "session exited", "event": {}}),
                    (t, None) => json!({"task": self.tasks[t], "claim": l.claim, "wait": 1,
                        "note": "released"}),
                };
                if let Some(f) = f {
                    body["fence"] = json!(f);
                }
                let op = match (item, l.run) {
                    (BOT_ITEM, _) => "bot_finish",
                    (_, Some(_)) => "finish",
                    _ => "release",
                };
                let r = self.op(&l.node, op, body);
                match (fine, r) {
                    (true, Ok(_)) => {
                        self.live.remove(&item);
                        // The lease goes with the work's end (`settle_*`).
                        if self.leases.get(&item).is_some_and(|h| h.state == "running") {
                            self.leases.remove(&item);
                        }
                    }
                    (false, Err(e)) => assert!(is_stale(&e), "{e:#}"),
                    (want, got) => panic!("{op} (current {want}): {got:?}"),
                }
            }
            Action::MoveOn { item } => {
                let Some(l) = self.live.get(&item).cloned() else {
                    return;
                };
                if l.run.is_none() || !l.claimed {
                    return;
                }
                let changes = db::Changes {
                    state: Some("pending".into()),
                    note: Some("waiting".into()),
                    ..Default::default()
                };
                let tx = self.conn.unchecked_transaction().unwrap();
                db::apply_changes(&tx, &Actor::new("agent"), self.tasks[item], &changes, None)
                    .unwrap();
                tx.commit().unwrap();
                self.live.get_mut(&item).unwrap().claimed = false;
            }
            Action::Wake => {
                let now = remote::epoch();
                bot::add_wake(
                    &mut self.conn,
                    &Actor::new("human"),
                    BOT,
                    now,
                    "w",
                    None,
                    now,
                )
                .unwrap();
            }
            Action::Renew { node } => {
                lease::renew(&self.conn, NODES[node], self.now, lease::RUN_TTL).unwrap();
            }
            Action::Reattach { node, stale } => {
                let n = NODES[node];
                let mut runs = Vec::new();
                let mut want = Vec::new();
                for (item, l) in &self.live {
                    let (Some(run), true) = (l.run, l.pushed && l.node == n) else {
                        continue;
                    };
                    let f = self.fence(*item, stale);
                    let a = Attached {
                        kind: if *item == BOT_ITEM { "bot" } else { "task" }.into(),
                        run,
                        fence: f,
                    };
                    let current = self
                        .leases
                        .get(item)
                        .is_some_and(|h| h.node == n && h.fence == f);
                    if !current {
                        want.push(a.clone());
                    }
                    runs.push(a);
                }
                let got = lease::reattach(&self.conn, n, &runs, self.now, lease::RUN_TTL).unwrap();
                assert_eq!(got, want, "stale runs of {n}");
            }
            Action::Advance(s) => self.now += s,
            Action::Sweep { expire_runs } => self.sweep(expire_runs),
        }
    }

    /// Applies a sweep at the model's clock and checks what it dropped and
    /// fenced against the model's prediction (expiries from the database).
    fn sweep(&mut self, expire_runs: bool) {
        let rows: BTreeMap<String, lease::Lease> = lease::list(&self.conn)
            .unwrap()
            .into_iter()
            .map(|l| (format!("{}:{}", l.kind, l.work), l))
            .collect();
        let mut gone = Vec::new();
        let mut fenced = Vec::new();
        for (item, h) in &self.leases {
            let row = &rows[&format!("{}:{}", Rig::kind(*item), self.work(*item))];
            if row.expires_at > self.now {
                continue;
            }
            // A claim or open run (task) or live run (bot) of the lease's
            // node backs it.
            let backed = self
                .live
                .get(item)
                .is_some_and(|l| l.node == h.node && (l.claimed || l.run.is_some()));
            if h.state == "dispatching" || !backed {
                gone.push(*item);
            } else if *item == BOT_ITEM && expire_runs {
                gone.push(*item);
                fenced.push(self.live[item].run.unwrap());
            }
        }
        let got = lease::sweep(&self.conn, self.now, expire_runs).unwrap();
        let got: Vec<i64> = got.iter().map(|f| f.run).collect();
        assert_eq!(got, fenced, "fenced runs");
        for item in gone {
            self.leases.remove(&item);
        }
        for run in fenced {
            let reason: String = self
                .conn
                .query_row("SELECT stop_reason FROM bot_runs WHERE id=?1", [run], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(reason, "fenced");
            let out: i64 = self
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM bot_wakes WHERE run_id=?1",
                    [run],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(out, 0, "a fenced run's wakes go back to the queue");
            self.live.remove(&BOT_ITEM);
        }
    }

    /// The invariants, after every step.
    fn check(&self) {
        let got: BTreeMap<String, Held> = lease::list(&self.conn)
            .unwrap()
            .into_iter()
            .map(|l| {
                (
                    format!("{}:{}", l.kind, l.work),
                    Held {
                        node: l.node,
                        fence: l.fence,
                        state: l.state,
                    },
                )
            })
            .collect();
        let want: BTreeMap<String, Held> = self
            .leases
            .iter()
            .map(|(i, h)| (format!("{}:{}", Rig::kind(*i), self.work(*i)), h.clone()))
            .collect();
        assert_eq!(got, want, "leases");
        for (item, l) in &self.live {
            if let Some(h) = self.leases.get(item) {
                assert!(
                    h.node == l.node,
                    "work {item} live on {} but leased to {}",
                    l.node,
                    h.node
                );
            }
        }
    }
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(500)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn leases_keep_single_run_exclusivity(actions in proptest::collection::vec(action(), 1..50)) {
        let mut rig = Rig::new();
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}

/// A server restart within the reattach grace fences nothing; past it a
/// silent node's bot run is fenced, and a task run under a live claim never
/// is (store doc §4.2 "Server restart", OD-5).
#[test]
fn restart_grace_and_task_leases_never_fail_over() {
    let mut rig = Rig::new();
    for a in [
        Action::Offer {
            node: 0,
            item: BOT_ITEM,
        },
        Action::Claim {
            node: 0,
            item: BOT_ITEM,
            stale: false,
        },
        Action::Offer { node: 0, item: 0 },
        Action::Claim {
            node: 0,
            item: 0,
            stale: false,
        },
        Action::Prepare {
            item: 0,
            stale: false,
        },
        Action::Advance(3600),
        Action::Sweep { expire_runs: false },
    ] {
        rig.apply(&a);
        rig.check();
    }
    assert_eq!(rig.leases.len(), 2, "nothing expires within the grace");
    let old = rig.fence(BOT_ITEM, false);
    rig.apply(&Action::Sweep { expire_runs: true });
    rig.check();
    assert!(
        !rig.leases.contains_key(&BOT_ITEM),
        "the silent bot run is fenced"
    );
    assert!(
        rig.leases.contains_key(&0),
        "the task's claim keeps its lease"
    );
    // The other node gets the redelivered wake at a higher fence; the old
    // node's late finish is refused.
    rig.apply(&Action::Offer {
        node: 1,
        item: BOT_ITEM,
    });
    assert!(rig.leases[&BOT_ITEM].fence > old);
    rig.apply(&Action::Claim {
        node: 1,
        item: BOT_ITEM,
        stale: false,
    });
    rig.check();
    assert_eq!(rig.live[&BOT_ITEM].node, "nb");
}

/// The shrunk sequence of a CI failure. A release puts the
/// task to sleep until a wall-clock second; the failing run crossed that
/// second between the model's readiness read and the node's pulled claim,
/// so the claim took the task the model had called asleep. Replayed with
/// the boundary forced inside the second pull.
#[test]
fn pull_across_a_task_wake_boundary() {
    let actions = [
        Action::Offer { node: 0, item: 0 },
        Action::Activity {
            item: 1,
            stale: true,
        },
        Action::Prepare {
            item: 0,
            stale: true,
        },
        Action::Claim {
            node: 1,
            item: 2,
            stale: false,
        },
        Action::Claim {
            node: 0,
            item: 2,
            stale: true,
        },
        Action::Offer { node: 0, item: 0 },
        Action::Ack { item: 1 },
        Action::Nack { item: 2 },
        Action::Finish { item: 0 },
        Action::Pull { node: 0, item: 0 },
        Action::Advance(28),
        Action::Sweep { expire_runs: true },
        Action::Advance(8),
        Action::Advance(20),
        Action::Advance(10),
        Action::Finish { item: 0 },
        Action::MoveOn { item: 1 },
        Action::Claim {
            node: 1,
            item: 1,
            stale: false,
        },
        Action::Sweep { expire_runs: false },
        Action::Finish { item: 2 },
        Action::Pull { node: 0, item: 0 },
        Action::Reattach {
            node: 0,
            stale: true,
        },
        Action::Finish { item: 0 },
        Action::Nack { item: 0 },
        Action::Prepare {
            item: 0,
            stale: true,
        },
        Action::Finish { item: 2 },
        Action::MoveOn { item: 1 },
        Action::Claim {
            node: 1,
            item: 1,
            stale: true,
        },
        Action::Advance(31),
        Action::Offer { node: 0, item: 1 },
        Action::Pull { node: 1, item: 2 },
        Action::Offer { node: 0, item: 1 },
        Action::Nack { item: 1 },
        Action::Ack { item: 1 },
        Action::Activity {
            item: 0,
            stale: true,
        },
        Action::Reattach {
            node: 1,
            stale: false,
        },
        Action::Wake,
        Action::Offer { node: 1, item: 2 },
        Action::Advance(13),
        Action::Offer { node: 1, item: 1 },
        Action::Reattach {
            node: 0,
            stale: false,
        },
    ];
    // The second pull of task 0, after its release.
    const AT: usize = 20;
    let mut rig = Rig::new();
    rig.check();
    for (i, a) in actions.iter().enumerate() {
        if i == AT {
            assert!(matches!(a, Action::Pull { node: 0, item: 0 }));
            // Put the task's wake one to two seconds out, then start the
            // pull just before it so the claim lands just after.
            let (wake, ms): (String, f64) = rig
                .conn
                .query_row(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+2 seconds'),
                       (julianday(strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '+2 seconds'))
                        - julianday('now')) * 86400000.0",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            rig.conn
                .execute(
                    "UPDATE tasks SET not_before=?1 WHERE id=?2 AND state='pending'",
                    rusqlite::params![wake, rig.tasks[0]],
                )
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(ms as u64 - 50));
            rig.gap = std::time::Duration::from_millis(100);
        }
        rig.apply(a);
        rig.check();
        if i == AT {
            assert!(rig.live.contains_key(&0), "the pull woke the task");
        }
        rig.gap = std::time::Duration::ZERO;
    }
}
