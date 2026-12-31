//! Model-based test of Stage 1 placement (store doc
//! harvis/docs/decisions/axe-multi-node-affinity-dispatch.md §2, Phase 2):
//! random interleavings of owner edits to a bot's ordered allowed nodes,
//! requested nodes (`--node`), node-bound claims by three nodes, returns to
//! pending and unpins (`--unpin-node --reset-session`) run against the real
//! SQLite implementation (`node_bind.rs`, the `claim` operation of
//! `remote.rs`, `db::apply_changes`) beside a reference model. Every step
//! checks:
//!
//! - a task's candidate nodes are its pinned node once a run stamped one,
//!   else its requested node, else its owner's allowed nodes in order; a
//!   pinned or requested node the owner no longer allows leaves it nowhere
//!   (the G3 ceiling);
//! - a claim succeeds only on a candidate node of a pending task, and run 1
//!   pins the task to the claiming node;
//! - a pin never moves: later claims, allowed-node edits and `--node`
//!   requests leave it, and only an unpin (refused while it runs) clears it;
//! - `bots.node` stays the first allowed node (the transition sync).
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 500).
use axe_core::db::{self, Actor, Changes, NewTask};
use axe_core::node_bind::{self, Scope};
use axe_core::{bot, iam, lease, remote};
use proptest::prelude::*;
use serde_json::{json, Value};

const NODES: [&str; 3] = ["n1", "n2", "n3"];
const BOT: &str = "b1";

#[derive(Debug, Clone)]
enum Action {
    /// The owner sets the bot's allowed nodes to these, in order.
    Allow(Vec<usize>),
    /// Node `n` claims task `t`.
    Claim(usize, usize),
    /// Task `t` goes back to pending (its run ended).
    Pending(usize),
    /// `axe task set t --node n` (`None` clears it).
    Request(usize, Option<usize>),
    /// `axe task set t --unpin-node --reset-session`.
    Unpin(usize),
}

#[derive(Debug, Clone, Default)]
struct Task {
    id: i64,
    requested: Option<usize>,
    pinned: Option<usize>,
    running: bool,
}

struct Rig {
    conn: rusqlite::Connection,
    gens: [String; 3],
    allowed: Vec<usize>,
    tasks: [Task; 2],
    seq: u64,
    _dir: tempfile::TempDir,
}

fn node(n: usize) -> String {
    format!("node:{}", NODES[n])
}

