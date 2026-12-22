//! Model-based test of services pushed over the node link: random
//! interleavings of two nodes' links (up, down, frames still on their way
//! in both directions), the owner moving and turning services on and off,
//! slow stops, lease sweeps and a moving clock run against the real
//! implementation (`service::Pushed`, `service::sync`, `lease::renew`)
//! beside a model of the server's scheduler and of each node's loop.
//!
//! Every step checks:
//!
//! - no service ever runs on two nodes at once, with any push or report
//!   lost, late or crossed, and through a partition past the self-fence and
//!   past the lease;
//! - a node runs a service only under the service's live lease, at its
//!   fence.
//!
//! And once the links are up and the frames read, every enabled service
//! runs on its node and nothing else runs: a change made while a link was
//! down is not lost.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 300).
use std::collections::{BTreeMap, VecDeque};

use axe_core::db::{self, Actor};
use axe_core::lease::{self, SERVICE};
use axe_core::node_bind::{self, Scope};
use axe_core::service::{self, Declare, NewService, Pushed, Report, Service, Status};
use axe_core::{bot, remote};
use proptest::prelude::*;
use rusqlite::Connection;
use serde_json::json;

const NODES: [&str; 2] = ["na", "nb"];
const BOT: &str = "bb";
const SERVICES: [&str; 2] = ["s0", "s1"];
/// `push::SELF_FENCE`, `lease::RUN_TTL` and how long a frame may be on its
/// way before the server ends the link (`node_link::IDLE`).
const SELF_FENCE: i64 = 45;
const TTL: i64 = 60;
const LATE: i64 = 10;

#[derive(Debug, Clone)]
enum Action {
    /// Node `n` dials (again): what was on its way is lost.
    Connect(usize),
    /// Its link ends.
    Drop(usize),
    /// The server's pass for node `n`: sync what it last said, push.
    Pass(usize),
    /// The server sends node `n` a heartbeat, renewing its leases.
    Beat(usize),
    /// Node `n` reads one frame, applies and answers it.
    Read(usize),
    /// The server reads one report of node `n`.
    Hear(usize),
    /// Node `n`'s stopping processes end.
    Stopped(usize),
    Move {
        svc: usize,
        to: usize,
    },
    Toggle(usize),
    Advance(i64),
    Sweep,
}

fn action() -> impl Strategy<Value = Action> {
    let node = 0..NODES.len();
    let svc = 0..SERVICES.len();
    prop_oneof![
        2 => node.clone().prop_map(Action::Connect),
        1 => node.clone().prop_map(Action::Drop),
        5 => node.clone().prop_map(Action::Pass),
        3 => node.clone().prop_map(Action::Beat),
        6 => node.clone().prop_map(Action::Read),
        6 => node.clone().prop_map(Action::Hear),
        3 => node.clone().prop_map(Action::Stopped),
        3 => (svc.clone(), node).prop_map(|(svc, to)| Action::Move { svc, to }),
        2 => svc.prop_map(Action::Toggle),
        3 => (1..30i64).prop_map(Action::Advance),
        2 => Just(Action::Sweep),
    ]
}

/// A frame to the node: sent when, and the declarations it carries (a
/// heartbeat: none).
struct Down {
    at: i64,
    push: Option<(u64, Vec<Service>)>,
}

/// A live link: the server's state and the frames on their way.
#[derive(Default)]
struct Link {
    pushed: Pushed,
    down: VecDeque<Down>,
    up: VecDeque<Report>,
}

#[derive(Clone, PartialEq)]
struct Proc {
    fence: Option<i64>,
    stopping: bool,
}

#[derive(Default)]
struct Node {
    procs: BTreeMap<String, Proc>,
    seq: u64,
    told: Option<Report>,
    heard: i64,
}

