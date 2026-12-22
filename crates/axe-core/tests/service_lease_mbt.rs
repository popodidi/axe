//! Model-based test of service leases and fencing (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, services and
//! tunnels ST-1 A / ST-2 B): random interleavings of two nodes' service
//! reports (at their own or a stale fence), the owner moving and turning
//! services on and off, partitions (a node that stops reporting fences its
//! services after the self-fence time), lease sweeps across a moving clock,
//! token mints and notices run against the real SQLite implementation
//! (`service::sync`, `lease.rs`) beside a model of what each node runs.
//! Every step checks:
//!
//! - no service ever runs on two nodes at once: a node starts a service
//!   only once the server declared it to that node, and never while the
//!   other node still runs it (a move waits for the old node to stop it,
//!   a partitioned node fences itself before its lease lapses);
//! - a node runs a service only under the service's live lease, at its
//!   fence; every new lease has a larger fence than any before;
//! - a status report, a token mint or a notice from a node that does not
//!   hold the lease (or names a stale fence) changes nothing: the stored
//!   status keeps the holder's report, the mint and the notice are refused;
//! - a lapsed lease revokes the service's token.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 300).
use std::collections::BTreeMap;

use axe_core::db::{self, Actor};
use axe_core::lease::{self, SERVICE};
use axe_core::node_bind::{self, Scope};
use axe_core::service::{self, Declare, Leases, NewService, Status};
use axe_core::{bot, remote};
use proptest::prelude::*;
use rusqlite::Connection;
use serde_json::json;

const NODES: [&str; 2] = ["na", "nb"];
const BOT: &str = "bb";
const SERVICES: [&str; 2] = ["s0", "s1"];
/// The node's self-fence and the server's lease life (`push::SELF_FENCE`,
/// `lease::RUN_TTL`).
const SELF_FENCE: i64 = 45;
const TTL: i64 = 60;

#[derive(Debug, Clone)]
enum Action {
    /// Node `node` reports and applies the declarations it gets; with
    /// `stale`, it names a fence one below the one it runs under.
    Report { node: usize, stale: bool },
    /// The owner moves service `svc` to node `to`.
    Move { svc: usize, to: usize },
    /// The owner turns service `svc` off or on.
    Toggle { svc: usize },
    /// Time passes; a node that has not reported for the self-fence time
    /// kills the services it runs under a fence.
    Advance(i64),
    /// The server's lease sweep.
    Sweep,
    /// Node `node` mints service `svc`'s token at its fence (or a stale one).
    Mint {
        node: usize,
        svc: usize,
        stale: bool,
    },
    /// Node `node` raises a notice for service `svc`.
    Notice {
        node: usize,
        svc: usize,
        stale: bool,
    },
}

fn action() -> impl Strategy<Value = Action> {
    let node = 0..NODES.len();
    let svc = 0..SERVICES.len();
    prop_oneof![
        8 => (node.clone(), prop::bool::weighted(0.2))
            .prop_map(|(node, stale)| Action::Report { node, stale }),
        2 => (svc.clone(), node.clone()).prop_map(|(svc, to)| Action::Move { svc, to }),
        1 => svc.clone().prop_map(|svc| Action::Toggle { svc }),
        3 => (1..30i64).prop_map(Action::Advance),
        2 => Just(Action::Sweep),
        1 => (node.clone(), svc.clone(), any::<bool>())
            .prop_map(|(node, svc, stale)| Action::Mint { node, svc, stale }),
        1 => (node.clone(), svc.clone(), any::<bool>())
            .prop_map(|(node, svc, stale)| Action::Notice { node, svc, stale }),
    ]
}

/// A service process on a node, as the node's supervisor holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Proc {
    fence: Option<i64>,
    /// Told to stop (no longer declared to the node): it reports
    /// `stopped` at the next report, then is forgotten.
    stopping: bool,
}