fn register(conn: &rusqlite::Connection, n: &str) -> String {
    let r = remote::register(conn, &json!({"id": n, "generation": ""})).unwrap();
    r["generation"].as_str().unwrap().to_string()
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("p.db")).unwrap();
        // With one node a new bot lives there; the others come after.
        let g1 = register(&conn, NODES[0]);
        let nb: bot::NewBot = serde_json::from_value(json!({ "name": BOT })).unwrap();
        bot::create(&mut conn, &Actor::new("human"), &nb, remote::epoch()).unwrap();
        let gens = [g1, register(&conn, NODES[1]), register(&conn, NODES[2])];
        let mut rig = Rig {
            conn,
            gens,
            allowed: vec![0],
            tasks: Default::default(),
            seq: 0,
            _dir: dir,
        };
        rig.set_allowed(&[0]);
        for i in 0..2 {
            let id = db::add_task(
                &mut rig.conn,
                &Actor::new(&format!("bot:{BOT}")),
                &NewTask {
                    agent: None,
                    title: "placed task",
                    detail: "",
                    state: "pending",
                },
            )
            .unwrap();
            rig.tasks[i].id = id;
        }
        rig
    }

    fn set_allowed(&mut self, nodes: &[usize]) {
        let list: Vec<String> = nodes.iter().map(|&n| node(n)).collect();
        let tx = self.conn.transaction().unwrap();
        node_bind::set_allowed(&tx, BOT, &list).unwrap();
        tx.commit().unwrap();
        self.allowed = nodes.to_vec();
    }

    /// The model's candidate nodes for task `t`; `None` is nowhere.
    fn candidates(&self, t: usize) -> Option<Vec<usize>> {
        let task = &self.tasks[t];
        match task.pinned.or(task.requested) {
            None => Some(self.allowed.clone()),
            Some(n) if self.allowed.contains(&n) => Some(vec![n]),
            Some(_) => None,
        }
    }

    fn claim(&mut self, n: usize, t: usize) -> Value {
        self.seq += 1;
        let scope = Scope {
            node: node(n),
            enforce: true,
            by: iam::By {
                token_id: None,
                actor: "dispatcher".into(),
            },
        };
        // The claim checks the placement itself, whatever the server offered.
        let task = self.tasks[t].id;
        let (now, gen) = (remote::epoch(), self.generation(n));
        let work = task.to_string();
        let fence = lease::offer(
            &self.conn,
            lease::TASK,
            &work,
            NODES[n],
            gen,
            now,
            lease::DISPATCH_TTL,
        )
        .unwrap()
        .unwrap_or(0);
        remote::operation_as(
            &self.conn,
            &json!({"dispatcher": NODES[n], "generation": gen,
                "operation_id": format!("op-{}", self.seq), "op": "claim",
                "body": {"task": task, "claim": format!("dispatch:{}", self.seq), "fence": fence}}),
            &scope,
        )
        .unwrap_or_else(|e| panic!("claim failed: {e:#}"))
    }

    fn generation(&self, n: usize) -> &str {
        &self.gens[n]
    }

    fn change(&mut self, t: usize, c: &Changes) -> anyhow::Result<bool> {
        let tx = self.conn.transaction().unwrap();
        let r = db::apply_changes(&tx, &Actor::new("human"), self.tasks[t].id, c, None);
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    }

    fn apply(&mut self, a: &Action) {
        match a {
            Action::Allow(list) => self.set_allowed(list),
            Action::Claim(n, t) => {
                let want =
                    !self.tasks[*t].running && self.candidates(*t).is_some_and(|c| c.contains(n));
                let got = self.claim(*n, *t);
                assert_eq!(
                    got.get("Claimed").is_some(),
                    want,
                    "{a:?} with {:?} allowed {:?}: {got}",
                    self.tasks[*t],
                    self.allowed
                );
                if want {
                    let task = &mut self.tasks[*t];
                    task.running = true;
                    task.pinned.get_or_insert(*n);
                }
            }
            Action::Pending(t) => {
                if self.tasks[*t].running {
                    let c = Changes {
                        state: Some("pending".into()),
                        ..Default::default()
                    };
                    self.change(*t, &c).unwrap();
                    lease::settle_task(&self.conn, self.tasks[*t].id).unwrap();
                    self.tasks[*t].running = false;
                }
            }
            Action::Request(t, n) => {
                let c = Changes {
                    node: Some(n.map_or("none".to_string(), node)),
                    ..Default::default()
                };
                let task = self.tasks[*t].clone();
                let ok = n.is_none_or(|n| self.allowed.contains(&n))
                    && (task.requested == *n || task.pinned.is_none());
                let r = self.change(*t, &c);
                assert_eq!(r.is_ok(), ok, "{a:?} with {task:?}: {r:?}");
                if ok {
                    self.tasks[*t].requested = *n;
                }
            }
            Action::Unpin(t) => {
                let c = Changes {
                    unpin_node: true,
                    reset_session: true,
                    ..Default::default()
                };
                let running = self.tasks[*t].running;
                let r = self.change(*t, &c);
                assert_eq!(r.is_ok(), !running, "{a:?}: {r:?}");
                if !running {
                    self.tasks[*t].pinned = None;
                }
            }
        }
    }

    fn check(&self) {
        let first: String = self
            .conn
            .query_row("SELECT node FROM bots WHERE name=?1", [BOT], |r| r.get(0))
            .unwrap();
        assert_eq!(
            first,
            node(self.allowed[0]),
            "bots.node is the first allowed node"
        );
        let allowed: Vec<String> = self.allowed.iter().map(|&n| node(n)).collect();
        assert_eq!(node_bind::allowed(&self.conn, BOT).unwrap(), allowed);
        for (t, task) in self.tasks.iter().enumerate() {
            let f = node_bind::task_fields(&self.conn, task.id).unwrap();
            assert_eq!(f.pinned, task.pinned.map(node), "pin of {task:?}");
            assert_eq!(f.requested, task.requested.map(node), "request of {task:?}");
            let want = match self.candidates(t) {
                Some(c) => c.into_iter().map(node).collect(),
                None => vec![node_bind::UNBOUND.to_string()],
            };
            assert_eq!(
                node_bind::task_nodes(&self.conn, task.id).unwrap(),
                want,
                "candidates of {task:?} with allowed {:?}",
                self.allowed
            );
        }
    }
}

fn allowed() -> impl Strategy<Value = Vec<usize>> {
    Just(vec![0usize, 1, 2])
        .prop_shuffle()
        .prop_flat_map(|order| (1..=3usize).prop_map(move |k| order[..k].to_vec()))
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        2 => allowed().prop_map(Action::Allow),
        4 => (0..3usize, 0..2usize).prop_map(|(n, t)| Action::Claim(n, t)),
        2 => (0..2usize).prop_map(Action::Pending),
        1 => (0..2usize, proptest::option::of(0..3usize)).prop_map(|(t, n)| Action::Request(t, n)),
        1 => (0..2usize).prop_map(Action::Unpin),
    ]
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
    fn placement_keeps_the_allowed_ceiling_and_never_moves_a_pin(actions in proptest::collection::vec(action(), 1..40)) {
        let mut rig = Rig::new();
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}