struct Rig {
    conn: Connection,
    gens: Vec<String>,
    now: i64,
    links: [Option<Link>; 2],
    nodes: [Node; 2],
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("s.db")).unwrap();
        let who = Actor::new("human");
        let nb: bot::NewBot = serde_json::from_value(json!({ "name": BOT })).unwrap();
        bot::create(&mut conn, &who, &nb, remote::epoch()).unwrap();
        let gens = NODES
            .iter()
            .map(|n| {
                let r = remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
                r["generation"].as_str().unwrap().to_string()
            })
            .collect();
        let tx = conn.unchecked_transaction().unwrap();
        node_bind::set_allowed(&tx, BOT, &["node:na".into(), "node:nb".into()]).unwrap();
        tx.commit().unwrap();
        let new: NewService = serde_json::from_value(json!({"command": "sleep 60"})).unwrap();
        for (i, name) in SERVICES.iter().enumerate() {
            let d = Declare {
                owner: Some(format!("bot:{BOT}")),
                node: Some(NODES[i].into()),
                ..Declare::default()
            };
            service::declare(&mut conn, &who, name, &new, &d, None).unwrap();
        }
        let now = remote::epoch();
        Rig {
            conn,
            gens,
            now,
            links: [None, None],
            nodes: [Node::default(), Node::default()],
            _dir: dir,
        }
    }

    fn renew(&self, n: usize) {
        lease::renew(&self.conn, NODES[n], self.now, TTL).unwrap();
    }

    /// The node says what its services do, when that changed.
    fn report(&mut self, n: usize) {
        let node = &mut self.nodes[n];
        let Some(link) = &mut self.links[n] else {
            return;
        };
        let state = |p: &Proc| Status {
            state: if p.stopping { "stopping" } else { "running" }.into(),
            pid: Some(1),
            ..Status::default()
        };
        let r = Report {
            seq: node.seq,
            statuses: node
                .procs
                .iter()
                .map(|(k, p)| (k.clone(), state(p)))
                .collect(),
            fences: node
                .procs
                .iter()
                .filter_map(|(k, p)| Some((k.clone(), p.fence?)))
                .collect(),
        };
        if node.told.as_ref() != Some(&r) {
            link.up.push_back(r.clone());
            node.told = Some(r);
        }
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Connect(n) => {
                // The handshake renews before it answers.
                self.renew(n);
                self.links[n] = Some(Link::default());
                let node = &mut self.nodes[n];
                (node.seq, node.told, node.heard) = (0, None, self.now);
                self.report(n);
            }
            Action::Drop(n) => self.links[n] = None,
            Action::Pass(n) => self.pass(n),
            Action::Beat(n) => {
                self.renew(n);
                let at = self.now;
                if let Some(l) = &mut self.links[n] {
                    l.down.push_back(Down { at, push: None });
                }
            }
            Action::Read(n) => {
                let Some(f) = self.links[n].as_mut().and_then(|l| l.down.pop_front()) else {
                    return;
                };
                self.nodes[n].heard = self.now;
                if let Some((seq, services)) = f.push {
                    self.follow(n, seq, &services);
                }
                self.report(n);
            }
            Action::Hear(n) => {
                if let Some(l) = &mut self.links[n] {
                    if let Some(r) = l.up.pop_front() {
                        l.pushed.told(r);
                    }
                }
            }
            Action::Stopped(n) => {
                self.nodes[n].procs.retain(|_, p| !p.stopping);
                self.report(n);
            }
            Action::Move { svc, to } => {
                let s = service::get(&self.conn, SERVICES[svc]).unwrap();
                let d = Declare {
                    node: Some(NODES[to].into()),
                    ..Declare::default()
                };
                let who = Actor::new("human");
                service::declare(&mut self.conn, &who, SERVICES[svc], &s.spec, &d, None).unwrap();
            }
            Action::Toggle(svc) => {
                let name = SERVICES[svc];
                let on = service::get(&self.conn, name).unwrap().enabled;
                service::set_enabled(&mut self.conn, &Actor::new("human"), name, !on, None)
                    .unwrap();
            }
            Action::Advance(secs) => {
                self.now += secs;
                for n in 0..NODES.len() {
                    // A frame unanswered for too long ends the link.
                    let late = |l: &Link| l.down.front().is_some_and(|f| self.now - f.at >= LATE);
                    if self.links[n].as_ref().is_some_and(late) {
                        self.links[n] = None;
                    }
                    if self.now - self.nodes[n].heard >= SELF_FENCE {
                        let node = &mut self.nodes[n];
                        node.procs.retain(|_, p| p.fence.is_none());
                        (node.seq, node.told) = (0, None);
                        self.report(n);
                    }
                }
            }
            Action::Sweep => {
                lease::expire_services(&self.conn, self.now).unwrap();
            }
        }
    }

    /// The scheduler's pass for one node (`scheduler::push_services`).
    fn pass(&mut self, n: usize) {
        let Some((statuses, leases)) = self.links[n].as_ref().and_then(|l| l.pushed.reported())
        else {
            return;
        };
        let services = service::sync(
            &mut self.conn,
            NODES[n],
            &self.gens[n],
            &statuses,
            &leases,
            &Scope::unbound(NODES[n]),
            None,
            self.now,
        )
        .unwrap()
        .services;
        let l = self.links[n].as_mut().unwrap();
        if let Some(seq) = l.pushed.push(&services) {
            l.pushed.pushed(&services);
            let push = Some((seq, services));
            l.down.push_back(Down { at: self.now, push });
            self.renew(n);
        }
    }

    /// The node applies a push (`Supervisor::apply`).
    fn follow(&mut self, n: usize, seq: u64, services: &[Service]) {
        self.nodes[n].seq = seq;
        for name in SERVICES {
            let want = services.iter().find(|s| s.name == name && s.enabled);
            let procs = &mut self.nodes[n].procs;
            match (want, procs.get_mut(name)) {
                (Some(s), None) => {
                    assert!(s.fence.is_some(), "a bot on two nodes: under a fence");
                    let p = Proc {
                        fence: s.fence,
                        stopping: false,
                    };
                    procs.insert(name.into(), p);
                }
                (Some(s), Some(p)) => (p.fence, p.stopping) = (s.fence, false),
                (None, Some(p)) => p.stopping = true,
                (None, None) => {}
            }
        }
    }

    fn check(&self) {
        for svc in SERVICES {
            let runs = |n: usize| self.nodes[n].procs.get(svc);
            assert!(
                runs(0).is_none() || runs(1).is_none(),
                "{svc} runs on both nodes"
            );
            for (n, name) in NODES.iter().enumerate() {
                if let Some(p) = runs(n) {
                    let l = lease::get(&self.conn, SERVICE, svc)
                        .unwrap()
                        .unwrap_or_else(|| panic!("{name} runs {svc} with no lease"));
                    assert_eq!((&*l.node, Some(l.fence)), (*name, p.fence), "{svc}");
                }
            }
        }
    }

    /// Both links up, everything read, nothing left to say.
    fn settle(&mut self) {
        for n in 0..NODES.len() {
            self.apply(&Action::Connect(n));
        }
        for _ in 0..12 {
            for n in 0..NODES.len() {
                for a in [
                    Action::Hear(n),
                    Action::Hear(n),
                    Action::Pass(n),
                    Action::Read(n),
                    Action::Read(n),
                    Action::Stopped(n),
                ] {
                    self.apply(&a);
                    self.check();
                }
            }
        }
        for svc in SERVICES {
            let s = service::get(&self.conn, svc).unwrap();
            for (n, name) in NODES.iter().enumerate() {
                let here = s.enabled && s.node == Some(format!("node:{name}"));
                let runs = self.nodes[n].procs.get(svc).is_some_and(|p| !p.stopping);
                assert_eq!(runs, here, "{svc} on {name}, declared on {:?}", s.node);
            }
        }
    }
}

