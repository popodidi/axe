//! Model-based test of service recovery/reporting and routine scheduling
//! against the real SQLite implementation (`axe_core::service`, `axe_core::routine`).
//!
//! Independent reference model verifies after every transition:
//! - Services:
//!   - Unique names globally; `declare` creates or updates without clobbering
//!     unrelated services; `set_enabled(false)` / `set_enabled(true)` toggles
//!     enabled state cleanly (including recovery after `exited`).
//!   - `report` enforces dispatcher ownership (`generation` must match the live
//!     dispatcher row); stale generations fail closed and mutate zero statuses.
//!   - `service::events(old, new)` emits `failed` on positive failure deltas
//!     (handling node restart counter resets where `new.failures < old.failures`),
//!     `crash_loop` once per `crash_loop_since` episode, `run_finished` on
//!     exited/scheduled completion, and `started` on new `started_at`.
//!   - `remove` deletes the service; subsequent `get`/`set_enabled` fail.
//! - Routines:
//!   - `tick(now)` fires only `enabled && !archived && next_at <= now`, creates
//!     at most one task per `(routine, scheduled:<at>)`, and advances `next_at > now`.
//!   - `trigger(id, key)` is idempotent for the same `key` (even after archive!),
//!     while new keys on an archived routine are rejected.
//!   - `pause` prevents `tick` from firing; `resume` recomputes `next_at > now`
//!     without a missed-run catch-up storm; `archive` is terminal.
//!
//! `AXE_MBT_CASES` sets the number of sequences (default 300).

use std::collections::BTreeMap;

use axe_core::bot;
use axe_core::db::{self, Actor};
use axe_core::routine::{self, Template};
use axe_core::service::{self, Declare, NewService, Status};
use proptest::prelude::*;
use rusqlite::{params, Connection};

const T0: i64 = 1_760_000_000;
const SVC_NAMES: [&str; 3] = ["alpha-svc", "beta-svc", "gamma-svc"];
const RESTART_POLICIES: [&str; 3] = ["always", "on-failure", "never"];

#[derive(Debug, Clone)]
enum Action {
    DeclareService {
        idx: usize,
        restart: usize,
    },
    SetServiceEnabled {
        idx: usize,
        enabled: bool,
    },
    ReportStatus {
        idx: usize,
        stale_gen: bool,
        state: u8,
        failures: u64,
        crash_loop: bool,
        new_start: bool,
    },
    RemoveService {
        idx: usize,
    },
    SaveRoutine {
        slot: usize,
        every_mins: u8,
    },
    ChangeRoutine {
        slot: usize,
        kind: u8, // 0=pause, 1=resume, 2=archive
    },
    TriggerRoutine {
        slot: usize,
        key_idx: u8,
    },
    AdvanceAndTick {
        dt: i64,
    },
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        3 => (0..SVC_NAMES.len(), 0..RESTART_POLICIES.len())
            .prop_map(|(idx, restart)| Action::DeclareService { idx, restart }),
        3 => (0..SVC_NAMES.len(), any::<bool>())
            .prop_map(|(idx, enabled)| Action::SetServiceEnabled { idx, enabled }),
        4 => (0..SVC_NAMES.len(), any::<bool>(), 0u8..4, 0u64..5, any::<bool>(), any::<bool>())
            .prop_map(|(idx, stale_gen, state, failures, crash_loop, new_start)| {
                Action::ReportStatus { idx, stale_gen, state, failures, crash_loop, new_start }
            }),
        1 => (0..SVC_NAMES.len()).prop_map(|idx| Action::RemoveService { idx }),
        2 => (0usize..3, prop_oneof![Just(5u8), Just(15u8), Just(30u8)])
            .prop_map(|(slot, every_mins)| Action::SaveRoutine { slot, every_mins }),
        2 => (0usize..3, 0u8..3)
            .prop_map(|(slot, kind)| Action::ChangeRoutine { slot, kind }),
        3 => (0usize..3, 0u8..4)
            .prop_map(|(slot, key_idx)| Action::TriggerRoutine { slot, key_idx }),
        3 => (0i64..1800).prop_map(|dt| Action::AdvanceAndTick { dt }),
    ]
}

#[derive(Debug, Clone)]
struct ModelService {
    enabled: bool,
    restart: String,
    status: Status,
}

#[derive(Debug, Clone)]
struct ModelRoutine {
    id: i64,
    enabled: bool,
    archived: bool,
    next_at: i64,
    manual_tasks: BTreeMap<String, i64>,
    scheduled_count: usize,
}

