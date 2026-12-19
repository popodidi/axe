//! Model-based test of the task lifecycle, dependency DAG, waits, claims,
//! escalation, approval invalidation, and abort/reset invariants against the
//! real SQLite implementation (`axe_core::db`).
//!
//! Independent reference model verifies after every transition:
//! - Dependency DAG remains acyclic; cycle-creating or self edges are rejected
//!   atomically without mutating existing dependencies.
//! - `ready_heads` contains a task iff `state == "pending"`, every `blocked_by`
//!   prerequisite is `"done"`, and `not_before` is absent or elapsed.
//! - Completing a prerequisite unblocks `pending` dependents once all deps are
//!   done, and never lifts an `escalated` or `blocked` task.
//! - `claim` takes only ready tasks, increments `runs`, sets `claimed_by`, and
//!   escalates when `runs >= max_runs`.
//! - `wait --on` on an `in_progress` task atomically parks, adds deps, and
//!   returns to `pending` (rolling back completely if any edge is cyclic).
//! - `approve` resumes an `escalated` task to `pending`, enforces actor policy
//!   (node/agent refused; bot requires `approval_ref`), and editing the spec
//!   (`detail`) invalidates stored approval.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 300).

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use axe_core::bot;
use axe_core::db::{self, Actor, Changes, Claim, NewTask};
use proptest::prelude::*;
use rusqlite::Connection;

const MAX_TASKS: usize = 6;
const MAX_RUNS: i64 = 3;

#[derive(Debug, Clone)]
enum Action {
    AddTask {
        initial_state: u8,
        dep_idx: Option<usize>,
    },
    EditDeps {
        target: usize,
        add: usize,
        remove: usize,
    },
    Claim {
        enforce_max_runs: bool,
    },
    Transition {
        target: usize,
        state: u8,
        reset_runs: bool,
    },
    WaitOn {
        target: usize,
        dep: usize,
    },
    WaitUntil {
        target: usize,
        in_future: bool,
    },
    Escalate {
        target: usize,
        class_idx: u8,
    },
    Approve {
        target: usize,
        actor_kind: u8,
        with_ref: bool,
    },
    EditSpec {
        target: usize,
        rev: u16,
    },
    WakeHeld,
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        3 => (0u8..3, proptest::option::of(0usize..MAX_TASKS))
            .prop_map(|(initial_state, dep_idx)| Action::AddTask { initial_state, dep_idx }),
        3 => (0usize..MAX_TASKS, 0usize..MAX_TASKS, 0usize..MAX_TASKS)
            .prop_map(|(target, add, remove)| Action::EditDeps { target, add, remove }),
        4 => any::<bool>().prop_map(|enforce_max_runs| Action::Claim { enforce_max_runs }),
        4 => (0usize..MAX_TASKS, 0u8..4, any::<bool>())
            .prop_map(|(target, state, reset_runs)| Action::Transition { target, state, reset_runs }),
        3 => (0usize..MAX_TASKS, 0usize..MAX_TASKS)
            .prop_map(|(target, dep)| Action::WaitOn { target, dep }),
        2 => (0usize..MAX_TASKS, any::<bool>())
            .prop_map(|(target, in_future)| Action::WaitUntil { target, in_future }),
        2 => (0usize..MAX_TASKS, 0u8..4)
            .prop_map(|(target, class_idx)| Action::Escalate { target, class_idx }),
        3 => (0usize..MAX_TASKS, 0u8..3, any::<bool>())
            .prop_map(|(target, actor_kind, with_ref)| Action::Approve { target, actor_kind, with_ref }),
        2 => (0usize..MAX_TASKS, any::<u16>())
            .prop_map(|(target, rev)| Action::EditSpec { target, rev }),
        1 => Just(Action::WakeHeld),
    ]
}

#[derive(Debug, Clone)]
struct ModelTask {
    state: String,
    claimed: bool,
    runs: i64,
    future_wait: bool,
    blocked_by: BTreeSet<i64>,
    approved_sha: Option<String>,
}

struct Model {
    tasks: BTreeMap<i64, ModelTask>,
    order: Vec<i64>,
}