fn cases() -> u32 {
    std::env::var("AXE_MBT_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]
    #[test]
    fn pushed_services_run_once_and_converge(actions in proptest::collection::vec(action(), 1..80)) {
        let mut rig = Rig::new();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
        rig.settle();
    }
}

/// A push still on its way when the service moves: the old node's report
/// from before it does not hand the service over, for the push may start it.
#[test]
fn a_report_from_before_the_last_push_releases_nothing() {
    let mut rig = Rig::new();
    let step = |rig: &mut Rig, actions: &[Action]| {
        for a in actions {
            rig.apply(a);
            rig.check();
        }
    };
    use Action::*;
    step(&mut rig, &[Connect(0), Connect(1), Hear(0), Hear(1)]);
    // s0 is pushed to na, unread, and moves to nb.
    step(
        &mut rig,
        &[Pass(0), Move { svc: 0, to: 1 }, Pass(0), Pass(1)],
    );
    let l = lease::get(&rig.conn, SERVICE, "s0").unwrap().unwrap();
    assert_eq!(l.node, "na", "na may still start it");
    // na starts it, reads that it left, stops it; then nb gets it.
    step(&mut rig, &[Read(0)]);
    assert!(rig.nodes[0].procs.contains_key("s0"));
    step(&mut rig, &[Read(0), Hear(0), Hear(0), Pass(0), Pass(1)]);
    let l = lease::get(&rig.conn, SERVICE, "s0").unwrap().unwrap();
    assert_eq!(l.node, "na", "na has not stopped it yet");
    step(&mut rig, &[Stopped(0), Hear(0), Pass(0), Pass(1)]);
    step(&mut rig, &[Read(1), Read(1)]);
    assert!(rig.nodes[1].procs.contains_key("s0"));
}

/// A partition past the self-fence and past the lease: the node stops the
/// service first, the other gets it once the lease lapsed, and the first
/// node's return changes nothing.
#[test]
fn a_partition_never_runs_a_service_twice() {
    use Action::*;
    let mut rig = Rig::new();
    let mut step = |actions: &[Action]| {
        for a in actions {
            rig.apply(a);
            rig.check();
        }
        let on = |n: usize| rig.nodes[n].procs.contains_key("s0");
        (on(0), on(1))
    };
    let up = [Connect(0), Connect(1), Hear(0), Hear(1), Pass(0), Read(0)];
    assert_eq!(step(&up), (true, false));
    step(&[Drop(0), Move { svc: 0, to: 1 }]);
    assert_eq!(step(&[Advance(SELF_FENCE - 1), Sweep]), (true, false));
    // Past 45 s na has fenced it; the lease still keeps nb out.
    let nb = [Connect(1), Hear(1), Pass(1), Read(1)];
    assert_eq!(step(&[Advance(1), Sweep]), (false, false));
    assert_eq!(step(&nb), (false, false));
    // Past 60 s nb runs it.
    step(&[Advance(TTL - SELF_FENCE), Sweep]);
    assert_eq!(step(&nb), (false, true));
    step(&[Connect(0), Hear(0), Pass(0), Read(0), Hear(0), Pass(0)]);
    assert_eq!(step(&[Read(0), Pass(1), Read(1)]), (false, true));
}