struct Rig {
    conn: Connection,
    gens: BTreeMap<String, String>,
    now: i64,
    /// What each node runs, by service name.
    procs: [BTreeMap<String, Proc>; 2],
    /// When each node last reached the server.
    last_ok: [i64; 2],
    max_fence: i64,
    seq: u64,
    _dir: tempfile::TempDir,
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("s.db")).unwrap();
        let who = Actor::new("human");
        let nb: bot::NewBot = serde_json::from_value(json!({ "name": BOT })).unwrap();
        bot::create(&mut conn, &who, &nb, remote::epoch()).unwrap();
        let mut gens = BTreeMap::new();
        for n in NODES {
            let r = remote::register(&conn, &json!({"id": n, "generation": ""})).unwrap();
            gens.insert(n.to_string(), r["generation"].as_str().unwrap().to_string());
        }
        let tx = conn.unchecked_transaction().unwrap();
        node_bind::set_allowed(&tx, BOT, &["node:na".into(), "node:nb".into()]).unwrap();
        tx.commit().unwrap();
        let new: NewService =
            serde_json::from_value(json!({"command": "sleep 60", "api_token": true})).unwrap();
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
            procs: [BTreeMap::new(), BTreeMap::new()],
            last_ok: [now; 2],
            max_fence: 0,
            seq: 0,
            _dir: dir,
        }
    }

    fn lease(&self, svc: &str) -> Option<lease::Lease> {
        lease::get(&self.conn, SERVICE, svc).unwrap()
    }

    /// What was last reported of `svc`. Not when: `reported_at` follows the
    /// node's heartbeat, whatever its report counted for.
    fn status(&self, svc: &str) -> Status {
        Status {
            reported_at: None,
            ..service::get(&self.conn, svc).unwrap().status
        }
    }

    fn alive(&self, node: usize, svc: &str) -> bool {
        self.procs[node].contains_key(svc)
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::Report { node, stale } => self.report(node, stale),
            Action::Move { svc, to } => {
                let d = Declare {
                    node: Some(NODES[to].into()),
                    ..Declare::default()
                };
                let s = service::get(&self.conn, SERVICES[svc]).unwrap();
                service::declare(
                    &mut self.conn,
                    &Actor::new("human"),
                    SERVICES[svc],
                    &s.spec,
                    &d,
                    None,
                )
                .unwrap();
            }
            Action::Toggle { svc } => {
                let on = service::get(&self.conn, SERVICES[svc]).unwrap().enabled;
                service::set_enabled(
                    &mut self.conn,
                    &Actor::new("human"),
                    SERVICES[svc],
                    !on,
                    None,
                )
                .unwrap();
            }
            Action::Advance(secs) => {
                self.now += secs;
                for n in 0..NODES.len() {
                    if self.now - self.last_ok[n] >= SELF_FENCE {
                        // The supervisor's `fence`: fenced services die.
                        self.procs[n].retain(|_, p| p.fence.is_none());
                    }
                }
            }
            Action::Sweep => {
                let before: BTreeMap<&str, Option<lease::Lease>> =
                    SERVICES.iter().map(|s| (*s, self.lease(s))).collect();
                let expired = lease::expire_services(&self.conn, self.now).unwrap();
                for (svc, node) in &expired {
                    let l = before[svc.as_str()]
                        .clone()
                        .expect("an expired lease existed");
                    assert_eq!(&l.node, node);
                    assert!(l.expires_at <= self.now);
                    let n = NODES.iter().position(|x| x == node).unwrap();
                    assert!(
                        !self.alive(n, svc),
                        "{node} still runs {svc} when its lease lapses: it fences itself first"
                    );
                    let live: i64 = self
                        .conn
                        .query_row(
                            "SELECT COUNT(*) FROM tokens WHERE context_id=?1 AND revoked_at IS NULL",
                            [format!("service:{svc}")],
                            |r| r.get(0),
                        )
                        .unwrap();
                    assert_eq!(live, 0, "a lapsed lease revokes the service's token");
                }
            }
            Action::Mint { node, svc, stale } => {
                let name = SERVICES[svc];
                let held = self.lease(name);
                let fence = self.fence_of(node, name, stale);
                let scope = Scope::unbound(NODES[node]);
                let r = service::mint_token(
                    &mut self.conn,
                    NODES[node],
                    &self.gens[NODES[node]],
                    name,
                    fence,
                    &scope,
                );
                let holder = held
                    .as_ref()
                    .is_some_and(|l| l.node == NODES[node] && Some(l.fence) == fence);
                let on = service::get(&self.conn, name).unwrap().enabled;
                if holder && on {
                    let token = r.expect("the lease holder mints at its fence");
                    let node_of_token: Option<String> = self
                        .conn
                        .query_row(
                            "SELECT node FROM tokens WHERE hash IS NOT NULL AND context_id=?1
                              AND revoked_at IS NULL",
                            [format!("service:{name}")],
                            |r| r.get(0),
                        )
                        .unwrap();
                    assert!(!token.is_empty());
                    assert_eq!(node_of_token, Some(format!("node:{}", NODES[node])));
                } else if fence.is_some() {
                    assert!(r.is_err(), "no lease at that fence: refused");
                }
            }
            Action::Notice { node, svc, stale } => {
                let name = SERVICES[svc];
                let fence = self.fence_of(node, name, stale);
                let n = service::Notice {
                    bot: BOT.into(),
                    kind: "crash_loop".into(),
                    services: vec![name.into()],
                    text: "t".into(),
                    key: "k".into(),
                    id: Some(NODES[node].into()),
                    fences: fence
                        .map(|f| BTreeMap::from([(name.to_string(), f)]))
                        .unwrap_or_default(),
                };
                let scope = Scope::unbound(NODES[node]);
                let r = service::check_notice(&self.conn, &n, Some(NODES[node]), &scope);
                if let Some(l) = self.lease(name) {
                    let ok = l.node == NODES[node] && fence.is_none_or(|f| f == l.fence);
                    assert_eq!(r.is_ok(), ok, "a notice counts only from the lease holder");
                }
            }
        }
    }

    /// The fence node `node` names for `svc`: its process's, one below it
    /// when `stale`, else the live lease's (as a node that just got it).
    fn fence_of(&self, node: usize, svc: &str, stale: bool) -> Option<i64> {
        let f = self.procs[node]
            .get(svc)
            .and_then(|p| p.fence)
            .or_else(|| {
                self.lease(svc)
                    .filter(|l| l.node == NODES[node])
                    .map(|l| l.fence)
            })?;
        Some(if stale { f - 1 } else { f })
    }

    fn report(&mut self, node: usize, stale: bool) {
        let me = NODES[node];
        // The node's statuses: running, or stopped once told to stop.
        let mut statuses = BTreeMap::new();
        let mut fences = BTreeMap::new();
        for (name, p) in &self.procs[node] {
            self.seq += 1;
            let st = if p.stopping {
                Status {
                    state: "stopped".into(),
                    ..Status::default()
                }
            } else {
                Status {
                    state: "running".into(),
                    pid: Some(1000 + self.seq as u32),
                    started_at: Some(format!("s{}", self.seq)),
                    ..Status::default()
                }
            };
            statuses.insert(name.clone(), st);
            if let Some(f) = p.fence {
                fences.insert(name.clone(), if stale { f - 1 } else { f });
            }
        }
        let before: BTreeMap<&str, Status> =
            SERVICES.iter().map(|s| (*s, self.status(s))).collect();
        let held: BTreeMap<&str, Option<lease::Lease>> =
            SERVICES.iter().map(|s| (*s, self.lease(s))).collect();
        let leases = Leases {
            fences,
            aware: true,
            unsettled: false,
        };
        let decls = service::sync(
            &mut self.conn,
            me,
            &self.gens[me],
            &statuses,
            &leases,
            &Scope::unbound(me),
            None,
            self.now,
        )
        .unwrap()
        .services;
        self.last_ok[node] = self.now;
        // S2a: a report counts only from the lease holder at its fence.
        for svc in SERVICES {
            let after = self.status(svc);
            let counts = match &held[svc] {
                Some(l) => l.node == me && (!stale || !statuses.contains_key(svc)),
                None => false,
            };
            if after != before[svc] && !counts {
                assert!(
                    held[svc].is_none() && statuses.contains_key(svc),
                    "{me} changed {svc}'s status without its lease: {:?} -> {:?}",
                    before[svc],
                    after
                );
            }
            if stale
                && held[svc].as_ref().is_some_and(|l| l.node == me)
                && statuses.contains_key(svc)
            {
                assert_eq!(after, before[svc], "a stale fence changes nothing");
            }
        }
        // Stopped ones are forgotten; the declarations are applied.
        self.procs[node].retain(|_, p| !p.stopping);
        let declared: BTreeMap<String, &service::Service> =
            decls.iter().map(|s| (s.name.clone(), s)).collect();
        for s in &decls {
            assert!(s.node.is_none(), "a node never gets services.node");
            if !s.enabled {
                if let Some(p) = self.procs[node].get_mut(&s.name) {
                    p.stopping = true;
                }
                continue;
            }
            let fence = s
                .fence
                .expect("a bot on two nodes runs its services under a fence");
            let l = self.lease(&s.name).expect("declared under a lease");
            assert_eq!((l.node.as_str(), l.fence), (me, fence));
            self.max_fence = self.max_fence.max(fence);
            let other = 1 - node;
            assert!(
                !self.alive(other, &s.name),
                "{} declared to {me} while {} still runs it",
                s.name,
                NODES[other]
            );
            match self.procs[node].get_mut(&s.name) {
                Some(p) if p.fence == Some(fence) => p.stopping = false,
                // A new lease: it runs again under the new fence.
                _ => {
                    self.procs[node].insert(
                        s.name.clone(),
                        Proc {
                            fence: Some(fence),
                            stopping: false,
                        },
                    );
                }
            }
        }
        for (name, p) in self.procs[node].iter_mut() {
            if !declared.contains_key(name) {
                p.stopping = true;
            }
        }
    }

    fn check(&self) {
        let mut fences = Vec::new();
        for svc in SERVICES {
            let a = self.alive(0, svc);
            let b = self.alive(1, svc);
            assert!(!(a && b), "{svc} runs on both nodes");
            for (n, name) in NODES.iter().enumerate() {
                if let Some(p) = self.procs[n].get(svc) {
                    let l = self
                        .lease(svc)
                        .unwrap_or_else(|| panic!("{name} runs {svc} with no lease"));
                    assert_eq!(&l.node, name, "{name} runs {svc} under another's lease");
                    assert_eq!(p.fence, Some(l.fence), "{name} runs {svc} at a stale fence");
                }
            }
            if let Some(l) = self.lease(svc) {
                fences.push(l.fence);
            }
        }
        fences.sort();
        fences.dedup();
        let leased = SERVICES.iter().filter(|s| self.lease(s).is_some()).count();
        assert_eq!(fences.len(), leased, "each lease has its own fence");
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
    fn service_leases_never_run_a_service_twice(actions in proptest::collection::vec(action(), 1..60)) {
        let mut rig = Rig::new();
        rig.check();
        let mut last_fence = 0;
        for a in &actions {
            rig.apply(a);
            rig.check();
            // Fences only grow.
            let top: i64 = rig.conn.query_row("SELECT last FROM work_fence", [], |r| r.get(0)).unwrap();
            assert!(top >= last_fence);
            last_fence = top;
        }
    }
}