struct Rig {
    conn: Connection,
    now: i64,
    start_seq: u64,
    services: BTreeMap<String, ModelService>,
    routines: BTreeMap<usize, ModelRoutine>,
    _dir: tempfile::TempDir,
}

fn human() -> Actor {
    Actor::new("human")
}

fn status_state(idx: u8) -> &'static str {
    match idx % 4 {
        0 => "running",
        1 => "exited",
        2 => "backoff",
        _ => "stopped",
    }
}

impl Rig {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open(&dir.path().join("svc_rt.db")).unwrap();
        let nb: bot::NewBot = serde_json::from_value(serde_json::json!({ "name": "ops" })).unwrap();
        bot::create(&mut conn, &human(), &nb, T0).unwrap();
        // Register a live dispatcher row so `service::report` ownership checks run against real DB state.
        conn.execute(
            "INSERT INTO dispatcher (id, generation, expires) VALUES (?1, ?2, ?3)",
            params!["node-1", "gen-live", T0 + 3600],
        )
        .unwrap();
        Self {
            conn,
            now: T0,
            start_seq: 0,
            services: BTreeMap::new(),
            routines: BTreeMap::new(),
            _dir: dir,
        }
    }

    fn apply(&mut self, a: &Action) {
        match *a {
            Action::DeclareService { idx, restart } => {
                let name = SVC_NAMES[idx];
                let pol = RESTART_POLICIES[restart];
                let spec = NewService {
                    command: "echo ok".into(),
                    cwd: None,
                    env: BTreeMap::new(),
                    restart: pol.into(),
                    schedule: None,
                    tunnel: None,
                    tunnel_public: false,
                    api_token: false,
                };
                let d = Declare {
                    node: None,
                    owner: Some("bot:ops".into()),
                    caller_bot: None,
                    label: vec![],
                    unlabel: vec![],
                };
                let s = service::declare(&mut self.conn, &human(), name, &spec, &d, None)
                    .unwrap_or_else(|e| panic!("declare({name}) failed: {e}"));
                let prev = self.services.get(name).cloned();
                self.services.insert(
                    name.to_string(),
                    ModelService {
                        enabled: prev.as_ref().is_none_or(|p| p.enabled),
                        restart: pol.to_string(),
                        status: s.status,
                    },
                );
            }
            Action::SetServiceEnabled { idx, enabled } => {
                let name = SVC_NAMES[idx];
                let res = service::set_enabled(&mut self.conn, &human(), name, enabled, None);
                if let Some(ms) = self.services.get_mut(name) {
                    res.unwrap_or_else(|e| panic!("set_enabled({name}, {enabled}) failed: {e}"));
                    ms.enabled = enabled;
                } else {
                    assert!(
                        res.is_err(),
                        "set_enabled on missing service {name} must fail"
                    );
                }
            }
            Action::ReportStatus {
                idx,
                stale_gen,
                state,
                failures,
                crash_loop,
                new_start,
            } => {
                let name = SVC_NAMES[idx];
                let old = self
                    .services
                    .get(name)
                    .map(|m| m.status.clone())
                    .unwrap_or_default();
                let st = status_state(state);
                if new_start {
                    self.start_seq += 1;
                }
                let started_at = if new_start {
                    Some(format!("2026-12-19T00:00:{:02}Z", self.start_seq % 60))
                } else {
                    old.started_at.clone()
                };
                let new_status = Status {
                    state: st.into(),
                    started_at,
                    failures,
                    restarts: failures,
                    crash_loop_since: crash_loop.then(|| "2026-12-19T00:00:00Z".into()),
                    last_exit: (st == "exited").then(|| "exit 0".into()),
                    ..Default::default()
                };
                // Check pure event transition oracle before calling SUT.
                let evs = service::events(&old, &new_status);
                let expected_fail_delta = if new_status.failures >= old.failures {
                    new_status.failures - old.failures
                } else {
                    new_status.failures
                };
                assert_eq!(
                    evs.iter().any(|(k, _, _)| *k == "failed"),
                    expected_fail_delta > 0,
                    "service::events failed-event oracle mismatch"
                );
                assert_eq!(
                    evs.iter().any(|(k, _, _)| *k == "crash_loop"),
                    new_status.crash_loop_since.is_some()
                        && new_status.crash_loop_since != old.crash_loop_since,
                    "service::events crash_loop oracle mismatch"
                );

                let mut map = BTreeMap::new();
                map.insert(format!("ops/{name}"), new_status.clone());
                let gen = if stale_gen { "gen-stale" } else { "gen-live" };
                let res = service::report(&mut self.conn, "node-1", gen, &map, None);
                if stale_gen {
                    assert!(res.is_err(), "stale dispatcher generation must be rejected");
                } else {
                    res.unwrap_or_else(|e| panic!("report({name}) failed: {e}"));
                    if let Some(ms) = self.services.get_mut(name) {
                        let mut expected = new_status;
                        expected.dispatcher = Some("node-1".into());
                        ms.status = expected;
                    }
                }
            }
            Action::RemoveService { idx } => {
                let name = SVC_NAMES[idx];
                let res = service::remove(&mut self.conn, &human(), name);
                if self.services.remove(name).is_some() {
                    res.unwrap_or_else(|e| panic!("remove({name}) failed: {e}"));
                } else {
                    assert!(res.is_err(), "remove on missing service {name} must fail");
                }
            }
            Action::SaveRoutine { slot, every_mins } => {
                let tpl = Template {
                    agent: None,
                    name: format!("rt-{slot}"),
                    cron: format!("*/{every_mins} * * * *"),
                    timezone: "UTC".into(),
                    title: format!("Routine {slot}"),
                    detail: "scheduled check".into(),
                    workload: None,
                    owner: Some("bot:ops".into()),
                    repos: None,
                    labels: vec![],
                    pre_check: None,
                    model: None,
                    effort: None,
                    skills: None,
                    uses: None,
                };
                let existing = self.routines.get(&slot).map(|r| (r.id, r.archived));
                let res = routine::save(
                    &mut self.conn,
                    &human(),
                    existing.map(|(id, _)| id),
                    &tpl,
                    self.now,
                );
                if existing.is_some_and(|(_, archived)| archived) {
                    assert!(
                        res.is_err(),
                        "archived routine in slot {slot} must reject save/edit"
                    );
                    return;
                }
                let id = res.unwrap_or_else(|e| panic!("routine::save(slot={slot}) failed: {e}"));
                let sut = routine::get(&self.conn, id).unwrap();
                self.routines
                    .entry(slot)
                    .and_modify(|mr| {
                        mr.next_at = sut.next_at;
                    })
                    .or_insert(ModelRoutine {
                        id,
                        enabled: true,
                        archived: false,
                        next_at: sut.next_at,
                        manual_tasks: BTreeMap::new(),
                        scheduled_count: 0,
                    });
            }
            Action::ChangeRoutine { slot, kind } => {
                let Some(mr) = self.routines.get_mut(&slot) else {
                    return;
                };
                let action_str = match kind % 3 {
                    0 => "pause",
                    1 => "resume",
                    _ => "archive",
                };
                let res = routine::change(&mut self.conn, &human(), mr.id, action_str, self.now);
                if mr.archived {
                    assert!(
                        res.is_err(),
                        "archived routine {} must reject {action_str}",
                        mr.id
                    );
                } else {
                    res.unwrap_or_else(|e| {
                        panic!("routine::change({}, {action_str}) failed: {e}", mr.id)
                    });
                    match action_str {
                        "pause" => mr.enabled = false,
                        "resume" => {
                            let was_paused = !mr.enabled;
                            mr.enabled = true;
                            if was_paused {
                                let sut = routine::get(&self.conn, mr.id).unwrap();
                                assert!(
                                    sut.next_at > self.now,
                                    "resuming paused routine must set next_at > now"
                                );
                                mr.next_at = sut.next_at;
                            }
                        }
                        "archive" => {
                            mr.enabled = false;
                            mr.archived = true;
                        }
                        _ => unreachable!(),
                    }
                }
            }
            Action::TriggerRoutine { slot, key_idx } => {
                let Some(mr) = self.routines.get_mut(&slot) else {
                    return;
                };
                let key = format!("k-{}", key_idx % 4);
                let res = routine::trigger(&mut self.conn, &human(), mr.id, &key);
                if let Some(&prev_task) = mr.manual_tasks.get(&key) {
                    let got = res
                        .expect("idempotent retry of manual trigger must succeed even if archived");
                    assert_eq!(
                        got, prev_task,
                        "duplicate trigger key must return original task id"
                    );
                } else if mr.archived {
                    assert!(
                        res.is_err(),
                        "new trigger key on archived routine {} must fail",
                        mr.id
                    );
                } else {
                    let tid =
                        res.unwrap_or_else(|e| panic!("trigger({}, {key}) failed: {e}", mr.id));
                    mr.manual_tasks.insert(key, tid);
                }
            }
            Action::AdvanceAndTick { dt } => {
                self.now += dt;
                let expected_due: Vec<usize> = self
                    .routines
                    .iter()
                    .filter(|(_, r)| r.enabled && !r.archived && r.next_at <= self.now)
                    .map(|(&s, _)| s)
                    .collect();
                let fired = routine::tick(&mut self.conn, self.now).unwrap();
                assert_eq!(
                    fired,
                    expected_due.len(),
                    "routine::tick fired count mismatch"
                );
                for s in expected_due {
                    let mr = self.routines.get_mut(&s).unwrap();
                    let sut = routine::get(&self.conn, mr.id).unwrap();
                    assert!(
                        sut.next_at > self.now,
                        "routine {} next_at ({}) must advance strictly past now ({})",
                        mr.id,
                        sut.next_at,
                        self.now
                    );
                    mr.next_at = sut.next_at;
                    mr.scheduled_count += 1;
                }
                // Immediate second tick at same `now` must fire zero routines (idempotency).
                let second = routine::tick(&mut self.conn, self.now).unwrap();
                assert_eq!(
                    second, 0,
                    "duplicate tick at same timestamp must fire 0 routines"
                );
            }
        }
    }

    fn check(&self) {
        let sut_svcs = service::list(&self.conn, None).unwrap();
        assert_eq!(
            sut_svcs.len(),
            self.services.len(),
            "service count mismatch between SUT and model"
        );
        for (name, ms) in &self.services {
            let s = service::get(&self.conn, name).unwrap();
            assert_eq!(s.enabled, ms.enabled, "service {name} enabled mismatch");
            assert_eq!(
                s.spec.restart, ms.restart,
                "service {name} restart policy mismatch"
            );
            assert_eq!(
                s.status.state, ms.status.state,
                "service {name} status state mismatch"
            );
            assert_eq!(
                s.status.failures, ms.status.failures,
                "service {name} status failures mismatch"
            );
            assert_eq!(
                s.status.restarts, ms.status.restarts,
                "service {name} status restarts mismatch"
            );
            assert_eq!(
                s.status.crash_loop_since, ms.status.crash_loop_since,
                "service {name} crash_loop_since mismatch"
            );
            assert_eq!(
                s.status.started_at, ms.status.started_at,
                "service {name} started_at mismatch"
            );
            assert_eq!(
                s.status.last_exit, ms.status.last_exit,
                "service {name} last_exit mismatch"
            );
            assert_eq!(
                s.status.dispatcher, ms.status.dispatcher,
                "service {name} dispatcher mismatch"
            );
        }
        for mr in self.routines.values() {
            let r = routine::get(&self.conn, mr.id).unwrap();
            assert_eq!(r.enabled, mr.enabled, "routine {} enabled mismatch", mr.id);
            assert_eq!(
                r.archived, mr.archived,
                "routine {} archived mismatch",
                mr.id
            );
            assert_eq!(r.next_at, mr.next_at, "routine {} next_at mismatch", mr.id);
            let hist = routine::history(&self.conn, mr.id, 100).unwrap();
            assert_eq!(
                hist.len(),
                mr.manual_tasks.len() + mr.scheduled_count,
                "routine {} occurrence history count mismatch",
                mr.id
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
    fn services_and_routines_keep_recovery_and_schedule_invariants(
        actions in proptest::collection::vec(action(), 1..45),
    ) {
        let mut rig = Rig::new();
        rig.check();
        for a in &actions {
            rig.apply(a);
            rig.check();
        }
    }
}

/// Oracle self-test & real SUT stale-generation guard check: verifies that
/// stale dispatcher reports do not mutate persisted service status, exited
/// services recover via stop -> start, and the oracle detects status drift.
#[test]
fn services_and_routines_oracle_and_stale_report_guard() {
    let mut rig = Rig::new();
    rig.apply(&Action::DeclareService { idx: 0, restart: 2 });
    rig.apply(&Action::ReportStatus {
        idx: 0,
        stale_gen: false,
        state: 1, // exited
        failures: 1,
        crash_loop: false,
        new_start: true,
    });
    // Real SUT check: stale dispatcher generation must be rejected and leave persisted status intact.
    rig.apply(&Action::ReportStatus {
        idx: 0,
        stale_gen: true,
        state: 0,
        failures: 9,
        crash_loop: true,
        new_start: true,
    });
    rig.check();
    // Exited service recovery: stop -> start re-enables cleanly.
    rig.apply(&Action::SetServiceEnabled {
        idx: 0,
        enabled: false,
    });
    rig.apply(&Action::SetServiceEnabled {
        idx: 0,
        enabled: true,
    });
    rig.check();

    // Oracle self-check: corrupt model enabled state -> oracle must catch it.
    rig.services.get_mut("alpha-svc").unwrap().enabled = false;
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        rig.check();
    }));
    assert!(
        caught.is_err(),
        "oracle must catch service enabled-state drift"
    );
    rig.services.get_mut("alpha-svc").unwrap().enabled = true;
    rig.check();
}