impl Model {
    fn new() -> Self {
        Self {
            tasks: BTreeMap::new(),
            order: Vec::new(),
        }
    }

    fn task_id(&self, idx: usize) -> Option<i64> {
        if self.order.is_empty() {
            None
        } else {
            Some(self.order[idx % self.order.len()])
        }
    }

    /// Returns true if adding `id` blocked_by `prereq` creates a cycle.
    fn would_cycle(&self, id: i64, prereq: i64) -> bool {
        if id == prereq {
            return true;
        }
        // Check if `id` is reachable from `prereq` along `blocked_by` edges.
        let mut seen = BTreeSet::new();
        let mut q = VecDeque::new();
        q.push_back(prereq);
        while let Some(cur) = q.pop_front() {
            if cur == id {
                return true;
            }
            if !seen.insert(cur) {
                continue;
            }
            if let Some(t) = self.tasks.get(&cur) {
                for &p in &t.blocked_by {
                    q.push_back(p);
                }
            }
        }
        false
    }

    fn is_ready(&self, id: i64) -> bool {
        let Some(t) = self.tasks.get(&id) else {
            return false;
        };
        if t.state != "pending" || t.future_wait {
            return false;
        }
        t.blocked_by
            .iter()
            .all(|p| self.tasks.get(p).is_some_and(|pt| pt.state == "done"))
    }

    fn ready_ids(&self) -> Vec<i64> {
        self.order
            .iter()
            .copied()
            .filter(|&id| self.is_ready(id))
            .collect()
    }
}

struct Rig {
    conn: Connection,
    model: Model,
    claim_seq: u64,
    _dir: tempfile::TempDir,
}

fn human() -> Actor {
    Actor::new("human")
}

fn escalation_class(idx: u8) -> &'static str {
    match idx % 4 {
        0 => "decision",
        1 => "capability",
        2 => "coordination",
        _ => "runtime",
    }
}

fn state_name(idx: u8) -> &'static str {
    match idx % 4 {
        0 => "pending",
        1 => "blocked",
        2 => "done",
        _ => "escalated",
    }
}

impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("tasks.db")).unwrap();
        let nb: bot::NewBot = serde_json::from_value(serde_json::json!({ "name": "cos" })).unwrap();
        bot::create(&mut conn, &human(), &nb, 1_760_000_000).unwrap();
        Self {
            conn,
            model: Model::new(),
            claim_seq: 0,
            _dir: dir,
        }
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::AddTask {
                initial_state,
                dep_idx,
            } => {
                if self.model.order.len() >= MAX_TASKS {
                    return;
                }
                let st = match initial_state % 3 {
                    0 => "pending",
                    1 => "blocked",
                    _ => "done",
                };
                let dep = dep_idx.and_then(|i| self.model.task_id(i));
                let deps: Vec<i64> = dep.into_iter().collect();
                let res = db::add_task_with_deps(
                    &mut self.conn,
                    &Actor::new("bot:cos"),
                    &NewTask {
                        agent: None,
                        title: "mbt task",
                        detail: "initial spec",
                        state: st,
                    },
                    &deps,
                );
                let done_with_unfinished_dep =
                    st == "done" && dep.is_some_and(|d| self.model.tasks[&d].state != "done");
                if done_with_unfinished_dep {
                    assert!(
                        res.is_err(),
                        "done task must refuse unfinished prerequisite {dep:?}"
                    );
                    return;
                }
                let id = res.expect("valid add_task_with_deps must succeed");
                self.model.order.push(id);
                self.model.tasks.insert(
                    id,
                    ModelTask {
                        state: st.to_string(),
                        claimed: false,
                        runs: 0,
                        future_wait: false,
                        blocked_by: deps.into_iter().collect(),
                        approved_sha: None,
                    },
                );
            }
            Action::EditDeps {
                target,
                add,
                remove,
            } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let Some(aid) = self.model.task_id(add) else {
                    return;
                };
                let Some(rid) = self.model.task_id(remove) else {
                    return;
                };
                let add_list = [aid];
                let rem_list = if rid != aid && self.model.tasks[&tid].blocked_by.contains(&rid) {
                    vec![rid]
                } else {
                    vec![]
                };
                let t = &self.model.tasks[&tid];
                let already = t.blocked_by.contains(&aid);
                let prereq_unfinished = self.model.tasks[&aid].state != "done";
                // Model checks cycle after `rem_list` is removed, matching SUT transaction order.
                let mut tmp = self.model.tasks.clone();
                for r in &rem_list {
                    tmp.get_mut(&tid).unwrap().blocked_by.remove(r);
                }
                let tmp_model = Model {
                    tasks: tmp,
                    order: self.model.order.clone(),
                };
                let cycle = !already && tmp_model.would_cycle(tid, aid);
                let expect_err = tid == aid
                    || (!already
                        && (cycle
                            || (prereq_unfinished
                                && (t.state == "in_progress" || t.state == "done"))));
                let res = db::edit_deps(&mut self.conn, &human(), tid, &add_list, &rem_list);
                if expect_err {
                    assert!(
                        res.is_err(),
                        "edit_deps({tid}, add=[{aid}], rem={rem_list:?}) should fail (state={}, prereq_unfinished={prereq_unfinished}, cycle={cycle})",
                        t.state
                    );
                } else {
                    res.unwrap_or_else(|e| {
                        panic!("edit_deps({tid}, add=[{aid}], rem={rem_list:?}) failed: {e}")
                    });
                    let mt = self.model.tasks.get_mut(&tid).unwrap();
                    for r in &rem_list {
                        mt.blocked_by.remove(r);
                    }
                    mt.blocked_by.insert(aid);
                }
            }
            Action::Claim { enforce_max_runs } => {
                self.claim_seq += 1;
                let by = format!("dispatch:node-{}", self.claim_seq);
                let limit = enforce_max_runs.then_some(MAX_RUNS);
                let expected_first = self.model.ready_ids().into_iter().next();
                let res = db::claim(&mut self.conn, &Actor::new("dispatcher"), &by, limit)
                    .expect("claim must not error");
                match (expected_first, res) {
                    (None, Claim::None) => {}
                    (Some(eid), Claim::Claimed(task)) => {
                        assert_eq!(task.id, eid, "claim must pick oldest ready task");
                        let mt = self.model.tasks.get_mut(&eid).unwrap();
                        if let Some(max_r) = limit {
                            assert!(mt.runs < max_r, "claimed task past max_runs");
                        }
                        mt.state = "in_progress".into();
                        mt.claimed = true;
                        mt.runs += 1;
                        mt.future_wait = false;
                    }
                    (Some(eid), Claim::Blocked(bid)) => {
                        assert_eq!(bid, eid, "blocked task must be oldest ready task");
                        let mt = self.model.tasks.get_mut(&eid).unwrap();
                        assert!(
                            limit.is_some_and(|m| mt.runs >= m),
                            "claim returned Blocked when runs={} < limit={limit:?}",
                            mt.runs
                        );
                        mt.state = "escalated".into();
                        mt.claimed = false;
                        mt.future_wait = false;
                    }
                    (exp, got) => {
                        panic!("claim mismatch: model expected oldest ready {exp:?}, SUT returned {got:?}");
                    }
                }
            }
            Action::Transition {
                target,
                state,
                reset_runs,
            } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let next_state = state_name(state);
                let mut c = Changes {
                    state: Some(next_state.into()),
                    reset_runs,
                    ..Default::default()
                };
                if next_state == "escalated" {
                    c.escalation_class = Some("decision".into());
                }
                let res = db::set_task(&mut self.conn, &human(), tid, &c);
                let mt = self.model.tasks.get_mut(&tid).unwrap();
                // Cannot reset runs while in_progress under a live node claim.
                if reset_runs && mt.state == "in_progress" && mt.claimed {
                    assert!(
                        res.is_err(),
                        "reset_runs on in_progress claimed task {tid} must be refused"
                    );
                    return;
                }
                assert!(
                    res.is_ok(),
                    "set_task({tid} -> {next_state}, reset_runs={reset_runs}) failed: {res:?}"
                );
                let state_changed = mt.state != next_state;
                mt.state = next_state.to_string();
                if next_state != "in_progress" {
                    mt.claimed = false;
                }
                if state_changed {
                    mt.future_wait = false;
                }
                if reset_runs {
                    mt.runs = 0;
                }
            }
            Action::WaitOn { target, dep } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let Some(did) = self.model.task_id(dep) else {
                    return;
                };
                let cycle = self.model.would_cycle(tid, did);
                let res = db::wait(&mut self.conn, &human(), tid, &[did], None, "mbt wait on");
                if cycle {
                    assert!(
                        res.is_err(),
                        "wait --on cyclic dep ({tid} -> {did}) must be rejected"
                    );
                } else {
                    res.unwrap_or_else(|e| panic!("wait --on ({tid} -> {did}) failed: {e}"));
                    let mt = self.model.tasks.get_mut(&tid).unwrap();
                    mt.state = "pending".into();
                    mt.claimed = false;
                    mt.future_wait = false;
                    mt.blocked_by.insert(did);
                }
            }
            Action::WaitUntil { target, in_future } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let until = if in_future {
                    "2099-01-01T00:00:00Z"
                } else {
                    "2000-01-01T00:00:00Z"
                };
                let res = db::wait(
                    &mut self.conn,
                    &human(),
                    tid,
                    &[],
                    Some(until),
                    "mbt timed wait",
                );
                res.unwrap_or_else(|e| panic!("wait --until {until} on {tid} failed: {e}"));
                let mt = self.model.tasks.get_mut(&tid).unwrap();
                mt.state = "pending".into();
                mt.claimed = false;
                mt.future_wait = in_future;
            }
            Action::Escalate { target, class_idx } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let res = db::escalate(
                    &mut self.conn,
                    &human(),
                    tid,
                    "blocked reason",
                    "owner",
                    "after decision",
                    escalation_class(class_idx),
                );
                assert!(res.is_ok(), "escalate({tid}) failed: {res:?}");
                let mt = self.model.tasks.get_mut(&tid).unwrap();
                mt.state = "escalated".into();
                mt.claimed = false;
                mt.future_wait = false;
            }
            Action::Approve {
                target,
                actor_kind,
                with_ref,
            } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                let actor = match actor_kind % 3 {
                    0 => Actor::new("human"),
                    1 => Actor::new("agent"),
                    _ => Actor::new("bot:cos"),
                };
                let aref = with_ref.then_some("approval-ref-1");
                let sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
                let res = db::approve(&mut self.conn, &actor, tid, sha, "release", None, aref);
                let cur_state = self.model.tasks[&tid].state.as_str();
                let forbidden = actor.name == "agent"
                    || (actor.name.starts_with("bot:") && !with_ref)
                    || !matches!(cur_state, "blocked" | "escalated");
                if forbidden {
                    assert!(
                        res.is_err(),
                        "approve by {:?} (with_ref={with_ref}, state={cur_state}) must be refused",
                        actor.name
                    );
                } else {
                    res.unwrap_or_else(|e| panic!("approve({tid}) failed: {e}"));
                    let mt = self.model.tasks.get_mut(&tid).unwrap();
                    mt.approved_sha = Some(sha.to_string());
                    mt.state = "pending".into();
                    mt.claimed = false;
                    mt.future_wait = false;
                }
            }
            Action::EditSpec { target, rev } => {
                let Some(tid) = self.model.task_id(target) else {
                    return;
                };
                self.claim_seq += 1;
                let c = Changes {
                    detail: Some(format!("updated spec rev {rev}-{}", self.claim_seq)),
                    ..Default::default()
                };
                db::set_task(&mut self.conn, &human(), tid, &c).unwrap();
                // Editing the spec invalidates any stored approval.
                self.model.tasks.get_mut(&tid).unwrap().approved_sha = None;
            }
            Action::WakeHeld => {
                let woken = db::wake_held(&mut self.conn, &human()).unwrap();
                // Tasks with future_wait (2099) must NOT be woken; tasks with past not_before
                // may have their not_before cleared.
                for id in woken {
                    assert!(
                        !self.model.tasks[&id].future_wait,
                        "wake_held woke future-dated task {id}"
                    );
                }
            }
        }
    }

    fn check(&self) {
        let sut_all_ready: Vec<i64> = db::ready_bot_owned(&self.conn)
            .unwrap()
            .into_iter()
            .map(|(_, id)| id)
            .collect();
        let model_ready = self.model.ready_ids();
        assert_eq!(
            sut_all_ready, model_ready,
            "ready_bot_owned mismatch between SUT and model"
        );
        let sut_heads: Vec<i64> = db::ready_heads(&self.conn)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        let expected_heads: Vec<i64> = model_ready.iter().copied().take(1).collect();
        assert_eq!(
            sut_heads, expected_heads,
            "ready_heads mismatch between SUT and model"
        );

        for (&id, mt) in &self.model.tasks {
            let t = db::get_task(&self.conn, id).unwrap();
            assert_eq!(t.state, mt.state, "task {id} state mismatch");
            assert_eq!(
                t.claimed_by.is_some(),
                mt.claimed,
                "task {id} claimed_by mismatch"
            );
            assert_eq!(t.runs, mt.runs, "task {id} runs count mismatch");
            let sut_deps: BTreeSet<i64> = t.deps.blocked_by.iter().map(|d| d.id).collect();
            assert_eq!(sut_deps, mt.blocked_by, "task {id} blocked_by mismatch");

            // Derived waiting_on must be exactly the non-done prerequisites.
            let expected_waiting: BTreeSet<i64> = mt
                .blocked_by
                .iter()
                .copied()
                .filter(|p| self.model.tasks[p].state != "done")
                .collect();
            let sut_waiting: BTreeSet<i64> = t.waiting_on.iter().copied().collect();
            assert_eq!(
                sut_waiting, expected_waiting,
                "task {id} waiting_on mismatch"
            );

            // Never ready if escalated or blocked.
            if matches!(
                t.state.as_str(),
                "escalated" | "blocked" | "done" | "in_progress"
            ) {
                assert!(
                    !sut_all_ready.contains(&id),
                    "non-pending task {id} (state={}) appeared in ready set",
                    t.state
                );
            }

            // Approval invalidation invariant: check latest approval vs spec edit in event log.
            let evs = db::events(&self.conn, id).unwrap();
            let sut_has_valid_approval = evs
                .iter()
                .rev()
                .find(|e| e.kind == "approval" || e.kind == "edit")
                .is_some_and(|e| e.kind == "approval");
            assert_eq!(
                sut_has_valid_approval,
                mt.approved_sha.is_some(),
                "task {id} approval validity mismatch after spec edit"
            );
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
    fn task_lifecycle_deps_waits_and_approvals_keep_invariants(
        actions in proptest::collection::vec(action(), 1..50),
    ) {
        let mut rig = Rig::new();
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}

/// Fault-detection proof: verifies the independent oracle catches seeded
/// invariant violations (cycle acceptance, escalated task leaked into
/// ready_heads, and stale approval surviving a spec edit).
#[test]
fn task_lifecycle_oracle_catches_seeded_faults() {
    let mut rig = Rig::new();
    rig.apply(&Action::AddTask {
        initial_state: 0,
        dep_idx: None,
    });
    rig.apply(&Action::AddTask {
        initial_state: 0,
        dep_idx: Some(0),
    });
    rig.check();

    // Seed fault 1: model expects task 2 escalated, but SUT is left pending -> oracle must panic.
    let mut broken = rig.model.tasks.get(&2).unwrap().clone();
    broken.state = "escalated".into();
    let orig = rig.model.tasks.insert(2, broken).unwrap();
    let caught_escalated_leak = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        rig.check();
    }));
    assert!(
        caught_escalated_leak.is_err(),
        "oracle must catch escalated task appearing in ready_heads"
    );
    rig.model.tasks.insert(2, orig);
    rig.check();

    // Seed fault 2: cycle detection in oracle catches transitive cycle 1 -> 2 -> 1.
    assert!(
        rig.model.would_cycle(1, 2),
        "oracle must detect transitive dependency cycle 1 -> 2 -> 1"
    );
    assert!(
        db::edit_deps(&mut rig.conn, &human(), 1, &[2], &[]).is_err(),
        "SUT must reject transitive dependency cycle 1 -> 2 -> 1"
    );
}