/// A move waits for the old node: the new node gets the service only after
/// the old one reported it stopped, under a new fence (ST-2 B, S2a).
#[test]
fn a_move_hands_the_service_over_once_the_old_node_stopped_it() {
    let mut rig = Rig::new();
    for a in [
        Action::Report {
            node: 0,
            stale: false,
        },
        Action::Move { svc: 0, to: 1 },
        Action::Report {
            node: 1,
            stale: false,
        },
    ] {
        rig.apply(&a);
        rig.check();
    }
    assert!(
        rig.alive(0, "s0") && !rig.alive(1, "s0"),
        "na still holds s0"
    );
    let old = rig.lease("s0").unwrap().fence;
    // na hears of the move and stops s0; its next report releases it.
    rig.apply(&Action::Report {
        node: 0,
        stale: false,
    });
    assert!(rig.procs[0]["s0"].stopping);
    rig.apply(&Action::Report {
        node: 0,
        stale: false,
    });
    assert!(rig.lease("s0").is_none());
    rig.apply(&Action::Report {
        node: 1,
        stale: false,
    });
    rig.check();
    let new = rig.lease("s0").unwrap();
    assert_eq!(new.node, "nb");
    assert!(new.fence > old);
}

/// A partitioned node fences its services at the self-fence time, before
/// its leases lapse; then the service's node takes it under a new fence,
/// and the old node's late report changes nothing (ST-2 B, 45 s / 60 s).
#[test]
fn a_partitioned_node_fences_itself_before_its_lease_lapses() {
    let mut rig = Rig::new();
    rig.apply(&Action::Report {
        node: 0,
        stale: false,
    });
    rig.apply(&Action::Move { svc: 0, to: 1 });
    let old = rig.lease("s0").unwrap();
    // na is cut off: nb waits, na fences itself at 45 s.
    rig.apply(&Action::Advance(SELF_FENCE));
    rig.apply(&Action::Sweep);
    rig.apply(&Action::Report {
        node: 1,
        stale: false,
    });
    assert!(!rig.alive(0, "s0"), "na fenced s0");
    assert!(!rig.alive(1, "s0"), "nb waits for na's lease");
    rig.apply(&Action::Advance(TTL - SELF_FENCE));
    rig.apply(&Action::Sweep);
    assert!(rig.lease("s0").is_none(), "na's lease lapsed");
    rig.apply(&Action::Report {
        node: 1,
        stale: false,
    });
    rig.check();
    let new = rig.lease("s0").unwrap();
    assert_eq!(new.node, "nb");
    assert!(new.fence > old.fence);
    // na's late token mint at its old fence is refused.
    let scope = Scope::unbound("na");
    let late = service::mint_token(
        &mut rig.conn,
        "na",
        &rig.gens["na"].clone(),
        "s0",
        Some(old.fence),
        &scope,
    );
    assert!(late
        .unwrap_err()
        .downcast_ref::<lease::StaleFence>()
        .is_some());
}
